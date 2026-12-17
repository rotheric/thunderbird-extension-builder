// The S17 rig for the cross-cutting invariants (AC-INV-1..5): the REAL background composition (`compose()`, role background, as the event
// page builds it) over the S10 world of platform-edge doubles (tests/application/onboarding-rig.ts): the fixture Thunderbird mail API, the fetch
// double behind the model and embedding endpoints, IndexedDB (fake-indexeddb), storage, alarms, permissions and the new-mail event. Nothing of
// the application is doubled. A reference module (the filter, the classifier) is reached only through its `tbas.module.<id>.*` page requests
// and only when this tree has it (tests/installed-modules.ts), so these files hold under `npm run check:removal` (AC-REL-1).
//
// Two failure models, both at the platform edge:
// - a SUSPENSION (the event page idles out): the runner is disposed and a new background composition is built over the same world;
// - a CRASH (the event page is killed mid-flight): the k-th Thunderbird mail API call never settles, before or after its effect, and the old
//   composition is abandoned. Every IndexedDB write sits between two such calls and commits atomically, so crash points at the granularity of
//   edge calls reach every durable state a crash can leave.
import type { ThunderbirdMailApi } from "../../src/adapters/thunderbird/api";
import type { Composition } from "../../src/composition";
import type { FakeMailbox } from "../doubles/mailbox";

/**
 * The fast-check settings of every S17 property: one fixed seed (the suite is deterministic; a counterexample reproduces as printed) and a
 * per-property run count chosen for coverage against time (result.json records both). A failure prints its seed, path and shrunk value.
 */
export const S17_SEED = 0x5171;
export const settings = (numRuns: number) => ({ seed: S17_SEED, numRuns }) as const;

/**
 * The crash plan of one run: at the k-th mail API call after `arm` (or the first call `when` picks, by method path such as `messages.update`),
 * never settle; `after` lets that call take effect first.
 */
export interface CrashPlan {
  at?: number;
  when?: (method: string, args: readonly unknown[]) => boolean;
  after: boolean;
}

/**
 * The fixture mailbox as the ThunderbirdMailApi a composition is given, with a crash switch. Calls are counted from the last `arm`; once the
 * planned call is reached every later call of this API never settles either (the page is dead).
 */
export function crashableMail(mailbox: FakeMailbox) {
  let count = 0;
  let plan: CrashPlan | undefined;
  let crashed = false;
  const never = () => new Promise<never>(() => {});
  const wrap = <T extends object>(target: T, path: string): T =>
    new Proxy(target, {
      get(obj, key, receiver) {
        const value: unknown = Reflect.get(obj, key, receiver);
        if (typeof value === "function") {
          return (...args: unknown[]) => {
            if (crashed) return never();
            const index = count++;
            if (plan !== undefined && (index === plan.at || plan.when?.(`${path}.${String(key)}`, args) === true)) {
              crashed = true;
              if (!plan.after) return never();
              return Promise.resolve((value as (...a: unknown[]) => unknown).apply(obj, args)).then(never, never);
            }
            return (value as (...a: unknown[]) => unknown).apply(obj, args);
          };
        }
        return value !== null && typeof value === "object" ? wrap(value as object, `${path}.${String(key)}`) : value;
      },
    });
  const api = { accounts: wrap(mailbox.accounts, "accounts"), folders: wrap(mailbox.folders, "folders"), messages: wrap(mailbox.messages, "messages"), messageDisplay: wrap(mailbox.messageDisplay, "messageDisplay"), tabs: wrap(mailbox.tabs!, "tabs"), mailTabs: wrap(mailbox.mailTabs, "mailTabs") } as ThunderbirdMailApi;
  return {
    api,
    /** Starts counting from now; `undefined` disarms. */
    arm(next: CrashPlan | undefined) {
      count = 0;
      plan = next;
    },
    crashed: () => crashed,
    calls: () => count,
  };
}

/** A promise that settles with the work's outcome, or `"crashed"` once the composition is dead and nothing is pending but frozen calls. */
export async function untilSettledOrCrashed<T>(work: Promise<T>, crashed: () => boolean): Promise<T | "crashed"> {
  let done = false;
  const tracked = work.then(
    (v) => ((done = true), v),
    (e: unknown) => {
      done = true;
      throw e;
    },
  );
  for (let i = 0; i < 2000 && !done; i++) {
    if (crashed()) {
      // Let whatever was already in flight (not frozen) finish, then give up on the page.
      for (let j = 0; j < 20 && !done; j++) await new Promise((r) => setTimeout(r, 0));
      if (!done) return "crashed";
    }
    await Promise.race([tracked.catch(() => undefined), new Promise((r) => setTimeout(r, 0))]);
  }
  return tracked;
}

/** Lets microtasks and zero-delay timers run (the fetch double, IndexedDB requests and the runner's scheduling all use them). */
export const flush = async (rounds = 10): Promise<void> => {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setTimeout(r, 0));
};

/** The event page idles out: the runner stops without touching job state (a new background composition then resumes). */
export async function suspend(c: Composition): Promise<void> {
  await c.newMailDispatcher.drain();
  await c.jobs.dispose();
}
