import type { ClosureView } from '../chain/protocol'

const NY = 'America/New_York'
export const nyDay = (ms: number) => new Date(ms).toLocaleDateString('en-US', { timeZone: NY, weekday: 'short', month: 'short', day: 'numeric' })
export const nyClock = (ms: number) =>
  new Date(ms).toLocaleTimeString('en-US', { timeZone: NY, hour: 'numeric', minute: '2-digit' }).replace(' AM', 'am').replace(' PM', 'pm')

/** The closure as people read it: "Fri, Dec 4, 4:00pm to Mon, Dec 7, 9:30am ET". */
export function closureWindow(c: ClosureView | undefined, now = Date.now()) {
  if (!c || c.phase === 'None') return { from: 'Not scheduled', to: '', fromTime: '', toTime: '', settles: '', active: false, scheduled: false }
  return {
    from: nyDay(c.closesAt),
    to: nyDay(c.opensAt),
    fromTime: nyClock(c.closesAt),
    toTime: nyClock(c.opensAt),
    settles: `${nyDay(c.settlesAt)}, ${nyClock(c.settlesAt)} ET`,
    active: c.phase === 'Locked' || (c.phase === 'Open' && now >= c.closesAt),
    scheduled: true,
  }
}

/** Worst opening move of a closure, from the onchain close and open prices. Empty until the open is taken. */
export function worstGap(c: ClosureView) {
  let worst = { sym: '', gap: 0 }
  for (const [sym, m] of Object.entries(c.markets)) {
    if (!m.ref || !m.open) continue
    const gap = (m.open / m.ref - 1) * 100
    if (!worst.sym || gap < worst.gap) worst = { sym, gap }
  }
  return worst
}
