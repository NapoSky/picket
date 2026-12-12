/** Fixed windows, bounded memory and LRU eviction. Capacity never rejects unrelated clients. */
export class RequestRateLimit {
  readonly #windows = new Map<string, { count: number; expires: number }>();
  constructor(readonly limit: number, readonly windowMs = 60_000, readonly maxEntries = 20_000) {
    if (![limit, windowMs, maxEntries].every(n => Number.isSafeInteger(n) && n > 0))
      throw new Error('Invalid request limit');
  }

  /** null means accepted; otherwise the remaining cooldown in seconds. */
  consume(key: string, at: number): number | null {
    const old = this.#windows.get(key);
    const row = old && old.expires > at ? old : { count: 0, expires: at + this.windowMs };
    row.count = Math.min(row.count + 1, this.limit + 1);
    this.#windows.delete(key);
    if (this.#windows.size >= this.maxEntries) this.#windows.delete(this.#windows.keys().next().value!);
    this.#windows.set(key, row);
    return row.count > this.limit ? Math.max(1, Math.ceil((row.expires - at) / 1000)) : null;
  }
}

export class DashboardRequestLimitError extends Error {
  readonly statusCode = 429;
  constructor(readonly retryAfterSeconds: number) { super('rate_limited'); }
}
