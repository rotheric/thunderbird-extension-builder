import type { AlarmsPort, Clock, Logger, Scheduler } from "../domain";

export const ALARM_PREFIX = "tbas:schedule:";
/** Alarms may fire marginally early; a firing within this much of a full period still counts as one. */
export const EARLY_TOLERANCE_MS = 1_000;

interface Entry {
  fn: () => void | Promise<void>;
  periodMs: number;
  /** When `fn` last actually started; `undefined` until the first delivery this instance sees (nothing is inferred). */
  lastRun: number | undefined;
}

/**
 * `schedule(id, everyMinutes, fn)` over `browser.alarms` (AC-WF-1). Off by default: nothing is
 * registered until a caller schedules. An event page can be suspended and rebuilt, and alarms survive
 * it, so a fresh instance that schedules the same id re-uses the existing alarm (it is not recreated,
 * which would restart its clock) and re-attaches `fn`. A firing that arrives before its handler is
 * re-attached is held and delivered once it is, but only when the handler re-attaches to that same alarm (same period);
 * a schedule that creates or replaces the alarm discards it. `schedule` and `cancel` of one id run in call order, one at a
 * time, so a superseded `schedule` can never recreate an alarm a later `cancel` removed. `fn` runs at most once per elapsed period, measured from
 * its last actual start: an alarm delivered again within one period (a duplicate, or an early one) is ignored. A re-attached
 * handler has no start to measure from (the alarm's `scheduledTime` may already have moved past the firing still queued for
 * it), so its first delivery always runs; an instance that has recorded a start for the same id and period keeps it across a reschedule.
 */
export class AlarmScheduler implements Scheduler {
  readonly #alarms: AlarmsPort;
  readonly #clock: Clock;
  readonly #logger: Logger | undefined;
  readonly #entries = new Map<string, Entry>();
  readonly #held = new Set<string>();
  readonly #pending = new Set<Promise<unknown>>();
  readonly #queues = new Map<string, Promise<void>>();

  constructor(options: { alarms: AlarmsPort; clock: Clock; logger?: Logger }) {
    this.#alarms = options.alarms;
    this.#clock = options.clock;
    this.#logger = options.logger;
    // Registered synchronously, as event pages require.
    this.#alarms.onAlarm((name) => this.#fire(name));
  }

  schedule(id: string, everyMinutes: number, fn: () => void | Promise<void>): Promise<void> {
    if (!id) return Promise.reject(new Error("schedule id must not be empty"));
    if (!Number.isFinite(everyMinutes) || everyMinutes < 1) return Promise.reject(new RangeError("everyMinutes must be a number >= 1"));
    const name = ALARM_PREFIX + id;
    return this.#serial(name, () => this.#schedule(name, everyMinutes, fn));
  }

  cancel(id: string): Promise<void> {
    const name = ALARM_PREFIX + id;
    return this.#serial(name, async () => {
      this.#entries.delete(name);
      this.#held.delete(name);
      await this.#alarms.clear(name);
    });
  }

  async #schedule(name: string, everyMinutes: number, fn: () => void | Promise<void>): Promise<void> {
    const periodMs = everyMinutes * 60_000;
    const existing = await this.#alarms.get(name);
    let lastRun: number | undefined;
    let reattached = false;
    if (existing && existing.periodInMinutes === everyMinutes) {
      // Survived a suspension. When `fn` last ran is unknown to this instance, and `scheduledTime` cannot tell: the alarm
      // may already have advanced past the firing that is still queued for us. So nothing is inferred; the first
      // delivery runs, and from then on `lastRun` records actual deliveries. This very instance, though, may already
      // know: rescheduling the same id and period here keeps what it recorded (`lastRun` included), so a duplicate event
      // right after a reschedule cannot run `fn` a second time within the period.
      reattached = true;
      lastRun = this.#entries.get(name)?.periodMs === periodMs ? this.#entries.get(name)?.lastRun : undefined;
    } else {
      if (existing) await this.#alarms.clear(name);
      await this.#alarms.create(name, { periodInMinutes: everyMinutes });
      lastRun = this.#clock.now();
    }
    this.#entries.set(name, { fn, periodMs, lastRun });
    // A firing that arrived before this handler was attached belongs to the alarm that woke this instance. It is
    // delivered only when we re-attached to that same alarm (same period); an alarm created or replaced here is a new
    // schedule, so a firing held for the old one is discarded.
    const held = this.#held.delete(name);
    if (held && reattached) void this.#fire(name);
  }

  /** Runs `task` after every earlier schedule/cancel of the same alarm has settled, so a superseded call cannot land after a later one. */
  #serial<T>(name: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(name) ?? Promise.resolve();
    const run = previous.then(task);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.#queues.set(name, tail);
    void tail.then(() => {
      if (this.#queues.get(name) === tail) this.#queues.delete(name);
    });
    return run;
  }

  async isScheduled(id: string): Promise<boolean> {
    return (await this.#alarms.get(ALARM_PREFIX + id)) !== undefined;
  }

  /** Resolves when every `fn` started so far has settled (tests; also lets a caller flush before suspension). */
  async idle(): Promise<void> {
    while (this.#pending.size) await Promise.allSettled([...this.#pending]);
  }

  #fire(name: string): Promise<void> {
    if (!name.startsWith(ALARM_PREFIX)) return Promise.resolve();
    const entry = this.#entries.get(name);
    if (!entry) {
      this.#held.add(name);
      return Promise.resolve();
    }
    const now = this.#clock.now();
    if (entry.lastRun !== undefined && now - entry.lastRun < entry.periodMs - EARLY_TOLERANCE_MS) return Promise.resolve();
    entry.lastRun = now;
    return this.#track(
      (async () => {
        try {
          await entry.fn();
        } catch (error) {
          this.#logger?.error("scheduled function failed", { id: name.slice(ALARM_PREFIX.length), error });
        }
      })(),
    );
  }

  #track(p: Promise<void>): Promise<void> {
    this.#pending.add(p);
    void p.finally(() => this.#pending.delete(p));
    return p;
  }
}
