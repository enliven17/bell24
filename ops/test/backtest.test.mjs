import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DEMAND, burnRates, fitMix, payout, pool, profit, replay, tierStats, triggerStats, tuneLoad } from '../lib/backtest.mjs'
import { INDEX_FLOOR_MULT, TIERS } from '../lib/pricing.mjs'

const T515 = TIERS[4]
const close = (a, b) => Math.abs(a - b) < 1e-12

test('payout matches the contract (README and Bell24.t.sol test_payoutTable)', () => {
  assert.ok(close(payout(-0.09, T515), 0.04))
  assert.equal(payout(-0.03, T515), 0)
  assert.ok(close(payout(-0.25, T515), 0.1))
  assert.equal(payout(0.2, T515), 0)
})

/** Quiet alternating gaps of `size`, then whatever comes next. */
const history = (n, tail = [], size = 0.01) => [...Array.from({ length: n }, (_, i) => ({ t: i, gap: i % 2 ? size : -size, days: 3 })), ...tail]

test('no look-ahead: a closure is priced only from the weekends before it', () => {
  const calm = replay(history(60, [{ t: 60, gap: -0.02, days: 3 }, { t: 61, gap: 0.01, days: 3 }]))
  const crash = replay(history(60, [{ t: 60, gap: -0.02, days: 3 }, { t: 61, gap: -0.3, days: 3 }]))
  const at = (rows, t) => rows.find((r) => r.t === t)
  assert.deepEqual(at(calm, 60).model, at(crash, 60).model) // the crash after it changes nothing
  assert.deepEqual(at(calm, 61).model, at(crash, 61).model) // nor the crash itself
  assert.ok(crash.at(-1).pay[4] > 0 && calm.at(-1).pay[4] === 0)
})

test('closures longer than the contract allows are not sold, but stay in the history', () => {
  const rows = replay(history(60, [{ t: 60, gap: -0.2, days: 7 }, { t: 61, gap: 0.01, days: 3 }]))
  assert.equal(rows.find((r) => r.t === 60), undefined)
  const quiet = replay(history(60, [{ t: 60, gap: 0.0, days: 7 }, { t: 61, gap: 0.01, days: 3 }]))
  assert.ok(rows.at(-1).model.sigma > quiet.at(-1).model.sigma) // the 9/11-style gap still raises the next price
})

test('the market floor lifts a calm stock to the index, using only index weekends before the closure', () => {
  const stock = history(60, [], 0.001) // far calmer than the absolute floor
  const index = history(60, [], 0.03)
  const rows = replay(stock, { indexGaps: index })
  const last = rows.at(-1)
  // 30 drops of 0.03 in 59 index weekends: 0.0302, times the floor multiple
  assert.ok(last.model.floored && Math.abs(last.model.sigma - INDEX_FLOOR_MULT * 0.0302) < 1e-3, String(last.model.sigma))
  assert.equal(last.previous.sigma, 0.008) // the old fixed floor
  // An index crash on the same Monday must not reach that Monday's price.
  const crashed = index.map((g) => (g.t === 59 ? { ...g, gap: -0.25 } : g))
  assert.deepEqual(replay(stock, { indexGaps: crashed }).at(-1).model, last.model)
})

test('the volatility a buyer sees uses only prices up to the Friday close', () => {
  const day = 86_400_000
  // 300 weekdays of steady 1% swings, then a week of 5% swings, with weekends between Friday and Monday
  const bars = []
  let px = 100
  for (let i = 0, t = 0; i < 310; i++) {
    t += i % 5 === 0 && i ? 3 * day : day
    px *= 1 + (i % 2 ? 1 : -1) * (i >= 300 ? 0.05 : 0.01)
    bars.push({ t, open: px, close: px })
  }
  const gaps = Array.from({ length: 60 }, (_, i) => ({ t: bars[250 + i].t, gap: 0, days: 3 }))
  const rows = replay(gaps, { bars })
  const last = rows.at(-1)
  assert.ok(last.stress.ratio > 1.5 && last.stress.rank === 1, JSON.stringify(last.stress))
  assert.ok(Math.abs(rows.find((r) => r.t === bars[295].t).stress.ratio - 1) < 0.05) // a usual day
  // A crash in the Monday bar itself must not reach that Monday's stress.
  const crashed = bars.map((b) => (b.t === last.t ? { ...b, close: b.close * 0.5 } : b))
  assert.deepEqual(replay(gaps, { bars: crashed }).at(-1).stress, last.stress)
})

test('burn rates average past payouts, times the load', () => {
  const past = [...Array.from({ length: 9 }, (_, i) => ({ t: i, gap: 0, days: 3 })), { t: 9, gap: -0.09, days: 3 }]
  // one -9% in ten closures: 0.004 per closure at 5-15%, times 1.6 = 6400 ppm
  assert.equal(burnRates(past)[4], 6400)
})

test('the fit recovers a known mix', () => {
  // Drops from a normalized mix with share 0.1 and scale 3, total volatility 1 (seeded, so the test is stable).
  let seed = 42
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31)
  const normal = () => Math.sqrt(-2 * Math.log(rand() || 1e-12)) * Math.cos(2 * Math.PI * rand())
  const calm = 1 / Math.sqrt(0.9 + 0.1 * 9)
  const z = Array.from({ length: 20_000 }, () => Math.abs(normal() * calm * (rand() < 0.1 ? 3 : 1)))
  const fit = fitMix(z)
  assert.ok(Math.abs(fit.share - 0.1) <= 0.03 && Math.abs(fit.scale - 3) <= 0.4, JSON.stringify(fit))
})

test('loss ratio, trigger counts and pool arithmetic', () => {
  const rows = [
    { t: 0, gap: -0.09, model: { rates: Array(9).fill(20_000), prob: Array(9).fill(0.5) }, burn: { rates: Array(9).fill(0) }, pay: TIERS.map((t) => payout(-0.09, t)) },
    { t: 7 * 86_400_000, gap: 0, model: { rates: Array(9).fill(20_000), prob: Array(9).fill(0.5) }, burn: { rates: Array(9).fill(0) }, pay: Array(9).fill(0) },
  ]
  const s = tierStats(rows, 'model')[4]
  assert.ok(close(s.premiums, 0.04) && close(s.payouts, 0.04) && close(s.lossRatio, 1))
  assert.equal(tierStats(rows, 'burn')[4].sold, 0) // no quote, nothing sold
  const z = triggerStats(rows)[1] // 5% deductible: one hit, one expected
  assert.equal(z.hits, 1)
  assert.ok(close(z.expected, 1) && close(z.z, 0))
  // pool sized at the 20% cap: 0.10 max payout needs 0.5 of pool; -0.02 + 0.02 over two closures
  const p = pool({ X: rows }, 'model', 4)
  assert.ok(close(p.closures[0].result, (0.02 - 0.04) / 0.5))
  assert.ok(close(p.closures[1].result, 0.02 / 0.5))
})

test('tuneLoad finds the markup that lands on the target profit', () => {
  const rows = Array.from({ length: 200 }, (_, i) => ({
    t: i,
    pay: Array(9).fill(i % 50 === 0 ? 0.02 : 0),
    model: { sigma: 0.02, rates: Array(9).fill(1000) },
    stress: { ratio: 1, rank: 0.5 },
  }))
  const load = tuneLoad(rows, DEMAND['every weekend'], { target: 0.375 })
  assert.ok(load > 0 && load < 5, String(load))
  assert.ok(tuneLoad(rows, DEMAND['every weekend'], { target: 0.6 }) > load) // more profit needs more markup
  assert.equal(profit(rows, 'model', () => 0), null) // nobody buys: no ratio
})

test('pricing rises with stress, never falls below the calm price', async () => {
  const { priceMarket } = await import('../lib/pricing.mjs')
  const gaps = Array.from({ length: 60 }, (_, i) => ({ t: i, gap: i % 7 ? 0.004 : -0.02, days: 3 }))
  const calm = priceMarket({ gaps, earnings: null, floor: 0.01 })
  assert.deepEqual(priceMarket({ gaps, earnings: null, floor: 0.01, stress: 0.5 }).rates, calm.rates)
  const hot = priceMarket({ gaps, earnings: null, floor: 0.01, stress: 2 })
  assert.ok(Math.abs(hot.sigma - 2 * calm.sigma) < 1e-3)
  assert.ok(hot.rates[4] > calm.rates[4])
})
