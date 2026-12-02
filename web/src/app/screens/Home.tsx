import Link from '../../components/Link'
import RollingNumber from '../../components/RollingNumber'
import { pct, usd } from '../../market'
import { navigate } from '../../router'
import { D, chain } from '../../chain/config'
import type { AutopilotView, PolicyView } from '../../chain/protocol'
import { tx } from '../../chain/tx'
import { useApp, type StockView } from '../state'
import { Card, GapBars, IconArrow, IconPlus, IconWallet, PageHeader, Skeleton, Table, type Column } from '../ui'
import { ActivityList, CoverTag, RiskBars, StockCell } from './parts'

const fmt0 = (n: number) => usd(n, 0)
const fmt2 = (n: number) => usd(n)

export function Home({ onProtect }: { onProtect: (sym: string) => void }) {
  const { address, connecting, connect, stocks, current, autopilot, note, activity, act, busy, p } = useApp()
  const held = stocks.filter((s) => s.held > 0)
  const total = held.reduce((n, s) => n + s.held, 0)
  const covered = held.reduce((n, s) => n + Math.min(current[s.sym]?.covered ?? 0, s.held), 0)
  const exposed = Math.max(0, total - covered)
  const open = held.filter((s) => !current[s.sym])
  const policies = Object.values(current)
  const premiums = policies.reduce((n, x) => n + x.premium, 0)
  const maxPay = policies.reduce((n, x) => n + x.covered * (x.limit - x.deductible), 0)

  const protect = (sym: string) => {
    onProtect(sym)
    navigate('/app/cover')
  }

  return (
    <>
      <PageHeader
        title="Portfolio"
        sub={
          !address
            ? 'Connect a wallet to see your stock tokens.'
            : !held.length
              ? 'No stock tokens in this wallet yet.'
              : open.length
                ? `${open.length} ${open.length === 1 ? 'position is' : 'positions are'} open to the Monday gap.`
                : 'Every position is covered for the next closure.'
        }
        actions={
          <Link className="ap-ui-btn ap-ui-btn-orange" href="/app/cover">
            <IconPlus size={18} /> New cover
          </Link>
        }
      />

      {!address && (
        <div className="ap-banner">
          <IconWallet size={20} />
          <p>
            <b>No wallet connected.</b> Connect to read your stock tokens on {chain.name}.
          </p>
          <button type="button" className="ap-ui-btn ap-ui-btn-ink ap-ui-btn-sm" onClick={() => connect()} disabled={connecting}>
            {connecting ? 'Connecting' : 'Connect wallet'}
          </button>
        </div>
      )}
      {address && D.testnet && p?.user && !held.length && (
        <div className="ap-banner">
          <IconWallet size={20} />
          <p>
            <b>This is a testnet.</b> Mint test USDC and test stock tokens to try cover end to end.
          </p>
          <button
            type="button"
            className="ap-ui-btn ap-ui-btn-ink ap-ui-btn-sm"
            disabled={!!busy}
            onClick={() =>
              act({ pending: 'Minting', done: 'Test tokens added', body: '10,000 test USDC and about $5,000 of each stock token.' }, () =>
                tx.faucet(stocks.map((x) => x.token)),
              )
            }
          >
            {busy === 'Minting' ? 'Minting' : 'Get test tokens'}
          </button>
        </div>
      )}

      <div className="ap-grid">
        <HoldingsCard total={total} rows={held} />
        <Card className="ap-span-4 ap-coverage" kicker="Next closure" title="Covered vs exposed">
          <div className="ap-coverage-big">
            <b className="mono">
              <RollingNumber value={total ? (covered / total) * 100 : 0} format={(n) => `${Math.round(n)}%`} />
            </b>
            <span>of your holdings covered</span>
          </div>
          <div className="ap-stack" role="img" aria-label={`${usd(covered, 0)} covered, ${usd(exposed, 0)} exposed`}>
            <span className="ap-stack-covered" style={{ flexGrow: covered }} />
            <span className="ap-stack-exposed" style={{ flexGrow: exposed }} />
          </div>
          <dl className="ap-kv">
            <div>
              <dt>
                <i className="ap-key ap-key-blue" /> Covered
              </dt>
              <dd className="mono">{fmt0(covered)}</dd>
            </div>
            <div>
              <dt>
                <i className="ap-key ap-key-orange" /> Exposed
              </dt>
              <dd className="mono">{fmt0(exposed)}</dd>
            </div>
            <div>
              <dt>Premiums this closure</dt>
              <dd className="mono">{fmt2(premiums)}</dd>
            </div>
            <div>
              <dt>Most you can be paid</dt>
              <dd className="mono">{fmt0(maxPay)}</dd>
            </div>
          </dl>
          {open[0] && (
            <button type="button" className="ap-ui-btn ap-ui-btn-ink ap-ui-btn-block" onClick={() => protect(open[0].sym)}>
              Protect {open[0].sym} <IconArrow size={18} />
            </button>
          )}
        </Card>

        <Card
          className="ap-span-12"
          title="Positions"
          kicker={address ? `${held.length} stock tokens detected` : 'Stocks the pool covers'}
          action={
            <Link className="ap-ui-btn ap-ui-btn-line ap-ui-btn-sm" href="/app/live">
              Live view <IconArrow size={16} />
            </Link>
          }
        >
          {connecting || (address && !p?.user) ? (
            <TableSkeleton />
          ) : (
            <Positions rows={address ? held : stocks} onProtect={protect} current={current} autopilot={autopilot} />
          )}
        </Card>

        <Card className="ap-span-7 ap-risk-card" tone="orange" kicker="This weekend's risk" as="article">
          <div className="ap-risk-top">
            <b className="ap-risk-level">{note?.level ?? 'Pending'}</b>
            <div>
              <p className="ap-risk-headline">{note?.headline ?? 'The agent has not priced this closure yet.'}</p>
              <p className="ap-risk-body">{note?.body ?? 'Its note and prices land onchain before sales open.'}</p>
            </div>
          </div>
          <RiskBars syms={stocks.map((x) => x.sym)} tone="orange" />
          <div className="ap-risk-foot">
            <span>Score out of 100 and premium multiplier, set by the pricing agent.</span>
            <Link className="ap-ui-btn ap-ui-btn-paper ap-ui-btn-sm" href="/app/agent">
              Read the note <IconArrow size={16} />
            </Link>
          </div>
        </Card>

        <Card className="ap-span-5" title="Recent activity" kicker="Policies, payouts, refunds">
          {activity.length ? <ActivityList items={activity.slice(0, 6)} /> : <p className="ap-muted">Nothing yet. Cover you buy shows up here.</p>}
        </Card>
      </div>
    </>
  )
}

/** Value per stock token, read from the wallet and priced by the Chainlink feed. */
function HoldingsCard({ total, rows }: { total: number; rows: StockView[] }) {
  return (
    <Card className="ap-span-8 ap-portfolio" kicker="Stock tokens on Base">
      <div className="ap-portfolio-head">
        <div>
          <b className="ap-portfolio-value mono">
            <RollingNumber value={total} format={fmt2} />
          </b>
          <span className="ap-delta">Priced from Chainlink NAV feeds</span>
        </div>
      </div>
      {rows.length ? (
        <ul className="ap-riskbars ap-riskbars-paper">
          {rows.map((s) => {
            const share = (s.held / total) * 100
            return (
              <li key={s.sym}>
                <span className="ap-riskbars-sym">{s.sym}</span>
                <span className="ap-riskbars-track" role="meter" aria-label={`${s.sym} share of holdings`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share)}>
                  <span style={{ width: `${share}%` }} />
                </span>
                <b className="mono">{usd(s.held, 0)}</b>
                <span className="ap-riskbars-mult mono">{Math.round(share)}%</span>
              </li>
            )
          })}
        </ul>
      ) : (
        <p className="ap-muted">No stock tokens to show.</p>
      )}
    </Card>
  )
}

function Positions({
  rows,
  onProtect,
  current,
  autopilot,
}: {
  rows: StockView[]
  onProtect: (sym: string) => void
  current: Record<string, PolicyView>
  autopilot: Record<string, AutopilotView>
}) {
  const columns: Column<StockView>[] = [
    {
      key: 'stock',
      header: 'Stock',
      cell: (s) => (
        <StockCell
          sym={s.sym}
          sub={
            <>
              <span className="ap-hide-sm-inline">
                {s.name} · {usd(s.price)}
              </span>
              <span className="ap-only-sm mono">{usd(s.held, 0)} held</span>
            </>
          }
        />
      ),
    },
    { key: 'value', header: 'Value', align: 'right', hide: 'sm', cell: (s) => <b className="mono">{usd(s.held)}</b> },
    {
      key: 'gaps',
      header: 'Last 8 weekend gaps',
      hide: 'md',
      cell: (s) => {
        const g = s.gaps.slice(-8)
        return g.length ? <GapBars values={g} label={`${s.sym} weekend gaps: ${g.map((x) => pct(x)).join(', ')}`} /> : <span className="ap-muted">No data</span>
      },
    },
    {
      key: 'risk',
      header: 'Agent risk',
      hide: 'md',
      cell: (s) => (
        <span className="ap-risk-cell">
          <b className="mono">{s.risk.score}</b>
          <small>{s.risk.level}</small>
        </span>
      ),
    },
    { key: 'cover', header: 'Cover', cell: (s) => <CoverTag plan={autopilot[s.sym]?.on ? 'autopilot' : current[s.sym] ? 'once' : undefined} /> },
    {
      key: 'prem',
      header: 'Premium',
      align: 'right',
      hide: 'sm',
      cell: (s) => {
        const p = current[s.sym]
        return p ? <span className="mono">{usd(p.premium)}</span> : <span className="ap-muted">None</span>
      },
    },
    {
      key: 'act',
      header: <span className="sr-only">Action</span>,
      align: 'right',
      cell: (s) => {
        const p = current[s.sym]
        return (
          <button
            type="button"
            className={p ? 'ap-ui-btn ap-ui-btn-line ap-ui-btn-sm' : 'ap-ui-btn ap-ui-btn-orange ap-ui-btn-sm'}
            onClick={() => onProtect(s.sym)}
            aria-label={`${p ? 'Edit cover for' : 'Protect'} ${s.sym}`}
          >
            {p ? 'Edit' : 'Protect'}
          </button>
        )
      },
    },
  ]
  return <Table columns={columns} rows={rows} rowKey={(s) => s.sym} caption="Your stock token positions and their cover" />
}

function TableSkeleton() {
  return (
    <div className="ap-skel-rows" role="status" aria-label="Loading holdings">
      {[0, 1, 2].map((i) => (
        <div key={i} className="ap-skel-row">
          <Skeleton w={38} h={38} />
          <Skeleton w="22%" h={14} />
          <Skeleton w="14%" h={14} />
          <Skeleton w="18%" h={14} />
          <Skeleton w={70} h={32} style={{ marginLeft: 'auto' }} />
        </div>
      ))}
    </div>
  )
}
