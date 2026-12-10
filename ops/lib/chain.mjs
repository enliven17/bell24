// Contract reads and writes shared by the deploy, keeper and demo scripts.
import { BELL24, FEED_ABI, MOCK_FEED, log, mainnetClient, publicClient } from './config.mjs'

export const PHASE = ['None', 'Open', 'Locked', 'Finalized', 'Voided']
export const STATUS = ['None', 'Active', 'Paid', 'Expired', 'Refunded', 'Replaced']
export const MOCK_FEED_ABI = MOCK_FEED

/** Simulate first so a revert reports its reason, then send and wait. Throws if the transaction reverts. */
export async function send(w, { address, abi, functionName, args = [] }) {
  const { request } = await publicClient.simulateContract({ account: w.account, address, abi, functionName, args })
  const hash = await w.client.writeContract(request)
  const r = await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 })
  if (r.status !== 'success') throw new Error(`${functionName} reverted in ${hash}`)
  log(`  ${functionName} ok ${hash}`)
  return r
}

export async function deployContract(w, { abi, bytecode }, args) {
  const hash = await w.client.deployContract({ abi, bytecode, args })
  const r = await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 })
  if (r.status !== 'success' || !r.contractAddress) throw new Error(`deploy failed in ${hash}`)
  return { address: r.contractAddress, block: r.blockNumber }
}

export function bell24(d) {
  const abi = BELL24()
  const read = (functionName, args = []) => publicClient.readContract({ address: d.bell24, abi, functionName, args })
  return { address: d.bell24, abi, read }
}

export async function closureState(b) {
  const id = await b.read('currentClosure')
  const c = await b.read('getClosure', [id])
  return {
    id,
    phase: PHASE[c.phase],
    closesAt: Number(c.closesAt) * 1000,
    opensAt: Number(c.opensAt) * 1000,
    settlesAt: Number(c.settlesAt) * 1000,
    premiums: c.premiums,
    reserved: c.reserved,
    owed: c.owed,
    paid: c.paid,
  }
}

/** Chain time, in milliseconds. Scripts act on this, never on the local clock. */
export async function chainNow() {
  const b = await publicClient.getBlock()
  return Number(b.timestamp) * 1000
}

/** The real Base mainnet Chainlink NAV answer for a market (8 decimals). */
export async function mainnetPrice(feed) {
  const [, answer, , updatedAt] = await mainnetClient.readContract({ address: feed, abi: FEED_ABI, functionName: 'latestRoundData' })
  if (answer <= 0n) throw new Error(`Bad mainnet answer from ${feed}`)
  return { answer, updatedAt: Number(updatedAt) * 1000 }
}

export async function feedPrice(feed) {
  const [, answer, , updatedAt] = await publicClient.readContract({ address: feed, abi: FEED_ABI, functionName: 'latestRoundData' })
  return { answer, updatedAt: Number(updatedAt) * 1000 }
}

/**
 * The feed round that was live at `atMs`: updated at or before it, with the next round after it. This is the round
 * Bell24's lock and finalize accept. Steps back from the latest round in doubling strides, then bisects, so a keeper
 * that runs hours late still needs only a handful of reads. Stays inside the feed's current phase (the high 16 bits
 * of a proxy round id). Throws if no round in that phase is old enough.
 */
export async function roundAt(client, feed, atMs) {
  const t = BigInt(Math.floor(atMs / 1000))
  const timeOf = async (id) => {
    try {
      const [, , , updatedAt] = await client.readContract({ address: feed, abi: FEED_ABI, functionName: 'getRoundData', args: [id] })
      return updatedAt > 0n ? updatedAt : null
    } catch {
      return null
    }
  }
  const [latest, , , latestAt] = await client.readContract({ address: feed, abi: FEED_ABI, functionName: 'latestRoundData' })
  if (latestAt <= t) return latest
  const first = ((latest >> 64n) << 64n) + 1n
  let hi = latest // known updated after t
  let lo = null // known updated at or before t
  for (let step = 1n; lo === null; step *= 2n) {
    const id = latest - step < first ? first : latest - step
    const at = await timeOf(id)
    if (at !== null && at <= t) lo = id
    else if (id === first) throw new Error(`${feed} has no round at or before ${new Date(atMs).toISOString()}`)
    else if (at !== null) hi = id
  }
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n
    const at = await timeOf(mid)
    if (at === null) throw new Error(`${feed} round ${mid} is missing`)
    if (at <= t) lo = mid
    else hi = mid
  }
  return lo
}

/** One round id per market, in contract order, for lock (at the close) or finalize (at settlement). */
export const roundsAt = (d, atMs) => Promise.all(d.markets.map((m) => roundAt(publicClient, m.feed, atMs)))

/** The real Base mainnet answer that was live at `atMs`. */
export async function mainnetPriceAt(feed, atMs) {
  const id = await roundAt(mainnetClient, feed, atMs)
  const [, answer] = await mainnetClient.readContract({ address: feed, abi: FEED_ABI, functionName: 'getRoundData', args: [id] })
  if (answer <= 0n) throw new Error(`Bad mainnet answer from ${feed}`)
  return answer
}

/**
 * Every round of a Chainlink feed since `fromMs` (or since its current phase began), as [{ t, p }] oldest first, with
 * p in the feed's units. Reads 400 rounds per multicall: a year of a 24/5 feed is a handful of calls.
 */
export async function feedHistory(client, feed, fromMs) {
  const [latest] = await client.readContract({ address: feed, abi: FEED_ABI, functionName: 'latestRoundData' })
  const decimals = await client.readContract({ address: feed, abi: FEED_ABI, functionName: 'decimals' })
  let start
  try {
    start = await roundAt(client, feed, fromMs)
  } catch {
    start = ((latest >> 64n) << 64n) + 1n // the feed is younger than fromMs
  }
  const out = []
  for (let id = start; id <= latest; id += 400n) {
    const ids = []
    for (let k = id; k < id + 400n && k <= latest; k++) ids.push(k)
    const res = await client.multicall({
      contracts: ids.map((k) => ({ address: feed, abi: FEED_ABI, functionName: 'getRoundData', args: [k] })),
      allowFailure: true,
    })
    for (const r of res) {
      if (r.status === 'success' && r.result[3] > 0n && r.result[1] > 0n) out.push({ t: Number(r.result[3]) * 1000, p: Number(r.result[1]) / 10 ** Number(decimals) })
    }
  }
  return out.sort((a, b) => a.t - b.t)
}

/** Settle every still-active policy of a closure, 100 at a time. */
export async function settleAll(w, b, closureId) {
  const ids = await b.read('policiesIn', [closureId])
  const active = []
  for (const id of ids) {
    const p = await b.read('getPolicy', [id])
    if (STATUS[p.status] === 'Active') active.push(id)
  }
  for (let i = 0; i < active.length; i += 100) {
    await send(w, { address: b.address, abi: b.abi, functionName: 'claimMany', args: [active.slice(i, i + 100)] })
  }
  return active.length
}
