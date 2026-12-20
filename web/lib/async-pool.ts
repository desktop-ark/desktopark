/**
 * Bounded-concurrency async map — SERVER-SIDE ONLY.
 *
 * Why this exists: provider fan-outs (one request per host pool, per gallery,
 * per cluster) must not be a sequential `for (… of …) await` — that is the N+1
 * pattern we forbid (no queries in a loop). But they also must not be an unbounded
 * `Promise.all`, which bursts hundreds of concurrent requests at a cloud API
 * and trips its throttle.
 *
 * This runs at most `concurrency` tasks at a time and preserves input order in
 * the result array.
 *
 * Fails fast: if any task rejects, the returned promise rejects. Callers that
 * want partial results must catch inside their own worker.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (concurrency < 1) {
    throw new Error(`mapWithConcurrency: concurrency must be >= 1 (got ${concurrency})`);
  }
  if (items.length === 0) return [];

  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) {
      const index = nextIndex++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });

  await Promise.all(runners);
  return results;
}
