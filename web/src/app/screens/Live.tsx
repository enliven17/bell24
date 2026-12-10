import { useEffect, useMemo, useState } from 'react'
import Link from '../../components/Link'
import RollingNumber from '../../components/RollingNumber'
import { pct, usd } from '../../market'
import type { PolicyView } from '../../chain/protocol'
import { payoutUsd } from '../../chain/tiers'
import { closureWindow, nyClock, nyDay } from '../format'
import { useApp, type StockView } from '../state'
import { AreaChart, Card, StatRow, cn, Empty, IconPulse, IconShield, Meter, PageHeader, Stat, Tag } from '../ui'
import { StockCell } from './parts'

type Sample = { t: number; price: number }
const POLL_MS = 60_000 // GeckoTerminal's free tier allows 30 calls a minute; one a minute is plenty
const KEEP = 600
const STORE = 'bell24:weekend'
const GECKO = 'https://api.geckoterminal.com/api/v2/simple/networks/base/token_price/'

/** Live prices of the real tokens on Base mainnet, which trade all weekend while the Chainlink feed stands still. */
async function fetchWeekendPrices(tokens: string[]): Promise<Record<string, number>> {
  const r = await fetch(GECKO + tokens.join(','), { headers: { accept: 'application/json' } })
  if (!r.ok) throw new Error(`GeckoTerminal ${r.status}`)
  const j = (await r.json()) as { data?: { attributes?: { token_prices?: Record<string, string | null> } } }
  const raw = j.data?.attributes?.token_prices ?? {}
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(raw)) {
    const n = Number(v)
    if (v && n > 0) out[k.toLowerCase()] = n
  }
  return out
}

function load(): Record<string, Sample[]> {
  try {
    return JSON.parse(sessionStorage.getItem(STORE) ?? '{}') as Record<string, Sample[]>
  } catch {
    return {}
  }
}

/** Samples per symbol, kept for the tab's session so the chart grows while the page stays open. */
function useWeekendFeed(stocks: StockView[]) {
  const [samples, setSamples] = useState<Record<string, Sample[]>>(load)
  const [error, setError] = useState(false)
  const key = stocks.map((s) => s.mainnetToken).join(',')

  useEffect(() => {
    if (!key) return
    let live = true
    const pull = async () => {
      try {
        const prices = await fetchWeekendPrices(key.split(','))
        if (!live) return
        setError(false)
        const t = Date.now()
        setSamples((prev) => {
          const next: Record<string, Sample[]> = { ...prev }
          for (const s of stocks) {
            const price = prices[s.mainnetToken.toLowerCase()]
            if (price) next[s.sym] = [...(prev[s.sym] ?? []), { t, price }].slice(-KEEP)
          }
          sessionStorage.setItem(STORE, JSON.stringify(next))
          return next
        })
      } catch {
        if (live) setError(true)
      }
    }
    pull()
    const id = window.setInterval(pull, POLL_MS)
    return () => {
      live = false
      window.clearInterval(id)
    }
    // stocks is rebuilt every refetch; the token list is what matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])

  return { samples, error }
}

const last = (v: Sample[] | undefined) => v?.[v.length - 1]?.price

export function Live() {
  const { stocks, current, p, address } = useApp()
  const { samples, error } = useWeekendFeed(stocks)
  const c = p?.closure
  const win = closureWindow(c)
  const entries = Object.values(current)

  // Friday's close is the reference: onchain once the closure locks, the feed's last price before that.
  const refOf = (s: StockView) => c?.markets[s.sym]?.ref || s.price
  const nowOf = (s: StockView) => last(samples[s.sym]) ?? s.price
  const total = entries.reduce((n, x) => {
    const s = stocks.find((y) => y.sym === x.sym)
    return s ? n + payoutUsd(x.covered, refOf(s), nowOf(s), x.tier) : n
  }, 0)
  const covered = entries.reduce((n, x) => n + x.covered, 0)
  const uncovered = stocks.filter((s) => s.held > 0 && !current[s.sym])
  const left = c ? Math.max(0, c.settlesAt - Date.now()) : 0
  const settled = c?.phase === 'Finalized' || c?.phase === 'Voided'

  return (
    <>
      <PageHeader
        title="Live weekend"
        sub="Tokens trade all weekend. The oracle stands still from Friday evening until overnight trading opens Sunday at 8pm ET."
        actions={<Tag tone={error ? 'orange' : 'ink'}>{error ? 'Live prices unavailable' : `Base mainnet trades, ${nyClock(Date.now())} ET`}</Tag>}
      />

      <StatRow cols={3}>
        <Stat
          variant="accent"
          size="lg"
          label="If it opened now"
          value={<RollingNumber value={total} format={(n) => usd(n)} />}
          sub={`across ${entries.length} covered ${entries.length === 1 ? 'position' : 'positions'}`}
        />
        <Stat variant="tile" size="lg" label="Covered" value={usd(covered, 0)} sub="Against Friday's close" />
        <Stat
          variant="tile"
          size="lg"
          label={settled ? 'Settled' : left ? 'Settles in' : 'Settling'}
          value={!win.scheduled ? 'Not scheduled' : left ? `${Math.floor(left / 3_600_000)}h ${String(Math.floor((left % 3_600_000) / 60_000)).padStart(2, '0')}m` : nyDay(c!.settlesAt)}
          sub="Chainlink price 30 minutes after the open"
        />
      </StatRow>

      {entries.length === 0 ? (
        <Card>
          <Empty
            icon={<IconPulse size={28} />}
            title={address ? 'No cover this closure' : 'Connect to see your cover'}
            body="Turn on cover before the bell and you can watch the payout move here all weekend."
            action={
              <Link className="ap-ui-btn ap-ui-btn-orange" href="/app/cover">
                Set up cover
              </Link>
            }
          />
        </Card>
      ) : (
        <div className="ap-live-grid">
          {entries.map((x) => {
            const s = stocks.find((y) => y.sym === x.sym)
            return s ? <PolicyCard key={x.id} s={s} policy={x} close={refOf(s)} path={samples[s.sym] ?? []} /> : null
          })}
        </div>
      )}

      {uncovered.length > 0 && (
        <Card title="Open to the gap" kicker="Not covered this closure">
          <ul className="ap-open-list">
            {uncovered.map((s) => {
              const ref = refOf(s)
              const move = (nowOf(s) / ref - 1) * 100
              const would = payoutUsd(Math.min(1000, s.held), ref, nowOf(s), 4)
              return (
                <li key={s.sym}>
                  <StockCell sym={s.sym} sub={`${usd(s.held, 0)} held, trading ${pct(move)}`} />
                  <p>
                    {would > 0
                      ? `Default cover would pay ${usd(would)} if it opened now.`
                      : 'Inside a 5% deductible for now. The next closure is a new quote.'}
                  </p>
                  <Link className="ap-ui-btn ap-ui-btn-line ap-ui-btn-sm" href="/app/cover">
                    <IconShield size={16} /> Cover next time
                  </Link>
                </li>
              )
            })}
          </ul>
        </Card>
      )}
    </>
  )
}

function PolicyCard({ s, policy: p, close, path }: { s: StockView; policy: PolicyView; close: number; path: Sample[] }) {
  const now = last(path) ?? s.price
  const move = (now / close - 1) * 100
  const est = payoutUsd(p.covered, close, now, p.tier)
  const drop = Math.max(-move, 0)
  const data = useMemo(() => {
    const pts = path.map((x) => ({ label: `${nyDay(x.t)} ${nyClock(x.t)}`, value: x.price }))
    return pts.length > 1 ? pts : [{ label: 'Friday close', value: close }, ...pts]
  }, [path, close])
  const lo = Math.min(...data.map((d) => d.value), close * (1 - p.limit) * 0.99)
  const hi = Math.max(...data.map((d) => d.value), close * 1.02)

  return (
    <Card as="article" className={cn('ap-policy', est > 0 && 'ap-is-paying')}>
      <header className="ap-policy-head">
        <StockCell sym={s.sym} sub={`${usd(p.covered, 0)} covered, ${p.deductible * 100}% to ${p.limit * 100}%`} />
        <Tag tone={est > 0 ? 'orange' : 'blue'}>{est > 0 ? 'Paying now' : 'Cover active'}</Tag>
      </header>
      <div className="ap-policy-stats">
        <Stat size="sm" label="Friday close" value={usd(close)} sub="Oracle at the bell" tone="muted" />
        <Stat size="sm" label="Weekend trading" value={<RollingNumber value={now} format={(n) => usd(n)} />} sub={pct(move)} tone={move < 0 ? 'down' : 'up'} />
        <Stat size="sm" label="If it opened now" value={<RollingNumber value={est} format={(n) => usd(n)} />} className="ap-policy-pay" />
      </div>
      <AreaChart
        data={data}
        height={190}
        tone={move < 0 ? 'orange' : 'blue'}
        baseline={close}
        domain={[lo, hi]}
        format={(n) => usd(n)}
        axisFormat={(n) => `$${n.toFixed(0)}`}
        refs={[
          { value: close, label: 'Friday close', tone: 'ink' },
          { value: close * (1 - p.deductible), label: `Pays below −${p.deductible * 100}%`, tone: 'orange' },
        ]}
        label={`${s.sym} weekend trading against Friday's close`}
        tooltip={(d) => (
          <>
            <span>{d.label} ET</span>
            <b className="mono">{usd(d.value)}</b>
            <span>{pct((d.value / close - 1) * 100)}</span>
          </>
        )}
      />
      <Meter
        label={`${s.sym} drop against the covered band`}
        value={drop}
        max={p.limit * 100 * 1.2}
        tone={est > 0 ? 'orange' : 'ink'}
        marks={[
          { at: p.deductible * 100, label: `Deductible ${p.deductible * 100}%` },
          { at: p.limit * 100, label: `Limit ${p.limit * 100}%` },
        ]}
      />
    </Card>
  )
}
