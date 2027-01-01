export function refillTokenBalance(params: {
  readonly tokenBalance: number;
  readonly lastRefillAt: number;
  readonly now: number;
  readonly burst: number;
  readonly refillSeconds: number;
}): number {
  const elapsedSeconds = Math.max(0, (params.now - params.lastRefillAt) / 1000);
  const refillSeconds = Math.max(0.001, params.refillSeconds);
  return Math.min(params.burst, Math.max(0, params.tokenBalance) + elapsedSeconds / refillSeconds);
}
