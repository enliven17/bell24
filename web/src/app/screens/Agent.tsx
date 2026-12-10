import { pct, usd } from '../../market'
import { nyDay, worstGap } from '../format'
import { useApp, type StockView } from '../state'
import { BarChart, Card, compactUsd, Empty, IconSpark, PageHeader, Stat, Table, Tag, type Column } from '../ui'
import { RiskBars, StockCell } from './parts'

/** The agent prices for underwriters to keep 37.5% of premiums, so 62.5% of premiums is what it budgets to pay out. */
const PAYOUT_SHARE = 0.625

export function Agent() {
  const { stocks, note, quote, p } = useApp()
  const done = (p?.history ?? []).filter((c) => c.phase === 'Finalized').slice(0, 10)
  const premiums = done.reduce((n, c) => n + c.premiums, 0)
  const paid = done.reduce((n, c) => n + c.owed, 0)
  const expected = premiums * PAYOUT_SHARE
  const big = done.filter((c) => c.owed > 0)
  const flagged = (c: (typeof done)[number]) => {
    const w = worstGap(c)
    const lvl = c.note?.markets[w.sym]?.level
    return lvl === 'High' || lvl === 'Elevated'
  }
  const caught = big.filter(flagged).length
  const chrono = [...done].reverse()
  const tickerOf = (sym: string) => stocks.find((s) => s.sym === sym)?.ticker ?? sym

  const columns: Column<StockView>[] = [
    { key: 'stock', header: 'Stock', cell: (r) => <StockCell sym={r.sym} /> },
    {
      key: 'score',
      header: 'Score',
      cell: (r) => (
        <span className="ap-score-cell">
          <span className="ap-score-track">
            <span style={{ width: `${r.risk.score}%` }} className={r.risk.score > 70 ? 'ap-is-hot' : undefined} />
          </span>
          <b className="mono">{r.risk.score}</b>
        </span>
      ),
    },
    {
      key: 'level',
      header: 'Level',
      hide: 'sm',
      cell: (r) => {
        const l = r.risk.level
        return <Tag tone={l === 'High' ? 'orange' : l === 'Elevated' ? 'soft-orange' : 'neutral'}>{l}</Tag>
      },
    },
    {
      key: 'drivers',
      header: 'Why',
      hide: 'md',
      cell: (r) => (
        <span className="ap-drivers">
          {r.risk.drivers.map((d) => (
            <span key={d}>{d}</span>
          ))}
        </span>
      ),
    },
    { key: 'mult', header: 'Premium', align: 'right', cell: (r) => <b className="mono">{r.risk.mult.toFixed(1)}×</b> },
    {
      key: 'per',
      header: 'Per $1,000',
      align: 'right',
      hide: 'sm',
      cell: (r) => (r.rates[4] ? <span className="mono">{usd(quote(r.sym, 1000, 0.05, 0.15))}</span> : <span className="ap-muted">Not priced</span>),
    },
  ]

  return (
    <>
      <PageHeader
        title="Pricing agent"
        sub="Scores every closure, sets the premium onchain, renews autopilot and publishes its record."
        actions={<Tag tone="ink">Quotes only. Contracts enforce pool limits.</Tag>}
      />

      <div className="ap-grid">
        <Card className="ap-span-7 ap-note" tone="blue" as="article" kicker={note ? `Risk note, closure ${note.closure}` : 'Risk note'}>
          <div className="ap-note-top">
            <span className="ap-note-icon">
              <IconSpark size={22} />
            </span>
            <Tag tone="paper">Risk {note?.level ?? 'pending'}</Tag>
          </div>
          <h2 className="ap-note-headline">{note?.headline ?? 'The agent has not priced this closure yet.'}</h2>
          <p className="ap-note-body">{note?.body ?? 'It reads two years of weekend gaps and the earnings calendar, then writes its prices and this note onchain.'}</p>
          {note && (
            <div className="ap-note-inputs">
              <span>Inputs</span>
              {note.inputs.map((i) => (
                <span key={i} className="ap-note-input">
                  {i}
                </span>
              ))}
            </div>
          )}
          <small>
            {note
              ? `Published ${nyDay(Date.parse(note.at))}. Written by ${note.writer}. Refreshed Friday at noon ET, four hours before sales close.`
              : 'The note publishes when the closure is scheduled and refreshes Friday at noon ET.'}
          </small>
        </Card>

        <Card className="ap-span-5 ap-acc" kicker={`Last ${done.length} closures`} title="Pricing record">
          <div className="ap-acc-grid">
            <Stat label="Loss ratio" value={premiums ? pct((paid / premiums) * 100, 0).replace('+', '') : 'n/a'} sub="Payouts over premiums" />
            <Stat label="Big gaps flagged" value={`${caught} of ${big.length}`} sub="Scored Elevated or High before the close" tone="up" />
            <Stat label="Expected vs paid" value={usd(expected, 0)} sub={`against ${usd(paid, 0)} actually paid`} />
            <Stat label="Floor" value="0.10" sub="Minimum premium in USDC" tone="muted" />
          </div>
          <div className="ap-acc-mults">
            <span className="ap-card-kicker">Premium multiplier this closure</span>
            <RiskBars syms={stocks.map((s) => s.sym)} />
          </div>
        </Card>

        <Card className="ap-span-12" title="This closure, stock by stock" kicker="Scores out of 100">
          <Table columns={columns} rows={stocks} rowKey={(r) => r.sym} caption="Agent risk score per stock" />
        </Card>

        <Card className="ap-span-7" title="Expected vs paid" kicker="Pricing accuracy per closure">
          {chrono.length ? (
            <>
              <BarChart
                fill
                height={240}
                series={[
                  { name: 'Expected', tone: 'muted' },
                  { name: 'Paid', tone: 'orange' },
                ]}
                data={chrono.map((c) => ({ label: nyDay(c.closesAt), values: [c.premiums * PAYOUT_SHARE, c.owed] }))}
                format={(n) => usd(n, 2)}
                axisFormat={compactUsd}
                label="Expected payouts against actual payouts per closure"
              />
              <div className="ap-closure-legend">
                <span>
                  <i className="ap-key ap-key-muted" /> Expected by the agent
                </span>
                <span>
                  <i className="ap-key ap-key-orange" /> Paid by the pool
                </span>
              </div>
            </>
          ) : (
            <Empty icon={<IconSpark size={28} />} title="No record yet" body="The first scorecard lands when the first closure settles." />
          )}
        </Card>

        <Card className="ap-span-5" title="Monday scorecards" kicker="What happened, what was paid">
          {done.length ? (
            <ol className="ap-scorecards">
              {done.slice(0, 4).map((c) => {
                const w = worstGap(c)
                const mult = c.note?.markets[w.sym]?.mult
                const priced = mult ? ` Priced at ${mult.toFixed(1)}×.` : ''
                return (
                  <li key={c.id}>
                    <div className="ap-sc-top">
                      <b>{nyDay(c.opensAt)}</b>
                      <Tag tone={c.owed ? 'orange' : 'soft-blue'}>{c.owed ? 'Paid out' : 'Calm'}</Tag>
                    </div>
                    <p>
                      {!w.sym
                        ? 'No opening prices recorded.'
                        : c.owed
                          ? `${tickerOf(w.sym)} opened ${pct(w.gap)}. The pool paid ${usd(c.owed, 2)}.${priced} ${flagged(c) ? 'Flagged before the close.' : 'Not flagged.'}`
                          : `Largest move ${tickerOf(w.sym)} ${pct(w.gap)}. No payouts.${priced}`}
                    </p>
                    <span className="ap-sc-nums mono">
                      {usd(c.premiums, 2)} in, {usd(c.owed, 2)} out
                    </span>
                  </li>
                )
              })}
            </ol>
          ) : (
            <p className="ap-muted">Scorecards appear here each Monday after settlement.</p>
          )}
        </Card>
      </div>
    </>
  )
}
