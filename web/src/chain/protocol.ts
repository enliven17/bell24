// Everything the app shows, read from Base in one batched pass.

import { bell24Abi, faucetTokenAbi, feedAbi } from './abi'
import { D, pub, type Address } from './config'
import { fromUsdc, LIMITS, DEDUCTIBLES } from './tiers'

export const PHASES = ['None', 'Open', 'Locked', 'Finalized', 'Voided'] as const
export const STATUSES = ['None', 'Active', 'Paid', 'Expired', 'Refunded', 'Replaced'] as const
export type Phase = (typeof PHASES)[number]
export type PolicyStatus = (typeof STATUSES)[number]
export type RiskLevel = 'Low' | 'Moderate' | 'Elevated' | 'High'

export type NoteMarket = { score: number; level: RiskLevel; mult: number; rate: number; sigma: number; drivers: string[]; gaps: number[] }
export type Note = {
  v: number
  at: string
  closure: number
  level: RiskLevel
  headline: string
  body: string
  writer: string
  inputs: string[]
  markets: Record<string, NoteMarket>
}

export type ClosureView = {
  id: number
  phase: Phase
  closesAt: number
  opensAt: number
  settlesAt: number
  premiums: number
  reserved: number
  owed: number
  paid: number
  note: Note | null
  /** Per market, by symbol: closing and opening prices (0 until taken), the agent's rate and score. */
  markets: Record<string, { ref: number; open: number; rates: number[]; score: number }>
}

export type MarketView = {
  index: number
  sym: string
  name: string
  ticker: string
  token: Address
  feed: Address
  mainnetToken: Address
  price: number
  priceAt: number
  /** Max payouts sold on this stock in the current closure. */
  exposure: number
}

export type PolicyView = {
  id: number
  closureId: number
  sym: string
  tier: number
  deductible: number
  limit: number
  status: PolicyStatus
  autopilot: boolean
  covered: number
  premium: number
  payout: number
}

export type AutopilotView = { covered: number; budget: number; tier: number; on: boolean; spent: number }

export type UserView = {
  address: Address
  usdc: number
  allowance: number
  tokens: Record<string, number>
  value: Record<string, number>
  shares: bigint
  deposit: number
  maxWithdraw: number
  autopilot: Record<string, AutopilotView>
  policies: PolicyView[]
}

export type Protocol = {
  loadedAt: number
  closure: ClosureView
  history: ClosureView[]
  markets: MarketView[]
  pool: { total: number; free: number; frozen: boolean; capBps: number; salesPaused: boolean; unpaidOwed: number; supply: bigint }
  user: UserView | null
}

const b = { address: D.bell24, abi: bell24Abi } as const
const MONTH_S = 30 * 86_400

function parseNote(raw: string): Note | null {
  if (!raw) return null
  try {
    const n = JSON.parse(raw) as Note
    return n && typeof n.headline === 'string' && n.markets ? n : null
  } catch {
    return null
  }
}

async function readClosure(id: bigint): Promise<ClosureView> {
  const client = pub()
  const [c, note, per] = await Promise.all([
    client.readContract({ ...b, functionName: 'getClosure', args: [id] }),
    client.readContract({ ...b, functionName: 'noteOf', args: [id] }),
    Promise.all(
      D.markets.map((_, i) =>
        Promise.all([
          client.readContract({ ...b, functionName: 'refPrice', args: [id, BigInt(i)] }),
          client.readContract({ ...b, functionName: 'openPrice', args: [id, BigInt(i)] }),
          client.readContract({ ...b, functionName: 'ratesOf', args: [id, BigInt(i)] }),
          client.readContract({ ...b, functionName: 'scoreOf', args: [id, BigInt(i)] }),
        ]),
      ),
    ),
  ])
  return {
    id: Number(id),
    phase: PHASES[c.phase] ?? 'None',
    closesAt: Number(c.closesAt) * 1000,
    opensAt: Number(c.opensAt) * 1000,
    settlesAt: Number(c.settlesAt) * 1000,
    premiums: fromUsdc(c.premiums),
    reserved: fromUsdc(c.reserved),
    owed: fromUsdc(c.owed),
    paid: fromUsdc(c.paid),
    note: parseNote(note),
    markets: Object.fromEntries(
      D.markets.map((m, i) => {
        const [ref, open, rates, score] = per[i]
        return [m.symbol, { ref: Number(ref) / 1e8, open: Number(open) / 1e8, rates: rates.map(Number), score: Number(score) }]
      }),
    ),
  }
}

async function readUser(address: Address, markets: MarketView[]): Promise<UserView> {
  const client = pub()
  const month = BigInt(Math.floor(Date.now() / 1000 / MONTH_S))
  const [usdc, allowance, shares, maxWithdraw, ids, balances, autos] = await Promise.all([
    client.readContract({ address: D.usdc, abi: faucetTokenAbi, functionName: 'balanceOf', args: [address] }),
    client.readContract({ address: D.usdc, abi: faucetTokenAbi, functionName: 'allowance', args: [address, D.bell24] }),
    client.readContract({ ...b, functionName: 'balanceOf', args: [address] }),
    client.readContract({ ...b, functionName: 'maxWithdraw', args: [address] }),
    client.readContract({ ...b, functionName: 'policiesOf', args: [address] }),
    Promise.all(markets.map((m) => client.readContract({ address: m.token, abi: faucetTokenAbi, functionName: 'balanceOf', args: [address] }))),
    Promise.all(
      markets.map((m) =>
        Promise.all([
          client.readContract({ ...b, functionName: 'autopilotOf', args: [address, BigInt(m.index)] }),
          client.readContract({ ...b, functionName: 'spentOf', args: [address, BigInt(m.index), month] }),
        ]),
      ),
    ),
  ])
  const [deposit, policies] = await Promise.all([
    client.readContract({ ...b, functionName: 'convertToAssets', args: [shares] }),
    Promise.all(ids.map((id) => client.readContract({ ...b, functionName: 'getPolicy', args: [id] }))),
  ])
  const tokens: Record<string, number> = {}
  const value: Record<string, number> = {}
  markets.forEach((m, i) => {
    tokens[m.sym] = Number(balances[i]) / 1e8 // stock tokens use 8 decimals
    value[m.sym] = tokens[m.sym] * m.price
  })
  return {
    address,
    usdc: fromUsdc(usdc),
    allowance: fromUsdc(allowance),
    tokens,
    value,
    shares,
    deposit: fromUsdc(deposit),
    maxWithdraw: fromUsdc(maxWithdraw),
    autopilot: Object.fromEntries(
      markets.map((m, i) => {
        const [[covered, budget, tier, on], spent] = autos[i]
        return [m.sym, { covered: fromUsdc(covered), budget: fromUsdc(budget), tier: Number(tier), on, spent: fromUsdc(spent) }]
      }),
    ),
    policies: policies
      .map((p, i) => {
        const tier = Number(p.tier)
        return {
          id: Number(ids[i]),
          closureId: Number(p.closureId),
          sym: D.markets[Number(p.market)]?.symbol ?? '?',
          tier,
          deductible: DEDUCTIBLES[Math.floor(tier / 3)],
          limit: LIMITS[tier % 3],
          status: STATUSES[p.status] ?? 'None',
          autopilot: p.autopilot,
          covered: fromUsdc(p.covered),
          premium: fromUsdc(p.premium),
          payout: fromUsdc(p.payout),
        }
      })
      .reverse(), // newest first
  }
}

export async function fetchProtocol(address: Address | undefined): Promise<Protocol> {
  const client = pub()
  const [current, count, total, free, frozen, capBps, salesPaused, unpaidOwed, supply, prices] = await Promise.all([
    client.readContract({ ...b, functionName: 'currentClosure' }),
    client.readContract({ ...b, functionName: 'closureCount' }),
    client.readContract({ ...b, functionName: 'totalAssets' }),
    client.readContract({ ...b, functionName: 'freeAssets' }),
    client.readContract({ ...b, functionName: 'frozen' }),
    client.readContract({ ...b, functionName: 'capBps' }),
    client.readContract({ ...b, functionName: 'salesPaused' }),
    client.readContract({ ...b, functionName: 'unpaidOwed' }),
    client.readContract({ ...b, functionName: 'totalSupply' }),
    Promise.all(D.markets.map((m) => client.readContract({ address: m.feed, abi: feedAbi, functionName: 'latestRoundData' }))),
  ])
  // History: every closure, newest first. shortcut: reads them all, fine for a few hundred weeks; page it after that.
  const ids = Array.from({ length: Number(count) }, (_, i) => BigInt(Number(count) - i))
  const history = await Promise.all(ids.map(readClosure))
  const closure = history.find((c) => c.id === Number(current)) ?? (await readClosure(current))

  const exposure = await Promise.all(
    D.markets.map(async (_, i) => {
      if (current === 0n) return 0
      const buckets = await client.readContract({ ...b, functionName: 'coveredIn', args: [current, BigInt(i)] })
      return buckets.reduce((n, cov, t) => n + fromUsdc(cov) * (LIMITS[t % 3] - DEDUCTIBLES[Math.floor(t / 3)]), 0)
    }),
  )

  const markets: MarketView[] = D.markets.map((m, i) => ({
    index: i,
    sym: m.symbol,
    name: m.name,
    ticker: m.ticker,
    token: m.token,
    feed: m.feed,
    mainnetToken: m.mainnetToken,
    price: Number(prices[i][1]) / 1e8,
    priceAt: Number(prices[i][3]) * 1000,
    exposure: exposure[i],
  }))

  return {
    loadedAt: Date.now(),
    closure,
    history,
    markets,
    pool: {
      total: fromUsdc(total),
      free: fromUsdc(free),
      frozen,
      capBps: Number(capBps),
      salesPaused,
      unpaidOwed: fromUsdc(unpaidOwed),
      supply,
    },
    user: address ? await readUser(address, markets) : null,
  }
}
