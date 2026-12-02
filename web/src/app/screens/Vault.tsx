import { useState } from 'react'
import RollingNumber from '../../components/RollingNumber'
import { pct, usd } from '../../market'
import type { ClosureView } from '../../chain/protocol'
import { toUsdc } from '../../chain/tiers'
import { tx } from '../../chain/tx'
import { closureWindow, nyDay, worstGap } from '../format'
import { useApp } from '../state'
import { BarChart, Card, cn, compactUsd, Empty, Field, IconClock, IconLock, Meter, NumberInput, PageHeader, Segmented, Stat, StatRow, TabPanel, Tabs, Tag } from '../ui'

const settled = (c: ClosureView) => c.phase === 'Finalized'
const net = (c: ClosureView) => c.premiums - c.owed

export function Vault() {
  const { p, stocks } = useApp()
  const pool = p?.pool.total ?? 0
  const mine = p?.user?.deposit ?? 0
  const share = pool ? mine / pool : 0
  const done = (p?.history ?? []).filter(settled)
  const calm = done.filter((c) => c.owed === 0).length
  const kept = done.reduce((n, c) => n + net(c), 0)
  const cap = (pool * (p?.pool.capBps ?? 0)) / 10_000
  const exposure = (p?.markets ?? []).reduce((n, m) => n + m.exposure, 0)

  return (
    <>
      <PageHeader
        title="Underwriter vault"
        sub="Back the pool with USDC. Keep the premiums when the weekend is calm."
        actions={<Tag tone="ink">ERC-4626, USDC</Tag>}
      />

      <StatRow cols={5}>
        <Stat variant="accent" label="Pool size" value={<RollingNumber value={pool} format={(n) => usd(n, 0)} />} sub="One pool backs every stock" />
        <Stat variant="tile" label="Your deposit" value={<RollingNumber value={mine} format={(n) => usd(n, 0)} />} sub={`${pct(share * 100, 1).replace('+', '')} of the pool`} />
        <Stat variant="tile" label="Net premiums kept" value={usd(kept, 2)} sub="Pool, all settled closures" tone={kept >= 0 ? 'up' : 'down'} />
        <Stat variant="tile" label="Free capital" value={usd(p?.pool.free ?? 0, 0)} sub={p?.pool.frozen ? 'Frozen until settlement' : 'Not backing cover now'} />
        <Stat variant="tile" label="Closures" value={`${calm} calm`} sub={`${done.length - calm} paid out of ${done.length}`} />
      </StatRow>

      <div className="ap-grid">
        <div className="ap-span-8 ap-stack-col">
          <PremiumsCard rows={done} share={share} />
          <Card title="Exposure this closure" kicker="Assumes every stock gaps together">
            <div className="ap-exposure-head">
              <b className="mono">{usd(exposure, 0)}</b>
              <span>
                of a {usd(cap, 0)} cap ({(p?.pool.capBps ?? 0) / 100}% of the pool)
              </span>
            </div>
            <Meter label="Exposure against the cap" value={exposure} max={cap || 1} tone={cap && exposure / cap > 0.85 ? 'orange' : 'blue'} />
            <ul className="ap-expo-list">
              {stocks.map((s) => {
                const e = p?.markets[s.index]?.exposure ?? 0
                return (
                  <li key={s.sym}>
                    <span>{s.sym}</span>
                    <span className="ap-expo-bar">
                      <span style={{ width: `${exposure ? (e / exposure) * 100 : 0}%` }} />
                    </span>
                    <b className="mono">{usd(e, 0)}</b>
                  </li>
                )
              })}
            </ul>
          </Card>
          <HistoryCard rows={done} />
        </div>
        <div className="ap-span-4 ap-sticky-col">
          <DepositCard pool={pool} perClosure={done.length ? done.reduce((n, c) => n + c.premiums, 0) / done.length : (p?.closure.premiums ?? 0)} />
        </div>
      </div>
    </>
  )
}

function PremiumsCard({ rows: all, share }: { rows: ClosureView[]; share: number }) {
  const [view, setView] = useState<'pool' | 'yours'>('pool')
  const rows = all.slice(0, 16).reverse()
  const k = view === 'pool' ? 1 : share
  return (
    <Card
      title="Premiums earned"
      kicker="Per closure, net of payouts"
      action={
        <Segmented
          size="sm"
          label="Show"
          value={view}
          onChange={setView}
          options={[
            { value: 'pool', label: 'Pool' },
            { value: 'yours', label: 'Your share' },
          ]}
        />
      }
    >
      {rows.length ? (
        <BarChart
          key={view}
          height={220}
          series={[{ name: 'Net', tone: 'blue' }]}
          data={rows.map((c) => ({ label: nyDay(c.closesAt), values: [net(c) * k], tones: [c.owed ? 'orange' : 'blue'] }))}
          format={(n) => (n < 0 ? `−${usd(-n)}` : usd(n))}
          axisFormat={compactUsd}
          label={`Net premiums per closure for ${view === 'pool' ? 'the pool' : 'your current share'}`}
          tooltip={(d, i) => {
            const c = rows[i]
            return (
              <>
                <span>Closed {nyDay(c.closesAt)}</span>
                <b className="mono">{usd(c.premiums * k)} in</b>
                {c.owed > 0 && <b className="mono ap-is-down">{usd(c.owed * k)} paid out</b>}
                <span>Net {d.values[0] < 0 ? `−${usd(-d.values[0])}` : usd(d.values[0])}</span>
              </>
            )
          }}
        />
      ) : (
        <Empty icon={<IconClock size={28} />} title="No settled closures yet" body="Each weekend adds a bar here once it settles Monday morning." />
      )}
    </Card>
  )
}

function HistoryCard({ rows }: { rows: ClosureView[] }) {
  const ordered = [...rows].reverse()
  const [selId, setSel] = useState<number | null>(null)
  const sel = rows.find((c) => c.id === selId) ?? rows[0]
  const calm = rows.filter((c) => !c.owed).length
  if (!sel)
    return (
      <Card title="History" kicker="Closures">
        <p className="ap-muted">The first closure settles Monday after the open. It shows up here then.</p>
      </Card>
    )
  const w = worstGap(sel)
  return (
    <Card title={`${rows.length} closures. ${calm} calm, ${rows.length - calm} paid out.`} kicker="History">
      <div className="ap-closures" role="group" aria-label="Past closures, oldest first">
        {ordered.map((c) => (
          <button
            key={c.id}
            type="button"
            className={cn('ap-closure', c.owed ? 'ap-is-paid' : 'ap-is-calm', sel.id === c.id && 'ap-is-sel')}
            aria-label={`Closure of ${nyDay(c.closesAt)}: ${c.owed ? `paid ${usd(c.owed, 0)}` : 'calm'}`}
            onMouseEnter={() => setSel(c.id)}
            onFocus={() => setSel(c.id)}
            onClick={() => setSel(c.id)}
          />
        ))}
      </div>
      <div className="ap-closure-legend">
        <span>
          <i className="ap-key ap-key-calm" /> Calm
        </span>
        <span>
          <i className="ap-key ap-key-orange" /> Paid out
        </span>
        <span className="ap-muted">Oldest left, newest right</span>
      </div>
      <dl className="ap-closure-detail" aria-live="polite">
        <div>
          <dt>Closure</dt>
          <dd>Closed {nyDay(sel.closesAt)}</dd>
        </div>
        <div>
          <dt>Reopened</dt>
          <dd>{nyDay(sel.opensAt)}</dd>
        </div>
        <div>
          <dt>Premiums in</dt>
          <dd className="mono">{usd(sel.premiums, 2)}</dd>
        </div>
        <div>
          <dt>Paid out</dt>
          <dd className={cn('mono', sel.owed > 0 && 'ap-is-down')}>{sel.owed ? usd(sel.owed, 2) : 'Nothing'}</dd>
        </div>
        <div>
          <dt>Largest gap</dt>
          <dd className="mono">{w.sym ? `${w.sym} ${pct(w.gap)}` : 'n/a'}</dd>
        </div>
      </dl>
    </Card>
  )
}

function DepositCard({ pool, perClosure }: { pool: number; perClosure: number }) {
  const { p, address, connect, connecting, act, busy, autopilotReserve } = useApp()
  const [tab, setTab] = useState<'deposit' | 'withdraw'>('deposit')
  const [amount, setAmount] = useState(500)
  const u = p?.user
  const frozen = !!p?.pool.frozen
  const win = closureWindow(p?.closure)
  const deposited = u?.deposit ?? 0
  const max = tab === 'deposit' ? (u?.usdc ?? 0) : (u?.maxWithdraw ?? 0)
  const over = amount > max
  const valid = amount > 0 && !over && !frozen && !busy
  const nextShare = tab === 'deposit' ? (deposited + amount) / (pool + amount || 1) : Math.max(deposited - amount, 0) / (pool - amount || 1)

  const commit = () => {
    if (!address || !u) return
    if (tab === 'deposit')
      return act({ pending: 'Depositing', done: `Deposited ${usd(amount, 0)} USDC`, body: 'Your share earns from the next closure.' }, () =>
        tx.deposit(toUsdc(amount), toUsdc(u.allowance), autopilotReserve(), address),
      )
    // Withdrawing everything goes by shares, so no dust is left behind.
    const all = amount >= Math.floor(deposited) && u.maxWithdraw >= deposited - 0.01
    return act({ pending: 'Withdrawing', done: `Withdrew ${usd(amount, 0)} USDC` }, () =>
      all ? tx.redeemAll(u.shares, address) : tx.withdraw(toUsdc(amount), address),
    )
  }

  return (
    <Card title="Manage position" className="ap-deposit">
      <Tabs
        id="vault"
        label="Deposit or withdraw"
        value={tab}
        onChange={(t) => {
          setTab(t)
          setAmount(Math.floor(Math.min(500, t === 'deposit' ? (u?.usdc ?? 0) : (u?.maxWithdraw ?? 0))))
        }}
        options={[
          { value: 'deposit', label: 'Deposit' },
          { value: 'withdraw', label: 'Withdraw' },
        ]}
      />
      <TabPanel id="vault" active={tab} className="ap-deposit-panel">
        <Field
          label="Amount"
          htmlFor="vault-amount"
          aside={
            <span className="mono">
              {tab === 'deposit' ? 'Wallet' : 'Withdrawable'} {usd(max, 0)}
            </span>
          }
          error={address && over ? `You have ${usd(max)} available.` : undefined}
        >
          <NumberInput
            id="vault-amount"
            size="lg"
            value={amount}
            onChange={setAmount}
            onMax={() => setAmount(Math.floor(max * 100) / 100)}
            suffix="USDC"
            prefix=""
            invalid={!!address && over}
            describedBy="vault-amount-msg"
          />
        </Field>
        <dl className="ap-kv">
          <div>
            <dt>Pool share after</dt>
            <dd className="mono">{pct(nextShare * 100, 2).replace('+', '')}</dd>
          </div>
          <div>
            <dt>Per calm closure</dt>
            <dd className="mono">about {usd(nextShare * perClosure)}</dd>
          </div>
          {tab === 'withdraw' && deposited > max + 0.01 && (
            <div>
              <dt>Backing cover now</dt>
              <dd className="mono">{usd(deposited - max, 0)}</dd>
            </div>
          )}
        </dl>
        {(frozen || tab === 'withdraw') && (
          <div className="ap-notice ap-notice-compact">
            <span className="ap-notice-icon">{frozen ? <IconLock size={18} /> : <IconClock size={18} />}</span>
            <div>
              <b>{frozen ? 'Frozen during this closure.' : 'Withdraw any time between closures.'}</b>
              <p>
                {frozen
                  ? `Deposits and withdrawals reopen once the closure settles${win.settles ? `, ${win.settles}` : ''}.`
                  : 'Capital that backs cover already sold stays in until the closure settles.'}
              </p>
            </div>
          </div>
        )}
        {address ? (
          <button type="button" className="ap-ui-btn ap-ui-btn-orange ap-ui-btn-block ap-ui-btn-lg" disabled={!valid} aria-busy={!!busy} onClick={commit}>
            {busy === 'Depositing' || busy === 'Withdrawing'
              ? 'Confirm in your wallet'
              : tab === 'deposit'
                ? `Deposit ${amount > 0 ? usd(amount, 0) : ''}`
                : `Withdraw ${amount > 0 ? usd(amount, 0) : ''}`}
          </button>
        ) : (
          <button type="button" className="ap-ui-btn ap-ui-btn-ink ap-ui-btn-block ap-ui-btn-lg" onClick={() => connect()} disabled={connecting}>
            {connecting ? 'Connecting' : 'Connect wallet'}
          </button>
        )}
        <p className="ap-fine">
          Underwriters lose when a closure gaps hard. Cover sold per closure is capped at {(p?.pool.capBps ?? 0) / 100}% of the pool.
        </p>
      </TabPanel>
    </Card>
  )
}
