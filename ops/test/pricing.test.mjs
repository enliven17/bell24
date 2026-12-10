import { test } from 'node:test'
import assert from 'node:assert/strict'
import { expectedPayout, LOAD, MAX_RATE_PPM, MIN_RATE_PPM, Phi, priceMarket, ratePpm, score, TIERS, tierRates, weekendGaps, templateNote, drivers } from '../lib/pricing.mjs'
import { nextClosure, nyTime, nyDate, marketOpen } from '../lib/time.mjs'

test('normal CDF', () => {
  assert.ok(Math.abs(Phi(0) - 0.5) < 1e-7)
  assert.ok(Math.abs(Phi(1.96) - 0.975) < 1e-4)
  assert.ok(Math.abs(Phi(-1.96) - 0.025) < 1e-4)
})

test('expected payout grows with volatility and stays inside the band', () => {
  const lo = expectedPayout(0.01)
  const mid = expectedPayout(0.03)
  const hi = expectedPayout(0.08)
  assert.ok(lo < mid && mid < hi)
  assert.ok(hi < 0.10)
  // 3% gap vol: roughly 0.06% of covered per weekend under a plain normal, more with the fat tail
  assert.ok(mid > 0.0005 && mid < 0.003, String(mid))
})

test('rates stay inside the contract bounds, or withdraw the quote', () => {
  assert.equal(ratePpm(0.0001), MIN_RATE_PPM)
  for (const sigma of [0.001, 0.01, 0.03, 0.08, 0.2, 1]) {
    for (const r of tierRates(sigma)) assert.ok(r === 0 || (r >= MIN_RATE_PPM && r <= MAX_RATE_PPM), `${sigma}: ${r}`)
  }
  // Too wild to sell below cost: the widest tier stops quoting before the narrowest one.
  const wild = tierRates(0.3)
  assert.equal(wild[2], 0) // 3% to 20%
  assert.ok(wild[6] > 0) // 8% to 10%
})

test('each tier is priced on its own expected payout, not as a multiple of one rate', () => {
  for (const sigma of [0.015, 0.03, 0.06]) {
    const r = tierRates(sigma)
    TIERS.forEach((t, i) => {
      if (r[i] <= MIN_RATE_PPM) return // floored
      const fair = expectedPayout(sigma, t.deductible, t.limit) * LOAD * 1e6
      assert.ok(Math.abs(r[i] - fair) <= 1, `${sigma} tier ${i}: ${r[i]} vs ${fair}`)
    })
    // A lower deductible always costs more, a higher limit never costs less.
    assert.ok(r[1] > r[4] && r[4] > r[7])
    assert.ok(r[3] <= r[4] && r[4] <= r[5])
  }
})

test('score is monotone', () => {
  assert.ok(score(0.01) < score(0.02) && score(0.02) < score(0.05))
  assert.ok(score(0.5) <= 99 && score(0) >= 1)
})

test('weekend gaps skip weekday moves', () => {
  const day = 86_400_000
  const fri = Date.UTC(2026, 10, 20, 21)
  const bars = [
    { t: fri - day, open: 100, close: 100 },
    { t: fri, open: 100, close: 100 },
    { t: fri + 3 * day, open: 91, close: 92 }, // Monday -9%
    { t: fri + 4 * day, open: 95, close: 95 },
  ]
  const g = weekendGaps(bars)
  assert.equal(g.length, 1)
  assert.ok(Math.abs(g[0].gap + 0.09) < 1e-12)
})

test('upside jumps do not raise the price', () => {
  const base = Array.from({ length: 52 }, (_, i) => ({ t: i, gap: (i % 2 ? 1 : -1) * 0.02 }))
  const jump = base.map((g, i) => (i === 11 ? { ...g, gap: 0.33 } : g))
  assert.equal(priceMarket({ gaps: jump, earnings: null }).rate, priceMarket({ gaps: base, earnings: null }).rate)
  assert.ok(Math.abs(priceMarket({ gaps: base, earnings: null }).sigmaHist - 0.02) < 1e-9)
})

test('earnings raise the price', () => {
  const gaps = Array.from({ length: 52 }, (_, i) => ({ t: i, gap: (i % 2 ? 1 : -1) * 0.02 }))
  const calm = priceMarket({ gaps, earnings: null })
  const hot = priceMarket({ gaps, earnings: 'Earnings Fri after close' })
  assert.ok(hot.rate > calm.rate && hot.score > calm.score)
  const note = templateNote({ NVDAc: { ...hot, drivers: drivers(hot, 'Earnings Fri after close') }, AAPLc: { ...calm, drivers: drivers(calm) } })
  assert.match(note.headline, /NVDA/)
})

test('NY time conversion handles both offsets', () => {
  assert.equal(new Date(nyTime('2026-12-04', 16, 0)).toISOString(), '2026-12-04T21:00:00.000Z')
  assert.equal(new Date(nyTime('2026-07-10', 16, 0)).toISOString(), '2026-07-10T20:00:00.000Z')
  assert.equal(nyDate(Date.UTC(2026, 11, 5, 3)), '2026-12-04')
})

test('next closure: plain weekend', () => {
  const c = nextClosure(Date.UTC(2026, 11, 2, 15)) // Wed Dec 2
  assert.equal(c.closeDay, '2026-12-04')
  assert.equal(c.openDay, '2026-12-07')
  assert.equal(new Date(c.opensAt).toISOString(), '2026-12-07T14:30:00.000Z')
})

test('next closure: Christmas Friday closes Thursday at 1pm', () => {
  const c = nextClosure(Date.UTC(2026, 11, 21, 15))
  assert.equal(c.closeDay, '2026-12-24')
  assert.equal(new Date(c.closesAt).toISOString(), '2026-12-24T18:00:00.000Z')
  assert.equal(c.openDay, '2026-12-28')
})

test('next closure: Martin Luther King Monday opens Tuesday', () => {
  const c = nextClosure(Date.UTC(2027, 0, 12, 15))
  assert.equal(c.closeDay, '2027-01-15')
  assert.equal(c.openDay, '2027-01-19')
})

test('next closure: after the bell rolls to next week', () => {
  const c = nextClosure(Date.UTC(2026, 11, 4, 21, 5)) // Fri 4:05pm ET
  assert.equal(c.closeDay, '2026-12-11')
})

test('market open', () => {
  assert.equal(marketOpen(Date.UTC(2026, 11, 2, 15)), true) // Wed 10am ET
  assert.equal(marketOpen(Date.UTC(2026, 11, 5, 15)), false) // Saturday
  assert.equal(marketOpen(Date.UTC(2026, 11, 25, 15)), false) // Christmas
})
