// Print where the protocol stands.
import { loadDeployment, NETWORK } from './lib/config.mjs'
import { bell24, chainNow, closureState, feedPrice } from './lib/chain.mjs'
import { fmtNy } from './lib/time.mjs'

const d = loadDeployment()
const b = bell24(d)
const c = await closureState(b)
const usd = (x) => `$${(Number(x) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 2 })}`
console.log(`${NETWORK} Bell24 ${d.bell24}`)
console.log(`now ${fmtNy(await chainNow())}`)
console.log(`closure #${c.id} ${c.phase}: closes ${fmtNy(c.closesAt)}, opens ${fmtNy(c.opensAt)}, settles ${fmtNy(c.settlesAt)}`)
console.log(`premiums ${usd(c.premiums)}, reserved ${usd(c.reserved)}, owed ${usd(c.owed)}, paid ${usd(c.paid)}`)
console.log(`pool ${usd(await b.read('totalAssets'))}, free ${usd(await b.read('freeAssets'))}, frozen ${await b.read('frozen')}`)
for (let i = 0; i < d.markets.length; i++) {
  const m = d.markets[i]
  const p = await feedPrice(m.feed)
  const rates = (await b.read('ratesOf', [c.id, BigInt(i)])).map(Number)
  const score = await b.read('scoreOf', [c.id, BigInt(i)])
  console.log(`  ${m.symbol.padEnd(7)} $${(Number(p.answer) / 1e8).toFixed(2).padStart(8)}  updated ${fmtNy(p.updatedAt)}  score ${score}  ppm by tier ${rates.join(' ')}`)
}
const note = await b.read('noteOf', [c.id])
if (note) console.log(`note: ${JSON.parse(note).headline}`)
