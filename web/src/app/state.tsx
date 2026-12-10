import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useConnect, useConnection, useConnectors, useDisconnect } from 'wagmi'
import { useMarketClock } from '../components/Countdown'
import { D, txUrl, type Address } from '../chain/config'
import { fetchProtocol, type AutopilotView, type Note, type PolicyView, type Protocol, type RiskLevel } from '../chain/protocol'
import { fromUsdc, quoteUnits, tierOf, toUsdc } from '../chain/tiers'
import { explain } from '../chain/tx'
import { useToast } from './ui'

export type Plan = 'autopilot' | 'once'
export type StockRisk = { score: number; level: RiskLevel; mult: number; drivers: string[] }
export type StockView = {
  index: number
  sym: string
  name: string
  ticker: string
  token: Address
  mainnetToken: Address
  price: number
  priceAt: number
  tokens: number
  /** USD value held by the connected wallet. */
  held: number
  gaps: number[]
  risk: StockRisk
  /** Premium per tier, in ppm of covered. 0 where the tier has no quote. */
  rates: number[]
}
export type ActivityKind = 'cover' | 'payout' | 'renewal' | 'deposit' | 'withdraw' | 'cancel'
export type Activity = { id: string; kind: ActivityKind; title: string; detail: string; amount?: number; unit?: 'usd' | 'usdc'; when: string }

type Ctx = {
  address: Address | undefined
  connecting: boolean
  connect: (kind?: 'base' | 'injected') => void
  disconnect: () => void
  hasInjected: boolean
  p: Protocol | undefined
  loading: boolean
  error: string | null
  stocks: StockView[]
  stock: (sym: string) => StockView
  /** The connected wallet's active policy per stock in the current closure. */
  current: Record<string, PolicyView>
  autopilot: Record<string, AutopilotView>
  note: Note | null
  activity: Activity[]
  salesOpen: boolean
  marketOpen: boolean
  quote: (sym: string, covered: number, deductible: number, limit: number) => number
  /** USDC allowance that live autopilot plans still need, so a new approval does not cut them off. */
  autopilotReserve: (exceptSym?: string) => bigint
  /** Run a write with toasts and a refresh. Resolves true on success. */
  act: (label: { pending: string; done: string; body?: string }, fn: () => Promise<string | void>) => Promise<boolean>
  busy: string | null
}

const AppCtx = createContext<Ctx | null>(null)

export function useApp() {
  const c = useContext(AppCtx)
  if (!c) throw new Error('useApp must be used inside <AppProvider>')
  return c
}

const DEFAULT_RISK: StockRisk = { score: 0, level: 'Low', mult: 1, drivers: ['Not priced yet'] }
const dateLabel = (ms: number) =>
  ms ? new Date(ms).toLocaleDateString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric' }) : ''

function activityFrom(p: Protocol | undefined): Activity[] {
  if (!p?.user) return []
  const closes = new Map(p.history.map((c) => [c.id, c]))
  const out: Activity[] = []
  for (const x of p.user.policies) {
    if (x.status === 'Replaced') continue
    const c = closes.get(x.closureId)
    const when = dateLabel(c?.closesAt ?? 0)
    const terms = `$${x.covered.toLocaleString('en-US')} covered, ${Math.round(x.deductible * 100)}% deductible`
    if (x.status === 'Paid') {
      const m = c?.markets[x.sym]
      const gap = m && m.ref ? ((m.open / m.ref - 1) * 100).toFixed(1) : '?'
      out.push({ id: `p${x.id}`, kind: 'payout', title: `Payout on ${x.sym}`, detail: `Opened ${gap}%, paid automatically`, amount: x.payout, when: dateLabel(c?.settlesAt ?? 0) })
    }
    if (x.status === 'Refunded') {
      out.push({ id: `r${x.id}`, kind: 'cancel', title: `Premium refunded on ${x.sym}`, detail: c?.phase === 'Voided' ? 'Closure called off' : 'Cancelled before the close', amount: x.premium, when })
      continue
    }
    out.push({
      id: `c${x.id}`,
      kind: x.autopilot ? 'renewal' : 'cover',
      title: x.autopilot ? `Autopilot renewed ${x.sym}` : `Cover bought for ${x.sym}`,
      detail: x.status === 'Expired' ? `${terms}. Calm open, no payout` : terms,
      amount: -x.premium,
      when,
    })
  }
  return out
}

export function AppProvider({ children }: { children: ReactNode }) {
  const toast = useToast()
  const qc = useQueryClient()
  const { address, status } = useConnection()
  const connectors = useConnectors()
  const { mutate: connectMutate, isPending: connectPending } = useConnect()
  const { mutate: disconnectMutate } = useDisconnect()
  const marketOpen = useMarketClock().open
  const [busy, setBusy] = useState<string | null>(null)

  const q = useQuery({
    queryKey: ['protocol', D.bell24, address],
    queryFn: () => fetchProtocol(address),
    refetchInterval: 12_000,
    staleTime: 6_000,
  })
  const p = q.data

  const connect = useCallback(
    (kind: 'base' | 'injected' = 'base') => {
      const c = connectors.find((x) => (kind === 'base' ? x.id === 'baseAccount' : x.type === 'injected')) ?? connectors[0]
      if (!c) return
      connectMutate(
        { connector: c },
        {
          onSuccess: () => toast({ title: 'Wallet connected', body: 'Reading your stock tokens on Base.', tone: 'blue' }),
          onError: (e) => toast({ title: 'Could not connect', body: explain(e), tone: 'orange' }),
        },
      )
    },
    [connectors, connectMutate, toast],
  )

  const act = useCallback<Ctx['act']>(
    async (label, fn) => {
      setBusy(label.pending)
      try {
        const hash = await fn()
        await qc.invalidateQueries({ queryKey: ['protocol'] })
        const link = hash ? txUrl(hash) : undefined
        toast({ title: label.done, body: label.body ?? 'Confirmed on Base.', href: link, tone: 'blue' })
        return true
      } catch (e) {
        toast({ title: 'Not done', body: explain(e), tone: 'orange' })
        return false
      } finally {
        setBusy(null)
      }
    },
    [qc, toast],
  )

  const value = useMemo<Ctx>(() => {
    // The newest note with prices, so risk shows even right after a closure settles.
    const note = p?.closure.note ?? p?.history.find((c) => c.note)?.note ?? null
    const stocks: StockView[] = (p?.markets ?? []).map((m) => {
      const nm = note?.markets[m.sym]
      const onchain = p?.closure.markets[m.sym]
      return {
        index: m.index,
        sym: m.sym,
        name: m.name,
        ticker: m.ticker,
        token: m.token,
        mainnetToken: m.mainnetToken,
        price: m.price,
        priceAt: m.priceAt,
        tokens: p?.user?.tokens[m.sym] ?? 0,
        held: p?.user?.value[m.sym] ?? 0,
        gaps: nm?.gaps ?? [],
        risk: nm ? { score: nm.score, level: nm.level, mult: nm.mult, drivers: nm.drivers } : { ...DEFAULT_RISK, score: onchain?.score ?? 0 },
        rates: onchain?.rates ?? Array(9).fill(0),
      }
    })
    const current: Record<string, PolicyView> = {}
    for (const x of p?.user?.policies ?? []) if (x.closureId === p?.closure.id && x.status === 'Active') current[x.sym] = x
    const c = p?.closure
    const salesOpen = !!c && c.phase === 'Open' && Date.now() < c.closesAt && !p?.pool.salesPaused
    const autopilot = p?.user?.autopilot ?? {}
    return {
      address,
      connecting: connectPending || status === 'connecting' || status === 'reconnecting',
      connect,
      disconnect: () => disconnectMutate(),
      hasInjected: typeof window !== 'undefined' && 'ethereum' in window,
      p,
      loading: q.isLoading,
      error: q.error ? explain(q.error) : null,
      stocks,
      stock: (sym) => stocks.find((s) => s.sym === sym) ?? stocks[0],
      current,
      autopilot,
      note,
      activity: activityFrom(p),
      salesOpen,
      marketOpen,
      quote: (sym, covered, deductible, limit) => {
        const s = stocks.find((x) => x.sym === sym)
        return s ? fromUsdc(quoteUnits(s.rates, covered, tierOf(deductible, limit))) : 0
      },
      autopilotReserve: (exceptSym) =>
        Object.entries(autopilot).reduce((n, [sym, a]) => (a.on && sym !== exceptSym ? n + toUsdc(a.budget) * 12n : n), 0n),
      act,
      busy,
    }
  }, [p, address, status, connectPending, connect, disconnectMutate, q.isLoading, q.error, act, busy, marketOpen])

  return <AppCtx.Provider value={value}>{children}</AppCtx.Provider>
}

export const shortAddr = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`
