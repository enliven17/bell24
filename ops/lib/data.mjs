// Public data the pricing agent reads. No keys needed.
const UA = { 'User-Agent': 'Mozilla/5.0 (bell24 pricing agent)', Accept: 'application/json' }

import { EARLY_CLOSE, nyDate, nyTime } from './time.mjs'

export async function getJson(url) {
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(20_000) })
  if (!res.ok) throw new Error(`${res.status} from ${new URL(url).host}`)
  return res.json()
}

const DAY = 86_400_000

/**
 * Daily bars for a US listing (two years unless `range` says otherwise), from Yahoo Finance's chart endpoint. Throws
 * unless the answer looks like real history: a year or more of bars, the latest from the last week, in time order.
 * The agent does not quote a market it cannot check.
 */
export async function dailyBars(ticker, nowMs = Date.now(), range = '2y') {
  const bars = await yahooBars(ticker, `range=${range}`)
  checkBars(ticker, bars, nowMs)
  return bars
}

/** Every daily bar since `fromMs`, for the backtest. Explicit dates: Yahoo turns range=max into monthly bars. */
export async function historyBars(ticker, fromMs, nowMs = Date.now()) {
  const bars = await yahooBars(ticker, `period1=${Math.floor(fromMs / 1000)}&period2=${Math.floor(nowMs / 1000)}`)
  checkBars(ticker, bars, nowMs)
  return bars
}

async function yahooBars(ticker, query) {
  const j = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?${query}&interval=1d`)
  const r = j?.chart?.result?.[0]
  const q = r?.indicators?.quote?.[0]
  if (!r?.timestamp || !q) throw new Error(`No bars for ${ticker}`)
  return r.timestamp
    .map((t, i) => ({ t: t * 1000, open: q.open[i], close: q.close[i] }))
    .filter((b) => b.open > 0 && b.close > 0)
}

export function checkBars(ticker, bars, nowMs) {
  if (bars.length < 250) throw new Error(`${ticker}: only ${bars.length} daily bars`)
  const last = bars[bars.length - 1].t
  if (nowMs - last > 7 * DAY) throw new Error(`${ticker}: latest bar is ${Math.floor((nowMs - last) / DAY)} days old`)
  for (let i = 1; i < bars.length; i++) if (bars[i].t <= bars[i - 1].t) throw new Error(`${ticker}: bars out of order`)
}

/**
 * How far Yahoo may sit from the Chainlink feed before its price counts as a bad print. Measured Aug to Dec 2026 on
 * all four stocks: the close and the feed at 16:00 were never more than 0.8% apart; the open and the feed at 9:35
 * never more than 4.6% (the first minutes trade fast). Past these limits the feed is right: it is what the contract
 * settles on.
 */
export const FEED_CHECK = { close: 0.02, open: 0.1 }

/**
 * Check daily bars against the stock's Chainlink feed history (`rounds`, [{ t, p }] oldest first) and replace any
 * close or open that is off by more than FEED_CHECK with the feed's price at that time. One bad print would otherwise
 * read as a huge move: weeks of overpriced cover from the 20-day stress, a year of it from the weekend gaps. Days the
 * feed does not cover, or where its last update is too old to compare, are left alone.
 */
export function checkAgainstFeed(bars, rounds) {
  const fixed = []
  if (!rounds.length) return { bars, fixed }
  const liveAt = (t, maxAge) => {
    let lo = 0
    let hi = rounds.length - 1
    if (rounds[0].t > t) return null
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (rounds[mid].t <= t) lo = mid
      else hi = mid - 1
    }
    return t - rounds[lo].t <= maxAge ? rounds[lo].p : null
  }
  const out = bars.map((b) => {
    const day = nyDate(b.t)
    const c = { ...b }
    const close = liveAt(nyTime(day, EARLY_CLOSE.has(day) ? 13 : 16, 0), 6 * 3_600_000)
    if (close && Math.abs(b.close / close - 1) > FEED_CHECK.close) {
      fixed.push({ day, field: 'close', yahoo: b.close, feed: close })
      c.close = close
    }
    const open = liveAt(nyTime(day, 9, 35), 3_600_000)
    if (open && Math.abs(b.open / open - 1) > FEED_CHECK.open) {
      fixed.push({ day, field: 'open', yahoo: b.open, feed: open })
      c.open = open
    }
    return c
  })
  return { bars: out, fixed }
}

const WHEN = {
  'time-after-hours': 'after the close',
  'time-pre-market': 'before the open',
  'time-not-supplied': 'time not given',
}

/** Earnings that land inside the closure: after the last close, or before the next open. Ticker to driver text. */
export async function earningsInClosure(closeDay, openDay, tickers) {
  const want = new Set(tickers)
  const out = {}
  for (const [day, ok] of [
    [closeDay, ['time-after-hours', 'time-not-supplied']],
    [openDay, ['time-pre-market', 'time-not-supplied']],
  ]) {
    const j = await getJson(`https://api.nasdaq.com/api/calendar/earnings?date=${day}`)
    // A malformed answer is not "no earnings": throw, so the agent does not price an earnings weekend as calm.
    if (!j?.data || !('rows' in j.data)) throw new Error(`Malformed earnings calendar for ${day}`)
    for (const row of j.data.rows ?? []) {
      if (!want.has(row.symbol) || !ok.includes(row.time)) continue
      const wd = new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })
      out[row.symbol] = `Earnings ${wd} ${WHEN[row.time]}`
    }
  }
  return out
}
