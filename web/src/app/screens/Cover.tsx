import { useState } from 'react'
import RollingNumber from '../../components/RollingNumber'
import { payout, pct, usd } from '../../market'
import { navigate } from '../../router'
import { MIN_COVER, quoteUnits, tierOf, toUsdc } from '../../chain/tiers'
import { tx } from '../../chain/tx'
import { closureWindow } from '../format'
import { useApp, type Plan } from '../state'
import {
  Card,
  cn,
  Field,
  IconArrow,
  IconCheck,
  IconRefresh,
  IconShield,
  Modal,
  NumberInput,
  PageHeader,
  Segmented,
  Slider,
  StockBadge,
  Tag,
  spotlight,
} from '../ui'
import { PayoutCurve } from './PayoutCurve'
import { CoverTag, SalesClosed } from './parts'

const DEDUCTIBLES = [0.03, 0.05, 0.08]
const LIMITS = [0.1, 0.15, 0.2]
const CLOSURES_PER_MONTH = 4
/** Room for the agent's Friday refresh between quote and confirm. The contract charges the real price, never more than this. */
const SLIPPAGE = 102n

export function Cover({ sym, setSym }: { sym: string; setSym: (s: string) => void }) {
  const { stocks, current, autopilot, address } = useApp()
  return (
    <>
      <PageHeader title="Set up cover" sub="Keep the position. Cover the jump at Monday's open." />
      <Card title="Choose a position" kicker="Step 1" className="ap-picker-card">
        <div className="ap-picker" role="radiogroup" aria-label="Stock to cover">
          {stocks.map((s) => {
            const on = s.sym === sym
            const disabled = !!address && s.held < MIN_COVER
            return (
              <button
                key={s.sym}
                type="button"
                role="radio"
                aria-checked={on}
                disabled={disabled}
                className={cn('ap-pick ap-spot', on && 'ap-is-on')}
                onPointerMove={spotlight}
                onClick={() => setSym(s.sym)}
              >
                <span className="ap-pick-top">
                  <StockBadge sym={s.sym} size={36} />
                  {on && (
                    <span className="ap-pick-check">
                      <IconCheck size={16} />
                    </span>
                  )}
                </span>
                <b>{s.sym}</b>
                <span className="ap-pick-name">{s.name}</span>
                <span className="ap-pick-row">
                  <span className="mono">{!address ? usd(s.price) : disabled ? 'Not held' : usd(s.held, 0)}</span>
                  {disabled ? (
                    <Tag>No balance</Tag>
                  ) : (
                    <CoverTag plan={autopilot[s.sym]?.on ? 'autopilot' : current[s.sym] ? 'once' : undefined} />
                  )}
                </span>
                <span className="ap-pick-risk">
                  Risk <b className="mono">{s.risk.score}</b> · {s.risk.mult.toFixed(1)}× premium
                </span>
              </button>
            )
          })}
        </div>
      </Card>
      {stocks.some((s) => s.sym === sym) && <CoverForm key={sym} sym={sym} />}
    </>
  )
}

function CoverForm({ sym }: { sym: string }) {
  const { address, connecting, connect, salesOpen, stock, current, autopilot: autos, p, act, busy, autopilotReserve } = useApp()
  const s = stock(sym)
  const existing = current[sym]
  const auto = autos[sym]?.on ? autos[sym] : undefined
  // Without a wallet the form still quotes, against a sample position.
  const max = address ? Math.floor(s.held) : 10_000
  const [amount, setAmount] = useState(existing?.covered ?? auto?.covered ?? Math.min(1000, max))
  const [deductible, setDeductible] = useState<number>(existing?.deductible ?? DEDUCTIBLES[Math.floor((auto?.tier ?? 4) / 3)])
  const [limit, setLimit] = useState<number>(existing?.limit ?? LIMITS[(auto?.tier ?? 4) % 3])
  const [plan, setPlan] = useState<Plan>(auto ? 'autopilot' : existing ? 'once' : 'autopilot')
  const [budget, setBudget] = useState(auto?.budget ?? 10)
  const [review, setReview] = useState(false)

  const covered = Math.min(Math.max(Math.floor(amount), 0), max)
  const tier = tierOf(deductible, limit)
  const units = quoteUnits(s.rates, covered, tier)
  const quote = Number(units) / 1e6
  const priced = s.rates[tier] > 0
  const runs = Math.floor(budget / Math.max(quote, 0.01))
  const overCap = amount > max
  const tooSmall = covered > 0 && covered < MIN_COVER
  const win = closureWindow(p?.closure)
  const risk = s.risk
  const canBuy = covered >= MIN_COVER && salesOpen && priced && !busy && (plan === 'once' || budget >= quote)

  const confirm = async () => {
    const allowance = toUsdc(p?.user?.allowance ?? 0)
    const keep = autopilotReserve(sym)
    const maxPremium = (units * SLIPPAGE) / 100n
    const coveredUnits = toUsdc(covered)
    const ok = await act(
      {
        pending: 'Buying cover',
        done: `Cover is on for ${sym}`,
        body: plan === 'autopilot' ? `Autopilot renews every closure up to ${usd(budget, 0)} a month.` : `Covers ${win.from} to ${win.to}.`,
      },
      async () => {
        if (plan === 'autopilot') {
          const yearly = toUsdc(budget) * 12n
          // Approves the year of budget plus this premium in one go, then buys this closure now.
          await tx.setAutopilot({ market: s.index, covered: coveredUnits, tier, budget: toUsdc(budget), allowance, keep: keep + maxPremium })
          return tx.buy({ market: s.index, covered: coveredUnits, tier, maxPremium, allowance: yearly + keep + maxPremium, keep: keep + yearly })
        }
        if (auto) await tx.setAutopilot({ market: s.index, covered: 0n, tier: 0, budget: 0n, allowance, keep })
        return tx.buy({ market: s.index, covered: coveredUnits, tier, maxPremium, allowance, keep })
      },
    )
    if (ok) {
      setReview(false)
      navigate('/app')
    }
  }

  const cancel = () =>
    act({ pending: 'Cancelling', done: `Cover cancelled for ${sym}`, body: existing ? 'The premium is back in your wallet.' : 'Autopilot is off.' }, async () => {
      let hash: string | undefined
      if (auto) hash = await tx.setAutopilot({ market: s.index, covered: 0n, tier: 0, budget: 0n, allowance: 0n, keep: 0n })
      if (existing) hash = await tx.cancel(existing.id)
      return hash
    }).then((ok) => ok && navigate('/app'))

  const ctaLabel = !priced ? 'Waiting for the agent' : !salesOpen ? 'Sales closed' : 'Review cover'

  return (
    <div className="ap-grid ap-cover-grid">
      <div className="ap-span-7 ap-stack-col">
        <Card title="How much to cover" kicker="Step 2">
          <Field
            label="Covered amount"
            htmlFor="amount"
            aside={<span className="mono">{address ? `You hold ${usd(s.held)}` : 'Sample position'}</span>}
            error={
              overCap
                ? `Cover is capped at what you hold. This policy will cover ${usd(max)}.`
                : tooSmall
                  ? `The minimum is ${usd(MIN_COVER, 0)}.`
                  : undefined
            }
            hint="Cover can never exceed the tokens in your wallet when you buy."
          >
            <NumberInput
              id="amount"
              size="lg"
              value={amount}
              max={max}
              step={10}
              onChange={setAmount}
              onMax={() => setAmount(max)}
              invalid={overCap || tooSmall}
              describedBy="amount-msg"
            />
          </Field>
          <Slider label="Covered amount" min={0} max={max} step={10} value={covered} onChange={setAmount} format={(n) => usd(n, 0)} />
          <div className="ap-quick">
            {[0.25, 0.5, 0.75, 1].map((f) => (
              <button
                key={f}
                type="button"
                className={cn('ap-quick-btn', covered === Math.floor(max * f) && 'ap-is-on')}
                onClick={() => setAmount(Math.floor(max * f))}
              >
                {f === 1 ? 'All' : `${f * 100}%`}
              </button>
            ))}
          </div>
        </Card>

        <Card title="Deductible and limit" kicker="Step 3">
          <div className="ap-two">
            <Field label="Deductible" hint="The part of the drop you absorb.">
              <Segmented
                label="Deductible"
                stretch
                value={deductible}
                onChange={setDeductible}
                options={DEDUCTIBLES.map((d) => ({ value: d, label: `${d * 100}%`, disabled: d >= limit }))}
              />
            </Field>
            <Field label="Limit" hint="The largest drop you are covered for.">
              <Segmented
                label="Limit"
                stretch
                value={limit}
                onChange={setLimit}
                options={LIMITS.map((l) => ({ value: l, label: `${l * 100}%`, disabled: l <= deductible }))}
              />
            </Field>
          </div>
          <PayoutCurve amount={covered} deductible={deductible} limit={limit} />
        </Card>

        <Card title="Plan" kicker="Step 4">
          <div className="ap-plans" role="radiogroup" aria-label="Plan">
            {(
              [
                ['autopilot', 'Autopilot', 'Buys this closure now and renews before every closure, within a monthly budget.', <IconRefresh key="r" size={20} />],
                ['once', 'Once', `Covers the next closure only, ${win.from} to ${win.to}.`, <IconShield key="s" size={20} />],
              ] as const
            ).map(([value, title, body, icon]) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={plan === value}
                className={cn('ap-plan ap-spot', plan === value && 'ap-is-on')}
                onPointerMove={spotlight}
                onClick={() => setPlan(value)}
              >
                <span className="ap-plan-icon">{icon}</span>
                <b>{title}</b>
                <span>{body}</span>
                {value === 'autopilot' && <Tag tone={plan === value ? 'paper' : 'soft-blue'}>Recommended</Tag>}
              </button>
            ))}
          </div>
          {plan === 'autopilot' && (
            <div className="ap-budget">
              <Field
                label="Monthly budget cap"
                htmlFor="budget"
                aside={<span className="mono">about {Math.min(runs, 99)} closures at this price</span>}
                error={
                  budget < quote
                    ? `The cap is below this weekend's premium of ${usd(quote)}.`
                    : runs < CLOSURES_PER_MONTH
                      ? `At this weekend's price the cap covers ${runs} of about ${CLOSURES_PER_MONTH} closures. Autopilot skips the rest.`
                      : undefined
                }
              >
                <NumberInput id="budget" value={budget} min={1} max={100} onChange={setBudget} describedBy="budget-msg" />
              </Field>
              <Slider label="Monthly budget" min={1} max={50} value={budget} onChange={setBudget} format={(n) => `${usd(n, 0)} a month`} />
            </div>
          )}
        </Card>
      </div>

      <aside className="ap-span-5 ap-quote-col">
        <Card tone="ink" className="ap-quote" kicker="Premium for this closure">
          <b className="ap-quote-price mono">
            <RollingNumber value={quote} format={(n) => usd(n)} />
          </b>
          <span className="ap-quote-rate">
            {!priced ? 'Not priced yet' : covered > 0 ? `${pct((quote / covered) * 100, 2).replace('+', '')} of covered amount` : 'Enter an amount'}
          </span>
          <dl className="ap-kv ap-kv-ink">
            <div>
              <dt>Covered</dt>
              <dd className="mono">
                {usd(covered, 0)} of {sym}
              </dd>
            </div>
            <div>
              <dt>Pays from</dt>
              <dd className="mono">
                −{deductible * 100}% to −{limit * 100}%
              </dd>
            </div>
            <div>
              <dt>Maximum payout</dt>
              <dd className="mono">{usd(payout(covered, 1, deductible, limit))}</dd>
            </div>
            <div>
              <dt>Agent risk</dt>
              <dd className="mono">
                {risk.score} / 100, {risk.mult.toFixed(1)}×
              </dd>
            </div>
            <div>
              <dt>Window</dt>
              <dd>{win.scheduled ? `${win.from} ${win.fromTime} to ${win.to} ${win.toTime} ET` : 'Not scheduled yet'}</dd>
            </div>
            <div>
              <dt>Settles</dt>
              <dd>{win.scheduled ? `Chainlink price, ${win.settles}` : 'Chainlink price after the open'}</dd>
            </div>
          </dl>
          {(!salesOpen || !priced) && <SalesClosed compact />}
          {salesOpen && !address && <p className="ap-quote-note">You will connect a wallet in the next step.</p>}
          <button
            type="button"
            className="ap-ui-btn ap-ui-btn-orange ap-ui-btn-block ap-ui-btn-lg"
            disabled={!canBuy && !!address}
            onClick={() => (address ? setReview(true) : connect())}
          >
            {address ? ctaLabel : 'Connect wallet'} <IconArrow size={18} />
          </button>
          {(existing || auto) && (
            <button type="button" className="ap-ui-btn ap-ui-btn-ghost-paper ap-ui-btn-block" disabled={!!busy || (!!existing && !salesOpen)} onClick={cancel}>
              {busy === 'Cancelling' ? 'Cancelling' : existing ? 'Cancel cover and refund' : 'Turn off autopilot'}
            </button>
          )}
        </Card>
      </aside>

      <div className="ap-quote-dock" aria-hidden={review}>
        <div>
          <span>This closure</span>
          <b className="mono">{usd(quote)}</b>
        </div>
        <button type="button" className="ap-ui-btn ap-ui-btn-orange" disabled={!canBuy && !!address} onClick={() => (address ? setReview(true) : connect())}>
          {address ? ctaLabel : 'Connect wallet'}
        </button>
      </div>

      <Modal
        open={review}
        onClose={() => !busy && setReview(false)}
        title={existing ? `Update cover for ${sym}` : `Turn on cover for ${sym}`}
        sub="Check the terms. Payouts settle automatically in USDC."
        footer={
          <>
            <button type="button" className="ap-ui-btn ap-ui-btn-line" disabled={!!busy} onClick={() => setReview(false)}>
              Back
            </button>
            {address ? (
              <button type="button" className="ap-ui-btn ap-ui-btn-orange" disabled={!canBuy} aria-busy={busy === 'Buying cover'} onClick={confirm}>
                {busy === 'Buying cover' ? (
                  <>
                    <span className="ap-spinner" aria-hidden="true" /> Confirm in your wallet
                  </>
                ) : (
                  `Confirm and pay ${usd(quote)}`
                )}
              </button>
            ) : (
              <button type="button" className="ap-ui-btn ap-ui-btn-ink" onClick={() => connect()} disabled={connecting}>
                {connecting ? 'Connecting' : 'Connect wallet to confirm'}
              </button>
            )}
          </>
        }
      >
        <div className="ap-review-head">
          <StockBadge sym={sym} size={44} />
          <div>
            <b>{s.name}</b>
            <span className="mono">{usd(covered)} covered</span>
          </div>
          <Tag tone={plan === 'autopilot' ? 'blue' : 'soft-blue'}>{plan === 'autopilot' ? 'Autopilot' : 'Once'}</Tag>
        </div>
        <dl className="ap-kv">
          <div>
            <dt>Deductible</dt>
            <dd className="mono">{deductible * 100}%</dd>
          </div>
          <div>
            <dt>Limit</dt>
            <dd className="mono">{limit * 100}%</dd>
          </div>
          <div>
            <dt>Example: opens −9%</dt>
            <dd className="mono">{usd(payout(covered, 0.09, deductible, limit))}</dd>
          </div>
          <div>
            <dt>Maximum payout</dt>
            <dd className="mono">{usd(payout(covered, 1, deductible, limit))}</dd>
          </div>
          {plan === 'autopilot' && (
            <div>
              <dt>Monthly budget cap</dt>
              <dd className="mono">{usd(budget, 0)}</dd>
            </div>
          )}
          {existing && (
            <div>
              <dt>Refund of current premium</dt>
              <dd className="mono">{usd(existing.premium)}</dd>
            </div>
          )}
          <div className="ap-kv-total">
            <dt>Premium now</dt>
            <dd className="mono">{usd(quote)}</dd>
          </div>
        </dl>
        <p className="ap-fine">
          Payout = covered × (drop − deductible), capped at the limit. Settlement uses the Chainlink price 30 minutes after the open. If the
          price goes stale or the closure is called off, the premium is refunded.
          {plan === 'autopilot' && ' Your wallet approves a year of the monthly budget so renewals can run while you are away.'}
        </p>
      </Modal>
    </div>
  )
}
