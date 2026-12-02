// New York market hours, NYSE holidays and the next weekend closure.

// NYSE full-day closures. shortcut: hand-kept list for 2026-2027, update it each December.
export const HOLIDAYS = new Set([
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
])
/** Days the market closes at 1:00pm ET instead of 4:00pm. */
export const EARLY_CLOSE = new Set(['2026-11-27', '2026-12-24', '2027-11-26'])
export const COVERED_YEARS = [2026, 2027]

const DAY = 86_400_000

/** Minutes NY is offset from UTC at instant `ms` (-300 in winter, -240 in summer). */
export function nyOffset(ms) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]),
  )
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute)
  return Math.round((asUtc - Math.floor(ms / 60_000) * 60_000) / 60_000)
}

/** UTC milliseconds for a New York wall-clock time. */
export function nyTime(ymd, hour, minute) {
  const [y, m, d] = ymd.split('-').map(Number)
  const guess = Date.UTC(y, m - 1, d, hour, minute)
  let t = guess - nyOffset(guess) * 60_000
  t = guess - nyOffset(t) * 60_000 // settle across a DST switch
  return t
}

/** New York calendar date (YYYY-MM-DD) of instant `ms`. */
export function nyDate(ms) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms))
}

const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10)
const weekday = (ymd) => new Date(`${ymd}T12:00:00Z`).getUTCDay()

export const isTradingDay = (ymd) => weekday(ymd) >= 1 && weekday(ymd) <= 5 && !HOLIDAYS.has(ymd)

function nextTradingDay(ymd) {
  let d = addDays(ymd, 1)
  while (!isTradingDay(d)) d = addDays(d, 1)
  return d
}

/**
 * The next closure that spans a weekend and starts at least `leadMs` from now:
 * the close of the last trading day of the week to 9:30am ET on the next trading day.
 */
export function nextClosure(nowMs, leadMs = 10 * 60_000) {
  let d = nyDate(nowMs)
  for (let i = 0; i < 21; i++, d = addDays(d, 1)) {
    if (!isTradingDay(d)) continue
    const next = nextTradingDay(d)
    const gapDays = (Date.parse(next) - Date.parse(d)) / DAY
    if (gapDays < 3) continue
    const closesAt = EARLY_CLOSE.has(d) ? nyTime(d, 13, 0) : nyTime(d, 16, 0)
    if (closesAt < nowMs + leadMs) continue
    return { closeDay: d, openDay: next, closesAt, opensAt: nyTime(next, 9, 30) }
  }
  throw new Error('No weekend closure in the next three weeks')
}

/** Whether the NYSE regular session is open at `ms`. */
export function marketOpen(ms) {
  const d = nyDate(ms)
  if (!isTradingDay(d)) return false
  const close = EARLY_CLOSE.has(d) ? nyTime(d, 13, 0) : nyTime(d, 16, 0)
  return ms >= nyTime(d, 9, 30) && ms < close
}

export const fmtNy = (ms) =>
  new Date(ms).toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' ET'
