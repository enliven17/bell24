// The pricing agent's model. Pure functions, so they are tested in test/pricing.test.mjs.
//
// A weekend gap is Monday's open over Friday's close, minus one. The pool pays on drops, so what matters is
// the chance and size of a drop past the deductible. The model treats the next gap as a mixture of two normals:
// most weekends look like the stock's own history, and one in seven is 2.5 times wilder (news, earnings, macro).

export const LOAD = 1.6 // premium over expected payout: pays underwriters for the capital they lock up
export const EVENT_SIGMA = 1.8 // earnings inside the closure scale the gap volatility by this much
export const MIN_RATE_PPM = 300
export const MAX_RATE_PPM = 50_000 // the contract rejects anything above this
export const REFERENCE_SIGMA = 0.03 // a "normal" stock, for the premium multiplier shown in the app

/** Weekend gaps from daily bars: the first open after a gap of two or more calendar days over the close before it. */
export function weekendGaps(bars) {
  const out = []
  for (let i = 1; i < bars.length; i++) {
    const a = bars[i - 1]
    const b = bars[i]
    if (!(a.close > 0 && b.open > 0)) continue
    if ((b.t - a.t) / 86_400_000 >= 2.5) out.push({ t: b.t, gap: b.open / a.close - 1 })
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

/** Expected payout per dollar covered with deductible `d` and limit `l`, gap volatility `s`. */
export function expectedPayout(s, d = 0.05, l = 0.15) {
  const one = (x) => excess(x, d) - excess(x, l)
  return 0.86 * one(s) + 0.14 * one(2.5 * s)
}

/** Rate in parts per million of covered, for a 10% band at a 5% deductible: what the contract stores. */
export function ratePpm(sigma) {
  const r = Math.round(expectedPayout(sigma) * LOAD * 1e6)
  return Math.min(Math.max(r, MIN_RATE_PPM), MAX_RATE_PPM)
}

/** 0 to 100. About 50 for a 2% weekly gap stock, about 80 at 5%. */
export const score = (sigma) => Math.min(99, Math.max(1, Math.round(100 * (1 - Math.exp(-sigma / 0.03)))))

export const level = (s) => (s >= 75 ? 'High' : s >= 55 ? 'Elevated' : s >= 30 ? 'Moderate' : 'Low')

/** Price one stock for the coming closure. */
export function priceMarket({ gaps, earnings }) {
  const recent = gaps.slice(-52).map((g) => g.gap)
  // Downside semi-deviation: the pool only pays on drops, so an upside jump (a buyout, a blowout quarter)
  // must not raise the price. Drops are clipped at -25% so one bad print cannot dominate.
  const downs = recent.map((g) => Math.max(Math.min(g, 0), -0.25))
  const sigmaHist = Math.max(Math.SQRT2 * rms(downs), 0.008)
  const sigma = sigmaHist * (earnings ? EVENT_SIGMA : 1)
  const rate = ratePpm(sigma)
  const s = score(sigma)
  return {
    sigma: +sigma.toFixed(4),
    sigmaHist: +sigmaHist.toFixed(4),
    rate,
    score: s,
    level: level(s),
    mult: +(rate / ratePpm(REFERENCE_SIGMA)).toFixed(2),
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
  out.push(`Downside gap volatility ${(m.sigmaHist * 100).toFixed(1)}% over ${m.weeks} weekends`)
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
