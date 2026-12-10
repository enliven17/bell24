// Mirrors the contract's tier table and premium maths exactly (see Bell24.quote), so the app quotes what the chain charges.
export const DEDUCTIBLES = [0.03, 0.05, 0.08] as const
export const LIMITS = [0.1, 0.15, 0.2] as const
export const MIN_PREMIUM = 100_000n // 0.10 USDC
export const MIN_COVER = 10

export function tierOf(deductible: number, limit: number) {
  const d = DEDUCTIBLES.findIndex((x) => Math.abs(x - deductible) < 1e-9)
  const l = LIMITS.findIndex((x) => Math.abs(x - limit) < 1e-9)
  if (d < 0 || l < 0) throw new Error(`No tier for ${deductible}/${limit}`)
  return d * 3 + l
}

export const tierTerms = (tier: number) => ({ deductible: DEDUCTIBLES[Math.floor(tier / 3)], limit: LIMITS[tier % 3] })

export const toUsdc = (usd: number) => BigInt(Math.round(Math.max(usd, 0) * 1e6))
export const fromUsdc = (x: bigint) => Number(x) / 1e6

/** Premium in USDC units for `covered` dollars at `tier`, from the market's per-tier rates (ppm). Zero when there is no quote. */
export function quoteUnits(ratesPpm: readonly number[], covered: number, tier: number) {
  const rate = ratesPpm[tier] ?? 0
  if (!rate) return 0n
  const num = toUsdc(covered) * BigInt(rate)
  const p = (num + 999_999n) / 1_000_000n
  return p < MIN_PREMIUM ? MIN_PREMIUM : p
}

/** Payout = covered × (drop − deductible), capped at (limit − deductible). */
export function payoutUsd(covered: number, ref: number, now: number, tier: number) {
  if (!(ref > 0) || now >= ref) return 0
  const { deductible, limit } = tierTerms(tier)
  const drop = (ref - now) / ref
  return covered * Math.max(0, Math.min(drop, limit) - deductible)
}

if (import.meta.env.DEV) {
  // Same vectors as contracts/test/Bell24.t.sol test_quoteFormula.
  const r = [1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000, 9000]
  const ok = quoteUnits(r, 1000, 4) === 5_000_000n && quoteUnits(r, 1000, 0) === 1_000_000n && quoteUnits(Array(9).fill(1500), 10, 8) === MIN_PREMIUM
  if (!ok) throw new Error('quote maths drifted from the contract')
}
