// A read can outlast the lease (many slow requests), and so can registering what it found. Without renewal a second RUN
// would claim the same item while the first was still working. Nothing is stored once another worker holds the item.
// The longest hold only stops further requests to the site: what was already read is still stored.
export const LONGEST_HELD_MS = 30 * 60_000;
// Renewal goes on this much past the longest hold, so that what was read can be stored. A read that hangs for good
// then lets the claim expire.
const STORE_GRACE_MS = 10 * 60_000;

const isLost = (error: unknown) => (error as { code?: string }).code === "AIRE_PIPELINE_LEASE_LOST";

export function holdLease(renew: () => Promise<unknown>, leaseMs: number, everyMs: number, longestMs: number) {
  const started = Date.now();
  let renewed = started, lost = false;
  const beat = setInterval(() => {
    if (Date.now() - started > longestMs + Math.max(longestMs, STORE_GRACE_MS)) { clearInterval(beat); return; }
    renew().then(() => { renewed = Date.now(); }, (error) => { if (isLost(error)) lost = true; });
  }, Math.max(5, everyMs));
  // Refused at renewal, or not renewed for a whole lease.
  const claimLost = () => lost || Date.now() - renewed > leaseMs;
  return {
    claimLost,
    stopReading: () => claimLost() || Date.now() - started > longestMs,
    // Asks the database before a result is stored. Only a refusal means another worker may hold the item.
    confirm: async () => {
      try { await renew(); renewed = Date.now(); } catch (error) { if (isLost(error)) { lost = true; throw error; } }
      if (lost) throw Object.assign(new Error("AIRE_PIPELINE_LEASE_LOST"), { code: "AIRE_PIPELINE_LEASE_LOST" });
    },
    release: () => clearInterval(beat),
  };
}
