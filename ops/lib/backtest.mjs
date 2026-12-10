// Walk-forward replay of the pricing agent over history. Every closure bell24 would have sold is priced with only the
// weekends before it, by the live model (pricing.mjs), the model before calibration, and a plain burn analysis, then
// charged and paid as the contract does. Pure functions, tested in test/backtest.test.mjs; backtest.mjs fetches the
// data and prints.
import { LOAD, MIN_WEEKENDS, MIX, PREVIOUS_MIX, SIGMA_FLOOR, TARGET_PROFIT, TIERS, clampRate, dropDensity, dropProb, expectedPayout, marketFloor, priceMarket, stressSeries } from './pricing.mjs'

export const MAX_CLOSURE_DAYS = 5 // the contract refuses a closure longer than this (scheduleClosure)
export const BURN_WINDOW = 260 // the burn baseline averages the last five years of closures
export const TARGET_LOSS_RATIO = 1 - TARGET_PROFIT // what a correct price pays out on average

/**
 * The model pricers compared. `marketFloor` false keeps the fixed SIGMA_FLOOR the model had before; `stress` false
 * ignores how volatile the stock looks on Friday; `load` overrides the markup.
 */
export const PRICERS = {
  model: { mix: MIX, marketFloor: true, stress: true },
  previous: { mix: PREVIOUS_MIX, marketFloor: false, stress: false, load: 1.6 },
}

/** The contract's payout per unit covered (Bell24.payoutRatioWad) for a gap of `gap` (Monday open / Friday close - 1). */
export function payout(gap, { deductible, limit }) {
  const drop = -gap
  return drop <= deductible ? 0 : Math.min(drop, limit) - deductible
}

/**
 * Plain burn analysis, the baseline the model has to beat: each tier's average payout over the last
 * BURN_WINDOW sellable closures, marked up to the target profit (1 / (1 - TARGET_PROFIT), 1.6×).
 */
export const BURN_LOAD = 1 / (1 - TARGET_PROFIT)
export function burnRates(past) {
  const window = past.filter((g) => g.days <= MAX_CLOSURE_DAYS).slice(-BURN_WINDOW)
  return TIERS.map((t) => clampRate((window.reduce((n, g) => n + payout(g.gap, t), 0) / window.length) * BURN_LOAD * 1e6))
}

/**
 * Who buys cover, and how much, from what they can see on Friday: units covered per closure, by row. `every` is the
 * flat assumption; the others put the sales where the market looks volatile, which is when payouts cluster.
 */
export const DEMAND = {
  'every weekend': () => 1,
  'more when volatile': (r) => (r.stress ? r.stress.ratio ** 2 : 0),
  'only when volatile': (r) => (r.stress && r.stress.rank >= 0.75 ? 1 : 0),
}

/**
 * The markup at which `rows` (priced by `pricer`, whose mix is `mix`) give underwriters `target` profit under
 * `demand`. Bisection: profit rises with the markup, the contract's rate bounds aside.
 */
export function tuneLoad(rows, demand, { pricer = 'model', mix = MIX, target = TARGET_PROFIT } = {}) {
  const at = (load) =>
    profit(
      rows.map((r) => ({ ...r, tuned: { rates: TIERS.map((t) => clampRate(expectedPayout(r[pricer].sigma, t.deductible, t.limit, mix) * load * 1e6)) } })),
      'tuned',
      demand,
    )
  let lo = 0.05
  let hi = 5
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2
    if (at(mid) < target) lo = mid
    else hi = mid
  }
  return +((lo + hi) / 2).toFixed(3)
}

/** Underwriters' profit ratio, (premiums - payouts) / premiums, for a pricer, tiers and demand. */
export function profit(rows, pricer, demand = DEMAND['every weekend'], tiers = [0, 1, 2, 3, 4, 5, 6, 7, 8]) {
  let premiums = 0
  let payouts = 0
  for (const r of rows) {
    const w = demand(r)
    if (!w) continue
    for (const k of tiers) {
      if (!r[pricer].rates[k]) continue
      premiums += (w * r[pricer].rates[k]) / 1e6
      payouts += w * r.pay[k]
    }
  }
  return premiums ? 1 - payouts / premiums : null
}

/**
 * Replay one stock. `gaps` and `indexGaps` come from weekendGaps, oldest first. With `bars`, each row also carries
 * the stock's stress on the Friday before (stressSeries), for the demand scenarios. Each sellable closure is priced from
 * the weekends before it only: the stock's own, and the index's for the market floor. No earnings uplift: none of the
 * four stocks reports inside a weekend closure (they report midweek, after the close).
 * Each row holds, per pricer: { rates, sigma, floored, prob } (prob: the model's chance each tier pays).
 */
export function replay(gaps, { indexGaps = [], pricers = PRICERS, bars = [] } = {}) {
  const rows = []
  const stress = stressSeries(bars)
  let j = 0
  let b = 0
  for (let i = MIN_WEEKENDS; i < gaps.length; i++) {
    const g = gaps[i]
    while (j < indexGaps.length && indexGaps[j].t < g.t) j++
    while (b < bars.length && bars[b].t < g.t) b++ // bars[b - 1] is the Friday close
    if (g.days > MAX_CLOSURE_DAYS) continue
    const past = gaps.slice(0, i)
    const floor = marketFloor(indexGaps.slice(0, j))
    const row = { t: g.t, gap: g.gap, pay: TIERS.map((t) => payout(g.gap, t)), burn: { rates: burnRates(past) }, stress: b ? stress[b - 1] : null }
    for (const [name, p] of Object.entries(pricers)) {
      const m = priceMarket({
        gaps: past,
        earnings: null,
        floor: p.marketFloor ? floor * (p.floorScale ?? 1) : SIGMA_FLOOR,
        stress: p.stress ? (row.stress?.ratio ?? 1) : 1,
        mix: p.mix,
        load: p.load ?? LOAD,
      })
      row[name] = { rates: m.rates, sigma: m.sigma, floored: m.floored, prob: TIERS.map((t) => dropProb(m.sigma, t.deductible, p.mix)) }
    }
    rows.push(row)
  }
  return rows
}

/**
 * Maximum-likelihood fit of the mix's shape to weekend drops, each measured in the volatility the model would have
 * used that Friday. The volatility does not depend on the mix, so the fit is not circular. A grid, not an optimizer:
 * two parameters, and the answer stays easy to check.
 */
export function fitMix(z) {
  let best = null
  for (let share = 0.01; share <= 0.5 + 1e-9; share += 0.01) {
    for (let scale = 1.5; scale <= 8 + 1e-9; scale += 0.1) {
      const mix = { share: +share.toFixed(2), scale: +scale.toFixed(1), normalized: true }
      let ll = 0
      for (const x of z) ll += Math.log(dropDensity(x, mix))
      if (!best || ll > best.ll) best = { ...mix, ll }
    }
  }
  return best
}

/** Each drop in volatilities of the pricer that Friday: what fitMix takes. Exact zeros are stale opens, not drops. */
export const standardizedDrops = (rows, pricer = 'model') => rows.filter((r) => r.gap < 0).map((r) => -r.gap / r[pricer].sigma)

/**
 * Premiums, payouts and loss ratio per tier for one pricer ('model', 'previous', 'burn'), per unit covered each
 * closure. A closure where the tier had no quote (rate 0) sells nothing.
 */
export function tierStats(rows, pricer) {
  return TIERS.map((_, k) => {
    let premiums = 0
    let payouts = 0
    let sold = 0
    for (const r of rows) {
      const rate = r[pricer].rates[k]
      if (!rate) continue
      sold++
      premiums += rate / 1e6
      payouts += r.pay[k]
    }
    return { sold, premiums, payouts, lossRatio: premiums ? payouts / premiums : null }
  })
}

/**
 * How often each deductible was hit against how often the pricer said it would be. With a different probability each
 * closure, the count of hits has mean sum(p) and variance sum(p(1 - p)) (Poisson binomial); z beyond about 2 means
 * the model's tail is off. This is the time-varying form of Kupiec's proportion-of-failures test.
 */
export function triggerStats(rows, pricer = 'model') {
  return [0, 3, 6].map((k) => {
    const hits = rows.filter((r) => r.pay[k] > 0).length
    const expected = rows.reduce((n, r) => n + r[pricer].prob[k], 0)
    const variance = rows.reduce((n, r) => n + r[pricer].prob[k] * (1 - r[pricer].prob[k]), 0)
    return { deductible: TIERS[k].deductible, hits, expected, z: variance ? (hits - expected) / Math.sqrt(variance) : 0 }
  })
}

/** Loss ratio per calendar year for one tier and pricer. */
export function yearly(rows, pricer, k) {
  const by = new Map()
  for (const r of rows) {
    const rate = r[pricer].rates[k]
    if (!rate) continue
    const y = new Date(r.t).getUTCFullYear()
    const a = by.get(y) ?? { year: y, premiums: 0, payouts: 0 }
    a.premiums += rate / 1e6
    a.payouts += r.pay[k]
    by.set(y, a)
  }
  return [...by.values()].map((a) => ({ ...a, lossRatio: a.payouts / a.premiums }))
}

/**
 * The shared pool, one closure at a time, for tier `k`: every stock covered for 1 unit, and the pool sized so its
 * maximum payouts sit exactly at the contract's cap (capBps). Returns each closure's result as a share of the pool,
 * and the deepest peak-to-trough fall of an underwriter's balance.
 */
export function pool(byStock, pricer, k, capBps = 2000) {
  const maxPay = TIERS[k].limit - TIERS[k].deductible
  const days = new Map()
  for (const [sym, rows] of Object.entries(byStock)) {
    for (const r of rows) {
      const rate = r[pricer].rates[k]
      if (!rate) continue
      const key = new Date(r.t).toISOString().slice(0, 10)
      const d = days.get(key) ?? { day: key, premiums: 0, payouts: 0, reserved: 0, gaps: {} }
      d.premiums += rate / 1e6
      d.payouts += r.pay[k]
      d.reserved += maxPay
      d.gaps[sym] = r.gap
      days.set(key, d)
    }
  }
  const closures = [...days.values()].sort((a, b) => a.day.localeCompare(b.day))
  let balance = 1
  let peak = 1
  let maxDrawdown = 0
  for (const c of closures) {
    const size = c.reserved / (capBps / 10_000)
    c.result = (c.premiums - c.payouts) / size
    balance *= 1 + c.result
    peak = Math.max(peak, balance)
    maxDrawdown = Math.max(maxDrawdown, 1 - balance / peak)
  }
  return { closures, growth: balance, maxDrawdown }
}

/** What happened on closures a pricer priced at its floor: the calm stocks the floor is meant to protect. */
export function floorStats(rows, pricer, k) {
  const f = rows.filter((r) => r[pricer].floored && r[pricer].rates[k])
  const premiums = f.reduce((n, r) => n + r[pricer].rates[k] / 1e6, 0)
  const payouts = f.reduce((n, r) => n + r.pay[k], 0)
  const worst = f.reduce((w, r) => (r.gap < (w?.gap ?? 0) ? r : w), null)
  return { closures: f.length, premiums, payouts, lossRatio: premiums ? payouts / premiums : null, worst }
}
