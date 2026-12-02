import type { ReactNode } from 'react'
import { usd } from '../../market'
import { useApp, type Activity, type ActivityKind } from '../state'
import { closureWindow } from '../format'
import { IconCheck, IconClose, IconExit, IconLock, IconRefresh, IconShield, IconVault, StockBadge, Tag, cn } from '../ui'

const ACT_ICON: Record<ActivityKind, ReactNode> = {
  cover: <IconShield size={18} />,
  payout: <IconCheck size={18} />,
  renewal: <IconRefresh size={18} />,
  deposit: <IconVault size={18} />,
  withdraw: <IconExit size={18} />,
  cancel: <IconClose size={18} />,
}

export function ActivityList({ items }: { items: Activity[] }) {
  return (
    <ol className="ap-activity">
      {items.map((a) => (
        <li key={a.id} className={cn('ap-activity-item', `ap-act-${a.kind}`)}>
          <span className="ap-activity-icon">{ACT_ICON[a.kind]}</span>
          <div className="ap-activity-text">
            <b>{a.title}</b>
            <span>{a.detail}</span>
          </div>
          <div className="ap-activity-end">
            {a.amount !== undefined && (
              <b className={cn('mono', a.amount > 0 && a.kind === 'payout' && 'ap-is-up')}>
                {a.amount > 0 ? '+' : '−'}
                {a.unit === 'usdc' ? `${Math.abs(a.amount).toLocaleString('en-US')} USDC` : usd(Math.abs(a.amount))}
              </b>
            )}
            <time>{a.when}</time>
          </div>
        </li>
      ))}
    </ol>
  )
}

/** One row per stock: agent score as a bar, level as a squared tag. */
export function RiskBars({ syms, tone = 'paper' }: { syms: string[]; tone?: 'paper' | 'orange' }) {
  const { stock } = useApp()
  return (
    <ul className={cn('ap-riskbars', `ap-riskbars-${tone}`)}>
      {syms.map((sym) => {
        const r = stock(sym)?.risk ?? { score: 0, mult: 1 }
        return (
          <li key={sym}>
            <span className="ap-riskbars-sym">{sym}</span>
            <span className="ap-riskbars-track" role="meter" aria-label={`${sym} risk score`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={r.score}>
              <span style={{ width: `${r.score}%` }} />
            </span>
            <b className="mono">{r.score}</b>
            <span className="ap-riskbars-mult mono">{r.mult.toFixed(1)}×</span>
          </li>
        )
      })}
    </ul>
  )
}

export function StockCell({ sym, sub }: { sym: string; sub?: ReactNode }) {
  const { stock } = useApp()
  return (
    <span className="ap-stock-cell">
      <StockBadge sym={sym} size={38} />
      <span>
        <b>{sym}</b>
        <small>{sub ?? stock(sym)?.name}</small>
      </span>
    </span>
  )
}

/** Shown on cover actions when this closure no longer sells: the rule, and when sales come back. */
export function SalesClosed({ compact = false }: { compact?: boolean }) {
  const { p } = useApp()
  const c = p?.closure
  const win = closureWindow(c)
  const paused = !!p?.pool.salesPaused
  const before = !!c && c.phase === 'Open' && Date.now() < c.closesAt
  const [title, body] = paused
    ? ['Sales are paused.', 'The pool owner paused new cover. Existing cover still pays.']
    : before
      ? ['Sales open shortly.', 'The agent is pricing this closure. Quotes appear in a few minutes.']
      : c && (c.phase === 'Open' || c.phase === 'Locked')
        ? [
            'Sales are closed for this weekend.',
            `Cover stopped selling at the ${win.fromTime} close, so no one can buy after weekend news has hit. The next closure opens for sale after the ${win.toTime} open settles.`,
          ]
        : ['Sales are closed for now.', 'The next closure is being scheduled. Quotes appear as soon as the agent prices it.']
  return (
    <div className={cn('ap-notice', compact && 'ap-notice-compact')}>
      <span className="ap-notice-icon">
        <IconLock size={18} />
      </span>
      <div>
        <b>{title}</b>
        {!compact && <p>{body}</p>}
      </div>
    </div>
  )
}

export function CoverTag({ plan }: { plan?: 'autopilot' | 'once' }) {
  if (!plan) return <Tag tone="soft-orange">Unprotected</Tag>
  return <Tag tone={plan === 'autopilot' ? 'blue' : 'soft-blue'}>{plan === 'autopilot' ? 'Autopilot' : 'Covered once'}</Tag>
}
