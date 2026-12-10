// The pricing agent's model. Pure functions, so they are tested in test/pricing.test.mjs.
//
// A weekend gap is Monday's open over Friday's close, minus one. The pool pays on drops, so what matters is
// the chance and size of a drop past the deductible. The model treats the next gap as a mixture of two normals
// (see MIX): most weekends are calm, a few are much wilder (news, macro), and together they have the volatility the
// stock showed over its last 52 weekends, or the market's over five years if that is higher (see marketFloor).

/** Underwriters' target share of premiums, (premiums - payouts) / premiums: what pays for the capital they lock up. */
export const TARGET_PROFIT = 0.375
/**
 * Markup over the model's expected payout, tuned so that over the backtest's last ten years every stock, the riskiest
 * included, makes TARGET_PROFIT when buyers come mostly in volatile weeks (npm run backtest -- --tune-load). Tuned on
 * the weakest stock, not the pooled average: a pooled markup lets calm stocks hide one that loses money. About 1
 * because pricing on the stressed volatility (see STRESS) already carries the margin.
 */
export const LOAD = 1.25
export const EVENT_SIGMA = 1.8 // earnings inside the closure scale the gap volatility by this much
export const MIN_RATE_PPM = 100 // the contract's bounds on a tier's rate
export const MAX_RATE_PPM = 50_000
export const REFERENCE_SIGMA = 0.03 // a "normal" stock, for the premium multiplier shown in the app
export const SIGMA_FLOOR = 0.008 // absolute floor, under the market floor
export const MIN_WEEKENDS = 40 // fewer weekends of history than this and the volatility estimate is noise
export const INDEX = 'QQQ' // the market floor's index: all four stocks are in the Nasdaq-100, and an ETF's open is a real trade
export const INDEX_WEEKENDS = 260 // five years: long enough to remember the last market-wide shock
/**
 * A single stock gaps more than the index, so the floor sits above it. 1.5 is the highest multiple at which every
 * stock's floor-priced weekends from 2000-2012 paid out under the target loss ratio and the tail forecast stayed
 * calibrated (npm run backtest -- --floor-sweep); 2 and above replace the stock's own volatility on most weekends
 * and overprice it again.
 */
export const INDEX_FLOOR_MULT = 1.5

/**
 * The gap distribution's shape: a `share` of weekends are `scale` times wilder than the rest. Normalized: the calm and
 * wild parts together have exactly the measured volatility, since the measured history already contains the wild
 * weekends. Fitted by maximum likelihood on 2000-2012 weekend drops (npm run backtest -- --fit) and checked on
 * 2013 onward, which the fit never saw.
 */
export const MIX = { share: 0.07, scale: 3.8, normalized: true }
/** The shape before calibration: the wild tail added on top of the measured volatility, inflating it about 1.7x. */
export const PREVIOUS_MIX = { share: 0.14, scale: 2.5, normalized: false }

/** Weekend gaps from daily bars: the first open after a gap of two or more calendar days over the close before it. */
export function weekendGaps(bars) {
  const out = []
  for (let i = 1; i < bars.length; i++) {
    const a = bars[i - 1]
    const b = bars[i]
    if (!(a.close > 0 && b.open > 0)) continue
    // An open exactly at the last close is usually a stale print in the data, not a flat weekend (1-2% of weekends
    // since 2000). Treat it as missing: dropping it raises the volatility estimate slightly and never adds a payout.
    if (b.open === a.close) continue
    const days = (b.t - a.t) / 86_400_000
    if (days >= 2.5) out.push({ t: b.t, gap: b.open / a.close - 1, days })
  }
  return out
}

export const rms = (xs) => (xs.length ? Math.sqrt(xs.reduce((s, x) => s + x * x, 0) / xs.length) : 0)

const phi = (z) => Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI)
/** Standard normal CDF (Abramowitz and Stegun 7.1.26, error under 1.5e-7). */
export function Phi(z) {
  const t = 1 / (1 + 0.3275911 * Math.abs(z) / Math.SQRT2)
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(z * z) / 2)
  return z >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y)
}

/** E[(D - k)+] for a drop D ~ N(0, s) restricted to D > k (call-spread style). */
const excess = (s, k) => s * phi(k / s) - k * (1 - Phi(k / s))

/** The calm part's volatility, for a total volatility `s`. */
const calmScale = (s, mix) => (mix.normalized ? s / Math.sqrt(1 - mix.share + mix.share * mix.scale ** 2) : s)

/** Expected payout per dollar covered with deductible `d` and limit `l`, gap volatility `s`. */
export function expectedPayout(s, d = 0.05, l = 0.15, mix = MIX) {
  const c = calmScale(s, mix)
  const one = (x) => excess(x, d) - excess(x, l)
  return (1 - mix.share) * one(c) + mix.share * one(mix.scale * c)
}

/** The model's probability that the gap is a drop deeper than `d`: how often a tier with that deductible pays. */
export function dropProb(s, d, mix = MIX) {
  const c = calmScale(s, mix)
  return (1 - mix.share) * (1 - Phi(d / c)) + mix.share * (1 - Phi(d / (mix.scale * c)))
}

/** Density of a drop of `z` volatilities (z > 0) under the mix: what calibration maximizes the likelihood of. */
export function dropDensity(z, mix) {
  const c = calmScale(1, mix)
  const w = mix.scale * c
  return 2 * ((1 - mix.share) * phi(z / c) / c + mix.share * phi(z / w) / w)
}

/** A rate in ppm, inside the contract's bounds: 0 (no quote) above the ceiling, the floor below it. */
export const clampRate = (r) => (r > MAX_RATE_PPM ? 0 : Math.max(Math.round(r), MIN_RATE_PPM))

/** The contract's tiers, in its order: tier = deductibleIndex * 3 + limitIndex. */
export const TIERS = [0.03, 0.05, 0.08].flatMap((deductible) => [0.1, 0.15, 0.2].map((limit) => ({ deductible, limit })))
export const REFERENCE_TIER = 4 // 5% deductible, 15% limit

/**
 * Premium for one tier, in ppm of covered: its own expected payout times the load. 0 (no quote) when the fair price
 * is above what the contract accepts: refusing to sell beats selling below cost.
 */
export function tierRate(sigma, { deductible, limit }, mix = MIX, load = LOAD) {
  return clampRate(expectedPayout(sigma, deductible, limit, mix) * load * 1e6)
}

/** Every tier's rate, in the contract's tier order. */
export const tierRates = (sigma, mix = MIX, load = LOAD) => TIERS.map((t) => tierRate(sigma, t, mix, load))

/** The reference tier's rate (5% to 15%), shown in the app and the note. */
export const ratePpm = (sigma) => tierRate(sigma, TIERS[REFERENCE_TIER])

/**
 * The rates to post, given what is live. The contract lets the agent raise a rate or withdraw a quote (0), never cut
 * one, so a lower fresh price keeps the live rate. A market the agent could not price keeps its live rates and score.
 */
export function mergeRates(fresh, live) {
  return fresh.map((r, i) => (r === null ? live[i].map(Number) : r.map((x, t) => (x === 0 ? 0 : Math.max(x, Number(live[i][t]))))))
}

/** 0 to 100. About 50 for a 2% weekly gap stock, about 80 at 5%. */
export const score = (sigma) => Math.min(99, Math.max(1, Math.round(100 * (1 - Math.exp(-sigma / 0.03)))))

export const level = (s) => (s >= 75 ? 'High' : s >= 55 ? 'Elevated' : s >= 30 ? 'Moderate' : 'Low')

/**
 * Downside semi-deviation of the last `n` gaps, scaled to a volatility. The pool only pays on drops, so an upside jump
 * (a buyout, a blowout quarter) must not raise the price. Drops are clipped at -25% so one bad print cannot dominate.
 */
export function downsideSigma(gaps, n) {
  return Math.SQRT2 * rms(gaps.slice(-n).map((g) => Math.max(Math.min(g.gap, 0), -0.25)))
}

/**
 * The market floor: no stock is priced calmer than INDEX_FLOOR_MULT times the index's weekend volatility over five
 * years. A stock's last 52 weekends can be calm right up to a market-wide shock (Aug 2015, Aug 2024); five years of
 * the index remember the last one. `indexGaps` must end before the closure being priced.
 */
export const marketFloor = (indexGaps) => Math.max(INDEX_FLOOR_MULT * downsideSigma(indexGaps, INDEX_WEEKENDS), SIGMA_FLOOR)

/**
 * How volatile a stock looks at each day's close: the volatility of its last STRESS.days daily close-to-close returns,
 * as a ratio to that volatility's median over the year before (`ratio`, 1 = usual), and its rank in that year (`rank`,
 * 0.9 = more volatile than 90% of the year's days). Null until there is a year of data. Buyers see this; the price
 * must too, or cover sells cheapest exactly when the big Monday drops cluster.
 */
export const STRESS = { days: 20, year: 252 }

/**
 * The contract settles on the feed's price at 10:00 ET Monday, not the 9:30 open the gap history measures. Over the
 * feeds' first four months (Aug to Dec 2026, 354 days, all four stocks) the 10:00 price sat a random distance from
 * the open, with a standard deviation of 0.52 times the stock's 20-day daily volatility (0.56 on Mondays), and no
 * bias. That extra move is priced in as independent noise of this size.
 */
export const SETTLE_NOISE = 0.56
export function stressSeries(bars, n = STRESS.days, year = STRESS.year) {
  const vol = bars.map((_, i) => {
    if (i < n) return null
    const r = []
    for (let k = i - n + 1; k <= i; k++) r.push(Math.log(bars[k].close / bars[k - 1].close))
    const mean = r.reduce((a, b) => a + b, 0) / n
    return Math.sqrt(r.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1))
  })
  return vol.map((v, i) => {
    if (v === null || i < n + year) return null
    const past = vol.slice(i - year, i).sort((a, b) => a - b)
    return { ratio: v / past[Math.floor(year / 2)], rank: past.filter((x) => x < v).length / year, vol: v }
  })
}

/**
 * Price one stock for the coming closure. `floor` is the market floor (marketFloor); `stress` the stock's stress ratio
 * and `dailyVol` its 20-day daily volatility at the latest close (stressSeries). A stock swinging twice its usual amount
 * is priced at twice the weekend volatility, never less than usual; the move from the open to the 10:00 settlement
 * price (SETTLE_NOISE) is added on top.
 */
export function priceMarket({ gaps, earnings, floor = SIGMA_FLOOR, stress = 1, dailyVol = 0, mix = MIX, load = LOAD }) {
  const recent = gaps.slice(-52).map((g) => g.gap)
  const own = downsideSigma(gaps, 52)
  const sigmaHist = Math.max(own, floor)
  const gapSigma = sigmaHist * Math.max(1, stress) * (earnings ? EVENT_SIGMA : 1)
  const sigma = Math.hypot(gapSigma, SETTLE_NOISE * dailyVol)
  const rates = tierRates(sigma, mix, load)
  const rate = rates[REFERENCE_TIER]
  const s = score(sigma)
  return {
    sigma: +sigma.toFixed(4),
    sigmaHist: +sigmaHist.toFixed(4),
    floor: +floor.toFixed(4),
    floored: own < floor,
    stress: +stress.toFixed(2),
    rate,
    rates,
    score: s,
    level: level(s),
    mult: +(expectedPayout(sigma, 0.05, 0.15, mix) / expectedPayout(REFERENCE_SIGMA, 0.05, 0.15, mix)).toFixed(2),
    gaps: recent.slice(-8).map((g) => +(g * 100).toFixed(2)),
    worst: +(Math.min(0, ...recent) * 100).toFixed(2),
    hits: recent.filter((g) => g <= -0.05).length,
    weeks: recent.length,
  }
}

/** The plain-language drivers shown next to each score. */
export function drivers(m, earnings) {
  const out = []
  if (earnings) out.push(earnings)
  if (m.stress >= 1.1) out.push(`Swinging ${m.stress.toFixed(1)}× its usual amount over the last ${STRESS.days} trading days`)
  if (m.floored) out.push(`Priced at the market floor, ${(m.floor * 100).toFixed(1)}%: ${INDEX_FLOOR_MULT}× ${INDEX}'s weekend volatility over five years`)
  else out.push(`Downside gap volatility ${(m.sigmaHist * 100).toFixed(1)}% over ${m.weeks} weekends`)
  out.push(m.hits ? `${m.hits} of ${m.weeks} opened down 5% or more` : `No 5% drop in ${m.weeks} weekends`)
  if (m.worst < -3) out.push(`Worst open ${m.worst.toFixed(1)}%`)
  return out
}

/** Fallback note when no language model is configured or it fails. */
export function templateNote(priced) {
  const rows = Object.entries(priced).sort((a, b) => b[1].score - a[1].score)
  const [topSym, top] = rows[0]
  const calm = rows.slice(1).filter(([, m]) => m.mult <= 1.1).map(([s]) => s.replace(/c$/, ''))
  const t = topSym.replace(/c$/, '')
  const headline = top.mult >= 1.5 ? `${t} premiums ${top.mult.toFixed(1)}× normal this closure.` : `A ${top.level.toLowerCase()} closure. ${t} leads the risk table.`
  const why = top.drivers[0].startsWith('Earnings') ? `${top.drivers[0]}.` : `Its downside gap volatility is ${(top.sigmaHist * 100).toFixed(1)}%, and ${top.hits} of the last ${top.weeks} closures opened down 5% or more.`
  const tail = calm.length ? ` ${calm.join(', ')} ${calm.length === 1 ? 'stays' : 'stay'} near normal.` : ''
  return { headline, body: `${t} carries the most risk. ${why}${tail}` }
}
