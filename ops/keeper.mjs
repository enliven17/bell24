// One keeper pass. Safe to run as often as you like: every step checks the chain first.
// A Convex cron runs it every 15 minutes (convex/crons.js).
import { pathToFileURL } from 'node:url'
import { MARKETS, log, loadDeployment, net, wallet } from './lib/config.mjs'
import { MOCK_FEED_ABI, bell24, chainNow, closureState, feedPrice, mainnetPrice, mainnetPriceAt, roundsAt, send, settleAll } from './lib/chain.mjs'
import { runAgent } from './lib/agent.mjs'
import { mergeRates } from './lib/pricing.mjs'
import { COVERED_YEARS, fmtNy, nextClosure, nyDate, nyTime } from './lib/time.mjs'

const AUTOPILOT_LEAD = 4 * 3600_000 // renew in the last four hours before the close
const MIRROR_MOVE = 0.0005 // push a new mirrored price once it moves 0.05%
const MIRROR_AGE = 6 * 3600_000 // or once the mirror is six hours old

/** Testnet only: copy the real Base mainnet Chainlink price into each mock feed. */
async function mirror(w, d) {
  if (!net.testnet) return
  const now = await chainNow()
  for (const m of d.markets) {
    const real = await mainnetPrice(m.mainnetFeed)
    const mock = await feedPrice(m.feed)
    const moved = Math.abs(Number(real.answer - mock.answer)) / Number(mock.answer)
    if (moved < MIRROR_MOVE && now - mock.updatedAt < MIRROR_AGE) continue
    log(`mirror ${m.symbol} ${Number(real.answer) / 1e8}`)
    await send(w, { address: m.feed, abi: MOCK_FEED_ABI(), functionName: 'setAnswer', args: [real.answer] })
  }
}

/**
 * Testnet only: give each mock feed the real mainnet answer as of `atMs` (the bell, or settlement), timestamped at
 * that moment, so its round history matches what the real feed's says. Skipped where the mock already has a later round.
 */
async function mirrorAt(w, d, atMs) {
  if (!net.testnet) return
  for (const m of d.markets) {
    const mock = await feedPrice(m.feed)
    if (mock.updatedAt > atMs) continue
    const real = await mainnetPriceAt(m.mainnetFeed, atMs)
    if (real === mock.answer) continue
    log(`mirror ${m.symbol} ${Number(real) / 1e8} as of ${fmtNy(atMs)}`)
    await send(w, { address: m.feed, abi: MOCK_FEED_ABI(), functionName: 'setAnswerAt', args: [real, BigInt(Math.floor(atMs / 1000))] })
  }
}

/** The round ids lock or finalize need. If they cannot be found, zeros: the call then voids once its deadline passes. */
async function hints(d, atMs) {
  try {
    return await roundsAt(d, atMs)
  } catch (e) {
    log(`WARNING: no feed round for ${fmtNy(atMs)}: ${e.message}`)
    return d.markets.map(() => 0n)
  }
}

async function priceClosure(w, b, d, c) {
  const markets = d.markets.map((m) => MARKETS.find((x) => x.symbol === m.symbol) ?? m)
  const r = await runAgent(markets, { closureId: Number(c.id), closeDay: nyDate(c.closesAt), openDay: nyDate(c.opensAt) })
  log(`agent: ${r.summary}`)
  if (!r.note) return log('agent: nothing priced, sales stay as they are until the data is back')
  const live = await Promise.all(d.markets.map((_, i) => b.read('ratesOf', [c.id, BigInt(i)])))
  const liveScores = await Promise.all(d.markets.map((_, i) => b.read('scoreOf', [c.id, BigInt(i)])))
  const rates = mergeRates(r.rates, live).flat()
  const scores = r.scores.map((s, i) => s ?? Number(liveScores[i]))
  await send(w, { address: b.address, abi: b.abi, functionName: 'setRates', args: [c.id, rates, scores, r.note] })
}

/** Rates are missing, some market lacked data last time, or the Friday-noon refresh has not run yet. */
async function needsPricing(b, c, now) {
  const note = await b.read('noteOf', [c.id])
  if (!note) return true
  let at = 0
  try {
    const n = JSON.parse(note)
    if (n.degraded) return true
    at = Date.parse(n.at)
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
    // The feed keeps moving after the bell, so lock names the round live at the close, not the latest one.
    await mirrorAt(w, d, c.closesAt)
    await send(w, { address: b.address, abi: b.abi, functionName: 'lock', args: [await hints(d, c.closesAt)] })
    log(`closure #${c.id} ${(await closureState(b)).phase}`)
    return
  }

  if (c.phase === 'Locked' && now >= c.settlesAt) {
    await mirrorAt(w, d, c.settlesAt)
    await send(w, { address: b.address, abi: b.abi, functionName: 'finalize', args: [await hints(d, c.settlesAt)] })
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
