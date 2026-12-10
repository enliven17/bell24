// Dry run of the pricing agent for the next closure: prints every market's rates and the note, sends nothing.
//   npm run agent
import { MARKETS } from './lib/config.mjs'
import { runAgent } from './lib/agent.mjs'
import { TIERS } from './lib/pricing.mjs'
import { fmtNy, nextClosure, nyDate } from './lib/time.mjs'

const next = nextClosure(Date.now())
console.log(`next closure ${fmtNy(next.closesAt)} to ${fmtNy(next.opensAt)}`)
const r = await runAgent(MARKETS, { closureId: 0, closeDay: nyDate(next.closesAt), openDay: nyDate(next.opensAt) })
console.log(r.summary)
const head = TIERS.map((t) => `${t.deductible * 100}-${t.limit * 100}%`.padStart(8)).join('')
console.log(`${'ppm'.padEnd(8)}${head}`)
MARKETS.forEach((m, i) => {
  const rates = r.rates[i]
  console.log(`${m.symbol.padEnd(8)}${rates ? rates.map((x) => String(x || 'no quote').padStart(8)).join('') : '  unavailable'}`)
})
if (r.note) console.log(JSON.parse(r.note))
