// Testnet demo for the video: squeeze the current closure into a few minutes and gap one stock down.
//   npm run demo -- NVDAc -9 180
// moves the close to 180 seconds from now (time to buy cover in the app), locks it, then after a one-minute
// "weekend" sets NVDAc 9% below the close, finalizes, and pays every policy. The keeper takes over after.
import { log, loadDeployment, net, wallet } from './lib/config.mjs'
import { MOCK_FEED_ABI, bell24, chainNow, closureState, roundsAt, send, settleAll } from './lib/chain.mjs'

const [sym = 'NVDAc', movePct = '-9', leadSec = '180'] = process.argv.slice(2)
const WEEKEND_SEC = 60
const SETTLE_SEC = 60

const sleepUntil = async (ms) => {
  for (;;) {
    const now = await chainNow()
    if (now >= ms) return
    const wait = Math.min(ms - now, 15_000)
    log(`  waiting ${Math.ceil((ms - now) / 1000)}s`)
    await new Promise((r) => setTimeout(r, wait + 1000))
  }
}

async function main() {
  if (!net.testnet) throw new Error('The demo only runs on testnet')
  const d = loadDeployment()
  const w = wallet()
  const b = bell24(d)
  const mi = d.markets.findIndex((m) => m.symbol === sym)
  if (mi < 0) throw new Error(`Unknown market ${sym}`)
  const move = Number(movePct) / 100
  if (!(move > -1 && move < 1)) throw new Error('Move must be a percent between -100 and 100')

  let c = await closureState(b)
  if (c.phase !== 'Open') throw new Error(`Closure #${c.id} is ${c.phase}. Run "npm run keeper" first.`)

  const [cap, maxAge, settleDelay, window] = await Promise.all(['capBps', 'maxPriceAge', 'settleDelay', 'finalizeWindow'].map((f) => b.read(f)))
  await send(w, { address: b.address, abi: b.abi, functionName: 'setParams', args: [cap, maxAge, SETTLE_SEC, window, false] })
  try {
    const now = await chainNow()
    const closesAt = Math.floor(now / 1000) + Number(leadSec)
    await send(w, { address: b.address, abi: b.abi, functionName: 'rescheduleClosure', args: [BigInt(closesAt), BigInt(closesAt + WEEKEND_SEC)] })
    c = await closureState(b)
    log(`closure #${c.id} now closes in ${leadSec}s. Buy cover in the app now.`)

    await sleepUntil(c.closesAt)
    await send(w, { address: b.address, abi: b.abi, functionName: 'lock', args: [await roundsAt(d, c.closesAt)] })
    const ref = await b.read('refPrice', [c.id, BigInt(mi)])
    log(`locked. ${sym} closed at $${Number(ref) / 1e8}`)

    await sleepUntil(c.settlesAt)
    // Post the open price as of settlesAt, the moment finalize reads, right before finalizing.
    const open = (ref * BigInt(Math.round((1 + move) * 1e6))) / 1_000_000n
    await send(w, { address: d.markets[mi].feed, abi: MOCK_FEED_ABI(), functionName: 'setAnswerAt', args: [open, BigInt(c.settlesAt / 1000)] })
    await send(w, { address: b.address, abi: b.abi, functionName: 'finalize', args: [await roundsAt(d, c.settlesAt)] })
    const after = await closureState(b)
    log(`${sym} opened at $${Number(open) / 1e8} (${movePct}%). Pool owes ${Number(after.owed) / 1e6} USDC`)
    log(`paid ${await settleAll(w, b, c.id)} policies`)
  } finally {
    await send(w, { address: b.address, abi: b.abi, functionName: 'setParams', args: [cap, maxAge, settleDelay, window, false] })
  }
  log('done. Run "npm run keeper" to schedule the real closure and restore mainnet prices.')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
