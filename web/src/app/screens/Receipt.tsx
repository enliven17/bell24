import { useState } from 'react'
import Link from '../../components/Link'
import Halftone from '../../components/Halftone'
import { BaseMark, Mark } from '../../components/Logo'
import { pct, usd } from '../../market'
import { nyClock, nyDay } from '../format'
import { useApp } from '../state'
import { Card, cn, CopyButton, Empty, IconShare, PageHeader, spotlight, Stat, StatRow, StockBadge, useToast } from '../ui'

type ReceiptCard = { id: number; sym: string; ticker: string; gap: number; covered: number; deductible: number; paid: number; date: string; time: string }

const shareText = (r: ReceiptCard) => `${r.ticker} gapped ${pct(r.gap)} at the open. bell24 paid me ${usd(r.paid)} before my coffee.`

export function Receipt() {
  const { p, stocks, address } = useApp()
  const toast = useToast()
  const blocked = () => toast({ title: 'Could not copy', body: 'Your browser blocked clipboard access.', tone: 'orange' })
  const closures = new Map((p?.history ?? []).map((c) => [c.id, c]))
  const receipts: ReceiptCard[] = (p?.user?.policies ?? [])
    .filter((x) => x.status === 'Paid' && x.payout > 0)
    .map((x) => {
      const c = closures.get(x.closureId)
      const m = c?.markets[x.sym]
      return {
        id: x.id,
        sym: x.sym,
        ticker: stocks.find((s) => s.sym === x.sym)?.ticker ?? x.sym,
        gap: m?.ref && m.open ? (m.open / m.ref - 1) * 100 : 0,
        covered: x.covered,
        deductible: x.deductible,
        paid: x.payout,
        date: c ? nyDay(c.opensAt) : '',
        time: c ? nyClock(c.settlesAt) : '',
      }
    })
  const [selId, setSel] = useState<number | null>(() => Number(location.hash.slice(1)) || null)
  const sel = receipts.find((r) => r.id === selId) ?? receipts[0]
  const total = receipts.reduce((n, r) => n + r.paid, 0)

  if (!sel)
    return (
      <>
        <PageHeader title="Monday receipts" sub="One card for every closure that paid you. Made to be shared." />
        <Card>
          <Empty
            icon={<IconShare size={28} />}
            title={address ? 'No payouts yet' : 'Connect to see your receipts'}
            body="When a covered stock gaps down past your deductible, the payout lands Monday morning and its receipt shows up here."
            action={
              <Link className="ap-ui-btn ap-ui-btn-orange" href="/app/cover">
                Set up cover
              </Link>
            }
          />
        </Card>
      </>
    )

  return (
    <>
      <PageHeader title="Monday receipts" sub="One card for every closure that paid you. Made to be shared." />
      <div className="ap-grid">
        <div className="ap-span-7 ap-stack-col">
          <article className="ap-receipt" aria-label={`Receipt: ${shareText(sel)}`}>
            <Halftone className="ap-receipt-bg" cell={12} />
            <div className="ap-receipt-card" key={sel.id}>
              <span className="ap-receipt-top">
                <Mark size={28} /> Monday receipt
                <span className="ap-receipt-date">{sel.date}</span>
              </span>
              <b className="ap-receipt-big">
                {sel.ticker} <span>{pct(sel.gap)}</span>
              </b>
              <b className="ap-receipt-paid mono">+{usd(sel.paid)}</b>
              <dl className="ap-receipt-rows">
                <div>
                  <dt>Covered</dt>
                  <dd className="mono">{usd(sel.covered, 0)}</dd>
                </div>
                <div>
                  <dt>Deductible</dt>
                  <dd className="mono">{sel.deductible * 100}%</dd>
                </div>
                <div>
                  <dt>Paid</dt>
                  <dd>Automatically, {sel.time} ET</dd>
                </div>
              </dl>
              <small className="ap-receipt-foot">
                <span>bell24.xyz</span>
                <span className="ap-receipt-base">
                  <BaseMark size={14} /> Built on Base
                </span>
              </small>
            </div>
          </article>
          <div className="ap-receipt-actions">
            <a
              className="ap-ui-btn ap-ui-btn-orange"
              target="_blank"
              rel="noreferrer"
              href={`https://x.com/intent/post?text=${encodeURIComponent(`${shareText(sel)} @buildonbase`)}`}
            >
              <IconShare size={18} /> Share on X
            </a>
            <CopyButton text={shareText(sel)} onCopied={(ok) => !ok && blocked()}>
              Copy text
            </CopyButton>
            <CopyButton text={() => `${location.origin}/app/receipt#${sel.id}`} onCopied={(ok) => !ok && blocked()}>
              Copy link
            </CopyButton>
          </div>
        </div>

        <div className="ap-span-5 ap-stack-col">
          <StatRow cols={2}>
            <Stat variant="accent" label="Paid to you" value={usd(total)} sub={`${receipts.length} ${receipts.length === 1 ? 'closure' : 'closures'}`} tone="up" />
            <Stat variant="tile" label="Largest" value={usd(Math.max(...receipts.map((r) => r.paid)))} sub="Single closure" />
          </StatRow>
          <Card title="Past receipts" kicker="Newest first">
            <div className="ap-receipts" role="radiogroup" aria-label="Choose a receipt">
              {receipts.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  role="radio"
                  aria-checked={sel.id === r.id}
                  className={cn('ap-rcpt ap-spot', sel.id === r.id && 'ap-is-on')}
                  onPointerMove={spotlight}
                  onClick={() => setSel(r.id)}
                >
                  <StockBadge sym={r.sym} size={38} />
                  <span className="ap-rcpt-text">
                    <b>
                      {r.ticker} {pct(r.gap)}
                    </b>
                    <small>{r.date}</small>
                  </span>
                  <b className="mono ap-rcpt-paid">+{usd(r.paid)}</b>
                </button>
              ))}
            </div>
            <p className="ap-fine ap-push">Each receipt matches a settlement on Base, paid 30 minutes after the open from the Chainlink price.</p>
          </Card>
        </div>
      </div>
    </>
  )
}
