// Mirrors the contract's tier table and premium maths exactly (see Bell24.quote), so the app quotes what the chain charges.
export const DEDUCTIBLES = [0.03, 0.05, 0.08] as const
export const LIMITS = [0.1, 0.15, 0.2] as const
const DED_BPS = [300n, 500n, 800n]
const LIM_BPS = [1000n, 1500n, 2000n]
const FACTOR_BPS = [13586n, 10000n, 7543n]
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

/** Premium in USDC units for `covered` dollars at `ratePpm`. Zero when there is no quote. */
export function quoteUnits(ratePpm: number, covered: number, tier: number) {
  if (!ratePpm) return 0n
  const band = LIM_BPS[tier % 3] - DED_BPS[Math.floor(tier / 3)]
  const num = toUsdc(covered) * BigInt(ratePpm) * band * FACTOR_BPS[Math.floor(tier / 3)]
  const den = 1_000_000n * 1000n * 10_000n
  const p = (num + den - 1n) / den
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
  const ok = quoteUnits(3000, 1000, 4) === 3_000_000n && quoteUnits(3000, 1000, 0) === 2_853_060n && quoteUnits(1500, 10, 8) === MIN_PREMIUM
  if (!ok) throw new Error('quote maths drifted from the contract')
}
