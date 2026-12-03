import type { QobuzProvider, QobuzStream, QobuzTrack, Quality } from '../types.js';
import { UpstreamError } from './http.js';

export interface BreakerOptions {
  /** Consecutive failures before the source is skipped. */
  threshold: number;
  /** First skip period; doubles on each further failure. */
  cooldownMs: number;
  /** Longest skip period. */
  maxCooldownMs: number;
  now?: () => number;
}

export const DEFAULT_BREAKER: BreakerOptions = {
  threshold: 3,
  cooldownMs: 5 * 60 * 1000,
  maxCooldownMs: 60 * 60 * 1000,
};

/**
 * Circuit breaker around a provider. A source that keeps failing (expired
 * token, HTML instead of JSON, host down) is skipped for a cooldown instead
 * of being called on every search, then tried again with one request. "Track not found"
 * (404) is a normal answer and does not count as a failure.
 */
export class CircuitBreakerProvider implements QobuzProvider {
  private failures = 0;
  private openUntil = 0;
  private trial = false;

  constructor(
    readonly name: string,
    private readonly inner: QobuzProvider,
    private readonly options: BreakerOptions = DEFAULT_BREAKER,
  ) {}

  search(query: string, quality: Quality, atmos: string): Promise<QobuzTrack[]> {
    return this.guard(() => this.inner.search(query, quality, atmos));
  }

  // Stream lookups are for a track the user picked, so they always go
  // through (Monochrome's makes no network call at all).
  getStream(trackId: string, quality: Quality, atmos: string): Promise<QobuzStream | null> {
    return this.inner.getStream(trackId, quality, atmos);
  }

  /** True while the source is being skipped. */
  get open(): boolean {
    return this.now() < this.openUntil;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private async guard<T>(call: () => Promise<T>): Promise<T> {
    if (this.open || this.trial)
      throw new UpstreamError(503, `${this.name} is temporarily unavailable`, true);
    // After a cooldown, let exactly one request through as a trial.
    const isTrial = this.failures >= this.options.threshold;
    if (isTrial) this.trial = true;
    try {
      const result = await call();
      this.failures = 0;
      return result;
    } catch (error) {
      if (!(error instanceof UpstreamError && error.status === 404)) {
        this.failures += 1;
        if (this.failures >= this.options.threshold) {
          const steps = this.failures - this.options.threshold;
          this.openUntil =
            this.now() + Math.min(this.options.cooldownMs * 2 ** steps, this.options.maxCooldownMs);
        }
      }
      throw error;
    } finally {
      if (isTrial) this.trial = false;
    }
  }
}
