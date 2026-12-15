// The indexing poller's generation: stop() and hiding the page invalidate a read in flight, so a stale result neither draws nor restarts polling,
// and after a hide and show an older read can never overwrite the newer one.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobView, SettingsModel } from "../../src/application";
import { createIndexingPoller } from "../../src/ui/settings-view";

const job = (processed: number, status: JobView["status"] = "running"): JobView => ({ id: "j1", kind: "index", status, counts: { total: 10, processed, embedded: processed, skipped: 0, failed: 0 } as never, createdAt: 1, updatedAt: 1 });
const model = (...jobs: JobView[]): SettingsModel => ({ indexing: { jobs } }) as unknown as SettingsModel;

function rig() {
  const reads: Array<(m: SettingsModel) => void> = [];
  const applied: number[] = [];
  let hidden = false;
  const poller = createIndexingPoller({
    load: () => new Promise<SettingsModel>((resolve) => reads.push(resolve)),
    apply: (m) => void applied.push(m.indexing.jobs[0]!.counts.processed),
    hidden: () => hidden,
    epoch: () => 0,
  });
  return { poller, reads, applied, setHidden: (h: boolean) => (hidden = h) };
}

describe("indexing poller generations", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("a read in flight when stop() is called is discarded and does not restart polling", async () => {
    const { poller, reads, applied } = rig();
    poller.update(model(job(1)));
    await vi.advanceTimersByTimeAsync(2100);
    expect(reads).toHaveLength(1);
    poller.stop();
    reads[0]!(model(job(5))); // a still-active result arrives after the stop
    await vi.advanceTimersByTimeAsync(10_000);
    expect(applied).toEqual([]);
    expect(reads).toHaveLength(1); // no timer was started by the stale result
  });

  it("a read in flight when the page is hidden is discarded and polling stays off", async () => {
    const { poller, reads, applied, setHidden } = rig();
    poller.update(model(job(1)));
    await vi.advanceTimersByTimeAsync(2100);
    setHidden(true);
    poller.visibilityChanged();
    reads[0]!(model(job(5)));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(applied).toEqual([]);
    expect(reads).toHaveLength(1);
  });

  it("hide then show: the older read, finishing after the newer one, does not overwrite it", async () => {
    const { poller, reads, applied, setHidden } = rig();
    poller.update(model(job(1)));
    await vi.advanceTimersByTimeAsync(2100); // read 1 in flight
    setHidden(true);
    poller.visibilityChanged();
    setHidden(false);
    poller.visibilityChanged(); // read 2 starts at once
    expect(reads).toHaveLength(2);
    reads[1]!(model(job(9)));
    await vi.advanceTimersByTimeAsync(0);
    reads[0]!(model(job(3))); // older result, later arrival
    await vi.advanceTimersByTimeAsync(0);
    expect(applied).toEqual([9]);
    // The newer read keeps polling going.
    await vi.advanceTimersByTimeAsync(2100);
    expect(reads).toHaveLength(3);
    poller.stop();
  });
});
