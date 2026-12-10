// Public data the pricing agent reads. No keys needed.
// TESTNET ONLY: Yahoo Finance and Nasdaq are unofficial endpoints whose terms do not allow commercial use. Before
// mainnet, a licensed market-data provider becomes the primary source for prices and the earnings calendar; these
// stay as fallbacks only if its license and their terms allow.
const UA = { 'User-Agent': 'Mozilla/5.0 (bell24 pricing agent)', Accept: 'application/json' }

import { EARLY_CLOSE, nyDate, nyTime } from './time.mjs'

export async function getJson(url) {
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(20_000) })
  if (!res.ok) throw new Error(`${res.status} from ${new URL(url).host}`)
  return res.json()
}

const DAY = 86_400_000

/**
 * The last `years` of daily bars for a US listing, as { bars, source, errors }. Yahoo Finance first; if it fails or
 * its answer does not pass checkBars, Nasdaq's historical quotes (same prices: over ten years of all four stocks and
 * QQQ, every close matched and the weekend volatility came out identical). Throws only if neither source gives a
 * checked history: the agent does not quote a market it cannot check. `errors` says why a source was skipped.
 */
export async function dailyBars(ticker, nowMs = Date.now(), years = 2) {
  const errors = []
  for (const [source, get] of [
    ['Yahoo Finance', () => yahooBars(ticker, `range=${years}y`)],
    ['Nasdaq', () => nasdaqBars(ticker, nowMs - years * 365.25 * DAY, nowMs)],
  ]) {
    try {
      const bars = await get()
      checkBars(ticker, bars, nowMs)
      return { bars, source, errors }
    } catch (e) {
      errors.push(`${source}: ${e.message}`)
    }
  }
  throw new Error(errors.join('; '))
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

/**
 * Daily bars from Nasdaq's historical quotes, oldest first, stamped at the 9:30 ET open like Yahoo's. The endpoint
 * needs the asset class: stocks first, then ETFs (QQQ).
 */
export async function nasdaqBars(ticker, fromMs, toMs) {
  const ymd = (ms) => nyDate(ms)
  const num = (s) => Number(String(s).replace(/[$,]/g, ''))
  for (const cls of ['stocks', 'etf']) {
    const j = await getJson(
      `https://api.nasdaq.com/api/quote/${encodeURIComponent(ticker)}/historical?assetclass=${cls}&fromdate=${ymd(fromMs)}&todate=${ymd(toMs)}&limit=9999`,
    )
    const rows = j?.data?.tradesTable?.rows
    if (!Array.isArray(rows) || !rows.length) continue
    return rows
      .map((r) => {
        const [m, d, y] = String(r.date).split('/')
        return { t: nyTime(`${y}-${m}-${d}`, 9, 30), open: num(r.open), close: num(r.close) }
      })
      .filter((b) => b.open > 0 && b.close > 0 && Number.isFinite(b.t))
      .sort((a, b) => a.t - b.t)
  }
  throw new Error(`No bars for ${ticker}`)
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

/**
 * Earnings that land inside the closure, as { earnings: ticker -> driver text, source, errors }. Nasdaq's calendar
 * first; if it fails, Yahoo Finance's next earnings date per stock. Throws only if both fail: a calendar that cannot
 * be read is not "no earnings".
 */
export async function earningsInClosure(closeDay, openDay, tickers) {
  const errors = []
  for (const [source, get] of [
    ['Nasdaq', () => nasdaqEarnings(closeDay, openDay, tickers)],
    ['Yahoo Finance', () => yahooEarnings(closeDay, openDay, tickers)],
  ]) {
    try {
      return { earnings: await get(), source, errors }
    } catch (e) {
      errors.push(`${source}: ${e.message}`)
    }
  }
  throw new Error(errors.join('; '))
}

/**
 * Yahoo's quote API wants a session: a cookie from fc.yahoo.com and the crumb issued for it. Both come without
 * signing in.
 */
async function yahooSession() {
  const headers = { 'User-Agent': UA['User-Agent'], Accept: '*/*' } // the crumb is plain text: Accept JSON gets a 406
  const res = await fetch('https://fc.yahoo.com', { headers, redirect: 'manual', signal: AbortSignal.timeout(20_000) })
  const cookie = res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
  if (!cookie) throw new Error('no session cookie')
  const r = await fetch('https://query2.finance.yahoo.com/v1/test/getcrumb', { headers: { ...headers, Cookie: cookie }, signal: AbortSignal.timeout(20_000) })
  const crumb = (await r.text()).trim()
  if (!r.ok || !crumb || crumb.length > 64 || /[<{\s]/.test(crumb)) throw new Error(`no crumb (${r.status})`)
  return { cookie, crumb }
}

/**
 * The backup calendar: Yahoo's next earnings date for each stock. It has the day but not whether the report comes
 * before the open or after the close, so any earnings day from the closing day to the opening day counts as inside
 * the closure. That can only overprice an earnings week, never miss one. An estimated date counts too.
 */
async function yahooEarnings(closeDay, openDay, tickers) {
  const { cookie, crumb } = await yahooSession()
  const out = {}
  for (const t of tickers) {
    const url = `https://query2.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(t)}?modules=calendarEvents&crumb=${encodeURIComponent(crumb)}`
    const res = await fetch(url, { headers: { ...UA, Cookie: cookie }, signal: AbortSignal.timeout(20_000) })
    if (!res.ok) throw new Error(`${res.status} from query2.finance.yahoo.com`)
    const j = await res.json()
    const e = j?.quoteSummary?.result?.[0]?.calendarEvents?.earnings
    if (!e || !Array.isArray(e.earningsDate)) throw new Error(`Malformed calendar for ${t}`)
    const days = e.earningsDate.map((d) => nyDate(d.raw * 1000))
    const hit = days.find((d) => d >= closeDay && d <= openDay)
    if (hit) {
      const wd = new Date(`${hit}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })
      out[t] = `Earnings ${wd}, ${WHEN['time-not-supplied']}${e.isEarningsDateEstimate ? ' (estimated date)' : ''}`
    }
  }
  return out
}

/** Nasdaq's earnings calendar: reports after the last close or before the next open. Ticker to driver text. */
async function nasdaqEarnings(closeDay, openDay, tickers) {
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
