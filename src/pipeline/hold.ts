// A read can outlast the lease (many slow requests), and so can registering what it found. Without renewal a second RUN
// would claim the same item while the first was still working. Work stops once its claim is lost: refused at renewal,
// not renewed for a whole lease, or held for the longest one item may take.
export const LONGEST_HELD_MS = 30 * 60_000;

export function holdLease(renew: () => Promise<unknown>, leaseMs: number, everyMs: number, longestMs: number) {
  const started = Date.now();
  let renewed = started, lost = false;
  const beat = setInterval(() => {
    if (Date.now() - started > longestMs) { lost = true; clearInterval(beat); return; }
    renew().then(() => { renewed = Date.now(); }, (error) => { if ((error as { code?: string }).code === "AIRE_PIPELINE_LEASE_LOST") lost = true; });
  }, Math.max(5, everyMs));
  return {
    claimLost: () => lost || Date.now() - renewed > leaseMs || Date.now() - started > longestMs,
    release: () => clearInterval(beat),
  };
}
