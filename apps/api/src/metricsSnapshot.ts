// The database half of /metrics, read once and shared by every scrape.
//
// The fleet, billing, region and volume gauges are ~30 statements against the
// primary, two of them multi-second (the last-hour usage sum walks every open
// billing segment; the storage watermark MIN joins every archived sandbox). Run
// in series on each request, a scrape took 2-26 s in prod and every concurrent
// scraper paid it again on the same pool the API serves from.
//
// A scrape now answers from the last completed read. When that read is older
// than maxAgeMs the scrape starts ONE refresh in the background (concurrent
// scrapes join it, never start their own) and still answers at once. Only the
// first scrape of a process waits. A failed refresh keeps the last good read;
// the age is exported so a stuck refresh shows as a climbing number rather than
// as plausible values that stopped moving.

export type Snapshot<T> = { value: T; ageMs: number };

export function sharedSnapshot<T>(read: () => Promise<T>, maxAgeMs: number, now: () => number = Date.now): () => Promise<Snapshot<T>> {
  let last: { at: number; value: T } | null = null;
  let inflight: Promise<{ at: number; value: T }> | null = null;
  const refresh = () => {
    if (!inflight) {
      // Stamped when the read STARTS: the numbers are as old as the first statement.
      const at = now();
      inflight = read()
        .then((value) => (last = { at, value }))
        .finally(() => { inflight = null; });
    }
    return inflight;
  };
  return async () => {
    if (!last) {
      const r = await refresh();
      return { value: r.value, ageMs: Math.max(0, now() - r.at) };
    }
    if (now() - last.at >= maxAgeMs) {
      refresh().catch((e: any) => console.warn(`[metrics] snapshot refresh failed, serving the last read: ${e?.message ?? e}`));
    }
    return { value: last.value, ageMs: Math.max(0, now() - last.at) };
  };
}
