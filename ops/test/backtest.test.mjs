import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DEMAND, burnRates, fitMix, payout, pool, profit, replay, settledHit, settledPayout, tierStats, triggerStats, tuneLoad, walkForward } from '../lib/backtest.mjs'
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

test('settling at 10:00 instead of the open adds payouts around the deductible, and none without the move', () => {
  const tier = { deductible: 0.05, limit: 0.15 }
  for (const g of [0.01, -0.04, -0.09, -0.2]) assert.equal(settledPayout(g, tier, 0), payout(g, tier))
  assert.ok(settledPayout(-0.04, tier, 0.01) > 0) // a -4% open can settle past -5%
  assert.ok(settledPayout(-0.09, tier, 0.01) > 0.039 && settledPayout(-0.09, tier, 0.01) < 0.041) // mid-band: same on average
  assert.ok(Math.abs(settledHit(-0.05, tier, 0.01) - 0.5) < 0.02) // right at the deductible: a coin flip
  assert.equal(settledHit(-0.06, tier, 0), 1)
})

test('walk-forward prices each year only with markups tuned on earlier years', () => {
  const Y = 365.25 * 86_400_000
  const now = 30 * Y
  // Calm for 20 years, then a year that pays a lot: the markup for that year must not know about it.
  const rows = Array.from({ length: 30 * 52 }, (_, i) => {
    const t = (i / 52) * Y
    const bad = t >= 29 * Y && i % 10 === 0
    return { t, pay: Array(9).fill(bad ? 0.05 : i % 40 === 0 ? 0.01 : 0), model: { sigma: 0.02, rates: Array(9).fill(500) } }
  })
  const before = walkForward({ X: rows }, DEMAND['every weekend'], { now, years: 2 })
  const after = walkForward({ X: rows.map((r) => (r.t >= 29 * Y ? { ...r, pay: Array(9).fill(0.2) } : r)) }, DEMAND['every weekend'], { now, years: 2 })
  assert.deepEqual(after.loads, before.loads)
  assert.equal(before.rows.X.length, 2 * 52)
})

test('the move to 10:00 widens the price; stale flat opens are not weekends', async () => {
  const { priceMarket, weekendGaps } = await import('../lib/pricing.mjs')
  const gaps = Array.from({ length: 60 }, (_, i) => ({ t: i, gap: i % 7 ? 0.004 : -0.03, days: 3 }))
  const a = priceMarket({ gaps, earnings: null, floor: 0.01 })
  const b = priceMarket({ gaps, earnings: null, floor: 0.01, dailyVol: 0.02 })
  assert.ok(b.sigma > a.sigma && b.rates[4] > a.rates[4])
  const day = 86_400_000
  const bars = [{ t: 0, open: 100, close: 100 }, { t: 3 * day, open: 100, close: 101 }, { t: 4 * day, open: 101, close: 101 }]
  assert.equal(weekendGaps(bars).length, 0)
})

test('a bad Yahoo print is replaced by the feed, and stops moving the price', async () => {
  const { checkAgainstFeed } = await import('../lib/data.mjs')
  const { nyTime } = await import('../lib/time.mjs')
  const { stressSeries } = await import('../lib/pricing.mjs')
  // 300 trading days of a quiet stock, and a feed that agrees with every close and open
  const days = []
  for (let t = Date.UTC(2025, 0, 6); days.length < 300; t += 86_400_000) {
    const wd = new Date(t).getUTCDay()
    if (wd > 0 && wd < 6) days.push(new Date(t).toISOString().slice(0, 10))
  }
  const px = (i) => 100 * (1 + 0.01 * Math.sin(i))
  const bars = days.map((d, i) => ({ t: nyTime(d, 9, 30), open: px(i) * 0.999, close: px(i) }))
  const rounds = days.flatMap((d, i) => [
    { t: nyTime(d, 9, 34), p: px(i) * 0.999 },
    { t: nyTime(d, 15, 59), p: px(i) * 1.003 }, // feed and close a little apart, as live
  ])
  assert.deepEqual(checkAgainstFeed(bars, rounds).fixed, [])
  // One close printed at half the price, and one open 30% low.
  const bad = bars.map((b, i) => (i === 295 ? { ...b, close: b.close / 2 } : i === 290 ? { ...b, open: b.open * 0.7 } : b))
  const { bars: fixed, fixed: what } = checkAgainstFeed(bad, rounds)
  assert.deepEqual(what.map((f) => f.field), ['open', 'close'])
  assert.ok(stressSeries(bad).at(-1).ratio > 5)
  assert.ok(Math.abs(stressSeries(fixed).at(-1).ratio - stressSeries(bars).at(-1).ratio) < 0.05)
  // Days the feed does not cover are left alone.
  assert.deepEqual(checkAgainstFeed(bad, rounds.slice(-4)).fixed, [])
})

test('daily bars fall back to Nasdaq when Yahoo fails, and fail only when both do', async () => {
  const { dailyBars } = await import('../lib/data.mjs')
  const { nyDate, nyTime } = await import('../lib/time.mjs')
  const now = Date.UTC(2026, 11, 10, 20)
  const rows = []
  for (let t = now - 2 * 365 * 86_400_000; t < now; t += 86_400_000) {
    const wd = new Date(t).getUTCDay()
    if (wd === 0 || wd === 6) continue
    const [y, m, d] = nyDate(t).split('-')
    rows.unshift({ date: `${m}/${d}/${y}`, open: '$1,000.50', close: '$1,001.25' }) // newest first, like Nasdaq
  }
  const real = globalThis.fetch
  const serve = (yahoo) => async (url) => {
    if (String(url).includes('yahoo')) return yahoo()
    const etf = String(url).includes('assetclass=etf')
    return new Response(JSON.stringify({ data: etf ? null : { tradesTable: { rows } } }))
  }
  try {
    globalThis.fetch = serve(() => new Response('', { status: 503 }))
    const r = await dailyBars('NVDA', now)
    assert.equal(r.source, 'Nasdaq')
    assert.match(r.errors[0], /Yahoo Finance: 503/)
    assert.equal(r.bars.at(-1).open, 1000.5)
    assert.equal(r.bars.at(-1).t, nyTime(rows[0].date.replace(/(\d+)\/(\d+)\/(\d+)/, '$3-$1-$2'), 9, 30))
    assert.ok(r.bars.every((b, i) => i === 0 || b.t > r.bars[i - 1].t))
    globalThis.fetch = async () => new Response('', { status: 503 })
    await assert.rejects(dailyBars('NVDA', now), /Yahoo Finance: 503.*Nasdaq: 503/)
  } finally {
    globalThis.fetch = real
  }
})

test('the earnings calendar falls back to Yahoo, counting any earnings day in the closure', async () => {
  const { earningsInClosure } = await import('../lib/data.mjs')
  const fri = Date.UTC(2026, 11, 11, 21) // Fri Dec 11, 4pm ET
  const at = { NVDA: [fri], AAPL: [Date.UTC(2027, 0, 28, 21)], META: [Date.UTC(2026, 11, 14, 12), Date.UTC(2026, 11, 16, 12)] }
  const real = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url, o) => {
    const u = String(url)
    seen.push(u)
    if (u.includes('nasdaq.com')) return new Response('{"data":null}') // malformed: not "no earnings"
    if (u.includes('fc.yahoo.com')) return new Response('', { status: 404, headers: { 'set-cookie': 'A3=session; Path=/' } })
    assert.equal(o.headers.Cookie, 'A3=session')
    if (u.includes('getcrumb')) return o.headers.Accept === 'application/json' ? new Response('', { status: 406 }) : new Response('abc123') // as live
    assert.match(u, /crumb=abc123/)
    const t = u.match(/quoteSummary\/(\w+)/)[1]
    const earningsDate = (at[t] ?? []).map((ms) => ({ raw: ms / 1000 }))
    return new Response(JSON.stringify({ quoteSummary: { result: [{ calendarEvents: { earnings: { earningsDate, isEarningsDateEstimate: t === 'META' } } }] } }))
  }
  try {
    const r = await earningsInClosure('2026-12-11', '2026-12-14', ['NVDA', 'AAPL', 'META', 'GOOGL'])
    assert.equal(r.source, 'Yahoo Finance')
    assert.match(r.errors[0], /Nasdaq: Malformed/)
    assert.deepEqual(Object.keys(r.earnings).sort(), ['META', 'NVDA'])
    assert.match(r.earnings.META, /Mon.*estimated/)
    // Both calendars down: the agent must not read that as a calm week.
    globalThis.fetch = async () => new Response('', { status: 503 })
    await assert.rejects(earningsInClosure('2026-12-11', '2026-12-14', ['NVDA']), /Nasdaq: 503.*Yahoo Finance: /)
  } finally {
    globalThis.fetch = real
  }
})
