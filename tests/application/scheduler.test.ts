import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { ALARM_PREFIX, AlarmScheduler } from "../../src/application";
import { FakeAlarms, FakeClock } from "../doubles/ports";

const rig = () => {
  const clock = new FakeClock();
  const alarms = new FakeAlarms(new Map(), clock);
  const scheduler = new AlarmScheduler({ alarms, clock });
  return { clock, alarms, scheduler };
};

describe("schedule primitive (AC-WF-1)", () => {
  it("is off by default: constructing the scheduler registers a listener and no alarm", async () => {
    const { alarms, scheduler } = rig();
    expect(alarms.listeners).toHaveLength(1);
    expect(alarms.store.size).toBe(0);
    expect(await scheduler.isScheduled("x")).toBe(false);
  });

  it("registers a browser.alarms alarm with the requested period", async () => {
    const { alarms, scheduler } = rig();
    await scheduler.schedule("briefing", 15, () => {});
    expect(alarms.created).toEqual([{ name: `${ALARM_PREFIX}briefing`, periodInMinutes: 15 }]);
    expect(await scheduler.isScheduled("briefing")).toBe(true);
  });

  it("invokes fn once per elapsed period (injectable clock)", async () => {
    const { clock, alarms, scheduler } = rig();
    const fn = vi.fn();
    await scheduler.schedule("t", 5, fn);
    for (let period = 1; period <= 3; period++) {
      clock.advanceMinutes(5);
      alarms.fire(`${ALARM_PREFIX}t`);
      await scheduler.idle();
      expect(fn).toHaveBeenCalledTimes(period);
    }
  });

  it("ignores a duplicate or early delivery within one period", async () => {
    const { clock, alarms, scheduler } = rig();
    const fn = vi.fn();
    await scheduler.schedule("t", 10, fn);
    alarms.fire(`${ALARM_PREFIX}t`); // immediately: nothing elapsed
    clock.advanceMinutes(4);
    alarms.fire(`${ALARM_PREFIX}t`);
    clock.advanceMinutes(6);
    alarms.fire(`${ALARM_PREFIX}t`);
    alarms.fire(`${ALARM_PREFIX}t`); // duplicate delivery of the same period
    await scheduler.idle();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("property: calls equal the number of full periods across any delivery pattern", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 30 }), fc.array(fc.integer({ min: 0, max: 40 }), { maxLength: 30 }), async (every, gaps) => {
        const { clock, alarms, scheduler } = rig();
        const fn = vi.fn();
        await scheduler.schedule("p", every, fn);
        let last = clock.now();
        let expected = 0;
        for (const gap of gaps) {
          clock.advanceMinutes(gap);
          if (clock.now() - last >= every * 60_000 - 1000) {
            expected++;
            last = clock.now();
          }
          alarms.fire(`${ALARM_PREFIX}p`);
        }
        await scheduler.idle();
        expect(fn).toHaveBeenCalledTimes(expected);
      }),
    );
  });

  it("after a fresh background instance is constructed the schedule is still registered, is not recreated, and fires into the new fn", async () => {
    const { clock, alarms, scheduler } = rig();
    await scheduler.schedule("t", 5, vi.fn());
    clock.advanceMinutes(2);

    // Event page suspended and rebuilt: new scheduler, same stored alarms, empty memory.
    const alarms2 = alarms.restart();
    const scheduler2 = new AlarmScheduler({ alarms: alarms2, clock });
    expect(await scheduler2.isScheduled("t")).toBe(true);
    const fn2 = vi.fn();
    await scheduler2.schedule("t", 5, fn2);
    expect(alarms2.created).toEqual([]); // re-used, not recreated (that would restart its clock)

    clock.advanceMinutes(3);
    alarms2.fire(`${ALARM_PREFIX}t`);
    await scheduler2.idle();
    expect(fn2).toHaveBeenCalledTimes(1);
  });

  it("an alarm that wakes a fresh instance before it re-attaches fn is held and delivered once schedule() runs", async () => {
    const { clock, alarms, scheduler } = rig();
    await scheduler.schedule("t", 5, vi.fn());
    clock.advanceMinutes(5);
    const alarms2 = alarms.restart();
    const scheduler2 = new AlarmScheduler({ alarms: alarms2, clock });
    alarms2.fire(`${ALARM_PREFIX}t`); // the wake-up event arrives first
    const fn2 = vi.fn();
    await scheduler2.schedule("t", 5, fn2);
    await scheduler2.idle();
    expect(fn2).toHaveBeenCalledTimes(1);
  });

  it("a wake-up whose alarm already advanced scheduledTime still runs exactly once when its event arrives after schedule() re-attached", async () => {
    const { clock, alarms, scheduler } = rig();
    await scheduler.schedule("t", 5, vi.fn());
    clock.advanceMinutes(5);
    alarms.advance(`${ALARM_PREFIX}t`); // the alarm went off while the page was suspended: scheduledTime is now a full period away
    const alarms2 = alarms.restart();
    const scheduler2 = new AlarmScheduler({ alarms: alarms2, clock });
    const fn2 = vi.fn();
    await scheduler2.schedule("t", 5, fn2); // re-attaches first...
    expect(fn2).not.toHaveBeenCalled();
    alarms2.deliver(`${ALARM_PREFIX}t`); // ...then the queued event arrives
    await scheduler2.idle();
    expect(fn2).toHaveBeenCalledTimes(1);
    alarms2.deliver(`${ALARM_PREFIX}t`); // a duplicate of the same delivery is still ignored
    await scheduler2.idle();
    expect(fn2).toHaveBeenCalledTimes(1);
  });

  it("rescheduling the same id and period on the same instance keeps lastRun: a duplicate event right after does not run fn again", async () => {
    const { clock, alarms, scheduler } = rig();
    const fn = vi.fn();
    await scheduler.schedule("t", 5, fn);
    clock.advanceMinutes(5);
    alarms.fire(`${ALARM_PREFIX}t`);
    await scheduler.idle();
    expect(fn).toHaveBeenCalledTimes(1);
    const fn2 = vi.fn();
    await scheduler.schedule("t", 5, fn2); // same id, same period, same instance: not a fresh instance, lastRun is known
    expect(alarms.created).toHaveLength(1);
    alarms.deliver(`${ALARM_PREFIX}t`); // a duplicate event for the delivery that already ran
    await scheduler.idle();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn2).not.toHaveBeenCalled();
    clock.advanceMinutes(5); // the next period still runs, with the re-attached fn
    alarms.fire(`${ALARM_PREFIX}t`);
    await scheduler.idle();
    expect(fn2).toHaveBeenCalledTimes(1);
  });

  it("a changed period on the same instance is a new schedule: the alarm is replaced and lastRun starts over", async () => {
    const { clock, alarms, scheduler } = rig();
    await scheduler.schedule("t", 5, vi.fn());
    clock.advanceMinutes(5);
    alarms.fire(`${ALARM_PREFIX}t`);
    await scheduler.idle();
    const fn = vi.fn();
    await scheduler.schedule("t", 10, fn);
    expect(alarms.created).toHaveLength(2);
    alarms.deliver(`${ALARM_PREFIX}t`); // inside the new period
    await scheduler.idle();
    expect(fn).not.toHaveBeenCalled();
  });

  it("property: after a re-attach the first delivery runs once and later ones follow the elapsed-period rule, whatever the alarm's scheduledTime", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 30 }), fc.integer({ min: 0, max: 40 }), fc.boolean(), fc.array(fc.integer({ min: 0, max: 40 }), { maxLength: 10 }), async (every, sleptFor, advancedWhileAsleep, gaps) => {
        const { clock, alarms, scheduler } = rig();
        await scheduler.schedule("p", every, vi.fn());
        clock.advanceMinutes(sleptFor);
        if (advancedWhileAsleep) alarms.advance(`${ALARM_PREFIX}p`);
        const alarms2 = alarms.restart();
        const scheduler2 = new AlarmScheduler({ alarms: alarms2, clock });
        const fn = vi.fn();
        await scheduler2.schedule("p", every, fn);
        alarms2.deliver(`${ALARM_PREFIX}p`);
        let last = clock.now();
        let expected = 1;
        for (const gap of gaps) {
          clock.advanceMinutes(gap);
          if (clock.now() - last >= every * 60_000 - 1000) {
            expected++;
            last = clock.now();
          }
          alarms2.deliver(`${ALARM_PREFIX}p`);
        }
        await scheduler2.idle();
        expect(fn).toHaveBeenCalledTimes(expected);
      }),
    );
  });

  it("changing the period recreates the alarm; cancel clears it and stops calls", async () => {
    const { clock, alarms, scheduler } = rig();
    const fn = vi.fn();
    await scheduler.schedule("t", 5, fn);
    await scheduler.schedule("t", 10, fn);
    expect(alarms.created.map((c) => c.periodInMinutes)).toEqual([5, 10]);
    await scheduler.cancel("t");
    expect(await scheduler.isScheduled("t")).toBe(false);
    clock.advanceMinutes(10);
    alarms.fire(`${ALARM_PREFIX}t`);
    await scheduler.idle();
    expect(fn).not.toHaveBeenCalled();
  });

  it("ignores foreign alarms, survives a throwing fn, and validates the period", async () => {
    const { clock, alarms, scheduler } = rig();
    const bad = vi.fn(() => { throw new Error("boom"); });
    await scheduler.schedule("t", 1, bad);
    clock.advanceMinutes(1);
    alarms.fire("job-wake");
    alarms.fire(`${ALARM_PREFIX}t`);
    await scheduler.idle();
    expect(bad).toHaveBeenCalledTimes(1);
    for (const n of [0, 0.5, -1, Number.NaN, Infinity]) await expect(scheduler.schedule("x", n, () => {})).rejects.toThrow(RangeError);
    await expect(scheduler.schedule("", 1, () => {})).rejects.toThrow();
  });

  it("a firing held for an older alarm is discarded when schedule() creates or replaces the alarm (period change), not replayed", async () => {
    const { clock, alarms, scheduler } = rig();
    await scheduler.schedule("t", 5, vi.fn());
    clock.advanceMinutes(5);
    const alarms2 = alarms.restart();
    const scheduler2 = new AlarmScheduler({ alarms: alarms2, clock });
    alarms2.fire(`${ALARM_PREFIX}t`); // wake-up firing of the 5-minute alarm, no handler yet
    const fn2 = vi.fn();
    await scheduler2.schedule("t", 10, fn2); // a different period: the alarm is replaced
    await scheduler2.idle();
    expect(fn2).not.toHaveBeenCalled();
    expect(alarms2.created.map((c) => c.periodInMinutes)).toEqual([10]);
    // the new schedule is live: it fires after its own period
    clock.advanceMinutes(10);
    alarms2.fire(`${ALARM_PREFIX}t`);
    await scheduler2.idle();
    expect(fn2).toHaveBeenCalledTimes(1);
  });

  it("a firing held for a name that has no alarm at all is discarded when schedule() creates one", async () => {
    const { alarms, scheduler } = rig();
    alarms.fire(`${ALARM_PREFIX}fresh`); // stale wake-up for an alarm that no longer exists
    const fn = vi.fn();
    await scheduler.schedule("fresh", 5, fn);
    await scheduler.idle();
    expect(fn).not.toHaveBeenCalled();
  });
});

describe("schedule and cancel are serialized per id", () => {
  /** `get` waits for `release()`: the window in which a superseded schedule() is still in flight. */
  class SlowGetAlarms extends FakeAlarms {
    gate: Promise<void> | undefined;
    async get(name: string) {
      if (this.gate) await this.gate;
      return super.get(name);
    }
  }
  const slowRig = () => {
    const clock = new FakeClock();
    const alarms = new SlowGetAlarms(new Map(), clock);
    return { clock, alarms, scheduler: new AlarmScheduler({ alarms, clock }) };
  };

  it("a cancel issued while an earlier schedule() is still reading the alarm wins: the alarm is not recreated and fn never runs", async () => {
    const { clock, alarms, scheduler } = slowRig();
    let release!: () => void;
    alarms.gate = new Promise<void>((r) => (release = r));
    const fn = vi.fn();
    const scheduling = scheduler.schedule("t", 5, fn); // blocked in alarms.get
    const cancelling = scheduler.cancel("t"); // issued later
    release();
    await Promise.all([scheduling, cancelling]);
    alarms.gate = undefined;
    expect(await scheduler.isScheduled("t")).toBe(false);
    expect(alarms.store.size).toBe(0);
    clock.advanceMinutes(5);
    alarms.fire(`${ALARM_PREFIX}t`);
    await scheduler.idle();
    expect(fn).not.toHaveBeenCalled();
  });

  it("calls for one id take effect in call order; different ids do not wait for each other", async () => {
    const { alarms, scheduler } = slowRig();
    let release!: () => void;
    alarms.gate = new Promise<void>((r) => (release = r));
    const first = scheduler.schedule("a", 5, () => {});
    const second = scheduler.schedule("a", 10, () => {});
    await Promise.resolve();
    release();
    await Promise.all([first, second]);
    alarms.gate = undefined;
    expect(alarms.created.map((c) => c.periodInMinutes)).toEqual([5, 10]);
    expect(alarms.store.get(`${ALARM_PREFIX}a`)?.periodInMinutes).toBe(10);
  });

  it("a rejected schedule does not wedge the queue for its id", async () => {
    const clock = new FakeClock();
    const alarms = new FakeAlarms(new Map(), clock);
    const failing = vi.spyOn(alarms, "create").mockRejectedValueOnce(new Error("alarms unavailable"));
    const scheduler = new AlarmScheduler({ alarms, clock });
    await expect(scheduler.schedule("t", 5, () => {})).rejects.toThrow("alarms unavailable");
    failing.mockRestore();
    await scheduler.schedule("t", 5, () => {});
    expect(await scheduler.isScheduled("t")).toBe(true);
  });
});
