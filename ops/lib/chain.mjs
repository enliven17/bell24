// Contract reads and writes shared by the deploy, keeper and demo scripts.
import { BELL24, FEED_ABI, artifact, log, mainnetClient, publicClient } from './config.mjs'

export const PHASE = ['None', 'Open', 'Locked', 'Finalized', 'Voided']
export const STATUS = ['None', 'Active', 'Paid', 'Expired', 'Refunded', 'Replaced']
export const MOCK_FEED_ABI = () => artifact('Mocks.sol', 'MockFeed').abi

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
