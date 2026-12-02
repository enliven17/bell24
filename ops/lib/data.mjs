// Public data the pricing agent reads. No keys needed.
const UA = { 'User-Agent': 'Mozilla/5.0 (bell24 pricing agent)', Accept: 'application/json' }

async function getJson(url) {
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(20_000) })
  if (!res.ok) throw new Error(`${res.status} from ${new URL(url).host}`)
  return res.json()
}

/** Two years of daily bars for a US listing, from Yahoo Finance's chart endpoint. */
export async function dailyBars(ticker) {
  const j = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?range=2y&interval=1d`)
  const r = j?.chart?.result?.[0]
  const q = r?.indicators?.quote?.[0]
  if (!r?.timestamp || !q) throw new Error(`No bars for ${ticker}`)
  return r.timestamp
    .map((t, i) => ({ t: t * 1000, open: q.open[i], close: q.close[i] }))
    .filter((b) => b.open > 0 && b.close > 0)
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
    for (const row of j?.data?.rows ?? []) {
      if (!want.has(row.symbol) || !ok.includes(row.time)) continue
      const wd = new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })
      out[row.symbol] = `Earnings ${wd} ${WHEN[row.time]}`
    }
  }
  return out
}
