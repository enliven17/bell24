// One keeper pass. Safe to run as often as you like: every step checks the chain first.
// GitHub Actions runs it every 15 minutes (.github/workflows/keeper.yml).
import { pathToFileURL } from 'node:url'
import { MARKETS, log, loadDeployment, net, wallet } from './lib/config.mjs'
import { MOCK_FEED_ABI, bell24, chainNow, closureState, feedPrice, mainnetPrice, send, settleAll } from './lib/chain.mjs'
import { runAgent } from './lib/agent.mjs'
import { COVERED_YEARS, fmtNy, nextClosure, nyDate, nyTime } from './lib/time.mjs'

const AUTOPILOT_LEAD = 4 * 3600_000 // renew in the last four hours before the close
const MIRROR_MOVE = 0.0005 // push a new mirrored price once it moves 0.05%
const MIRROR_AGE = 6 * 3600_000 // or once the mirror is six hours old

/** Testnet only: copy the real Base mainnet Chainlink price into each mock feed. */
async function mirror(w, d, { force = false } = {}) {
  if (!net.testnet) return
  const now = await chainNow()
  for (const m of d.markets) {
    const real = await mainnetPrice(m.mainnetFeed)
    const mock = await feedPrice(m.feed)
    const moved = Math.abs(Number(real.answer - mock.answer)) / Number(mock.answer)
    if (!force && moved < MIRROR_MOVE && now - mock.updatedAt < MIRROR_AGE) continue
    log(`mirror ${m.symbol} ${Number(real.answer) / 1e8}`)
    await send(w, { address: m.feed, abi: MOCK_FEED_ABI(), functionName: 'setAnswer', args: [real.answer] })
  }
}

async function priceClosure(w, b, d, c) {
  const markets = d.markets.map((m) => MARKETS.find((x) => x.symbol === m.symbol) ?? m)
  const r = await runAgent(markets, { closureId: Number(c.id), closeDay: nyDate(c.closesAt), openDay: nyDate(c.opensAt) })
  log(`agent: ${r.summary}`)
  await send(w, { address: b.address, abi: b.abi, functionName: 'setRates', args: [c.id, r.rates, r.scores, r.note] })
}

/** Rates are missing, or the Friday-noon refresh has not run yet. */
async function needsPricing(b, c, now) {
  const note = await b.read('noteOf', [c.id])
  if (!note) return true
  let at = 0
  try {
    at = Date.parse(JSON.parse(note).at)
  } catch {
    return true
  }
  const noon = nyTime(nyDate(c.closesAt), 12, 0)
  return now >= noon && at < noon
}

async function renewAutopilots(w, b, d, c) {
  const holders = await b.read('autopilotHolders')
  for (const h of holders) {
    for (let m = 0; m < d.markets.length; m++) {
      const a = await b.read('autopilotOf', [h, BigInt(m)])
      if (!a[3]) continue
      if ((await b.read('policyFor', [c.id, h, BigInt(m)])) !== 0n) continue
      try {
        await send(w, { address: b.address, abi: b.abi, functionName: 'renew', args: [h, BigInt(m)] })
        log(`autopilot renewed ${h} ${d.markets[m].symbol}`)
      } catch (e) {
        // No allowance, no holdings, budget spent: the holder's choice, not a keeper failure.
        log(`autopilot skipped ${h} ${d.markets[m].symbol}: ${e.shortMessage ?? e.message}`)
      }
    }
  }
}

/** One idempotent pass. `d` defaults to the deployment on disk; Convex passes it in. */
export async function tick(d = loadDeployment()) {
  const w = wallet(process.env.KEEPER_KEY ? 'KEEPER_KEY' : 'DEPLOYER_KEY')
  const b = bell24(d)
  const now = await chainNow()
  if (!COVERED_YEARS.includes(new Date(now).getUTCFullYear())) log('WARNING: the holiday calendar in lib/time.mjs does not cover this year')
  let c = await closureState(b)
  log(`closure #${c.id} ${c.phase}`)

  if (c.phase === 'None' || c.phase === 'Finalized' || c.phase === 'Voided') {
    if (c.id > 0n) log(`settled ${await settleAll(w, b, c.id)} leftover policies`)
    await mirror(w, d)
    const next = nextClosure(now)
    log(`scheduling ${fmtNy(next.closesAt)} to ${fmtNy(next.opensAt)}`)
    await send(w, { address: b.address, abi: b.abi, functionName: 'scheduleClosure', args: [BigInt(next.closesAt / 1000), BigInt(next.opensAt / 1000)] })
    c = await closureState(b)
  }

  if (c.phase === 'Open' && now < c.closesAt) {
    await mirror(w, d)
    if (await needsPricing(b, c, now)) await priceClosure(w, b, d, c)
    if (now >= c.closesAt - AUTOPILOT_LEAD) await renewAutopilots(w, b, d, c)
    return
  }

  if (c.phase === 'Open' && now >= c.closesAt) {
    await mirror(w, d, { force: true }) // the mainnet feed holds Friday's close all weekend
    await send(w, { address: b.address, abi: b.abi, functionName: 'lock' })
    log(`closure #${c.id} ${(await closureState(b)).phase}`)
    return
  }

  if (c.phase === 'Locked' && now >= c.settlesAt) {
    await mirror(w, d, { force: true })
    await send(w, { address: b.address, abi: b.abi, functionName: 'finalize' })
    const after = await closureState(b)
    log(`closure #${c.id} ${after.phase}, owed ${Number(after.owed) / 1e6} USDC`)
    log(`settled ${await settleAll(w, b, c.id)} policies`)
    return
  }

  log(`nothing to do until ${fmtNy(c.phase === 'Locked' ? c.settlesAt : c.closesAt)}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  tick().catch((e) => {
    console.error(e)
    process.exit(1)
  })
}
