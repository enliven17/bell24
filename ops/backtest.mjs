// Walk-forward backtest of the pricing agent on daily bars since 2000. Prints a report; --out file.json keeps the rows.
//   npm run backtest                 the report
//   npm run backtest -- --fit        fit the mix (pricing.mjs MIX) on 2000-2012 drops, then the report
//   npm run backtest -- --floor-sweep  the market floor at several multiples of the index (INDEX_FLOOR_MULT)
//   npm run backtest -- --tune-load    the markup (pricing.mjs LOAD) at which every stock hits the target over ten years
// Pricers on the same closures: the live model, the model before calibration, and a plain burn analysis (the
// baseline). Results are split at 2013: the fit uses only the years before, so 2013 onward is out of sample.
import { writeFileSync } from 'node:fs'
import { MARKETS } from './lib/config.mjs'
import { historyBars } from './lib/data.mjs'
import { DEMAND, TARGET_LOSS_RATIO, fitMix, tuneLoad, walkForward, floorStats, pool, profit, replay, standardizedDrops, tierStats, triggerStats, yearly } from './lib/backtest.mjs'
import { INDEX, INDEX_FLOOR_MULT, MIX, REFERENCE_TIER, TIERS, weekendGaps } from './lib/pricing.mjs'

const FROM = Date.UTC(2000, 0, 1)
const SPLIT = Date.UTC(2013, 0, 1)
const PRICERS = ['model', 'previous', 'burn']
const TIER_NAMES = TIERS.map((t) => `${t.deductible * 100}-${t.limit * 100}%`)

const pct = (x, d = 0) => (x === null || x === undefined ? 'n/a' : `${(x * 100).toFixed(d)}%`)
const day = (t) => new Date(t).toISOString().slice(0, 10)
const pad = (s, n) => String(s).padStart(n)
const arg = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null)

const indexGaps = weekendGaps(await historyBars(INDEX, Date.UTC(1999, 0, 1)))
console.log(`${INDEX}: ${indexGaps.length} weekends from ${day(indexGaps[0].t)} (the market floor)`)
const all = {}
const gapsOf = {}
for (const m of MARKETS) {
  const bars = await historyBars(m.ticker, FROM)
  const gaps = weekendGaps(bars)
  gapsOf[m.ticker] = gaps
  all[m.ticker] = replay(gaps, { indexGaps, bars })
  console.log(`${m.ticker}: ${all[m.ticker].length} closures from ${day(all[m.ticker][0].t)}`)
}
const part = (pred) => Object.fromEntries(Object.entries(all).map(([s, rows]) => [s, rows.filter(pred)]))
const PERIODS = [
  ['2000-2012, fit period', part((r) => r.t < SPLIT)],
  ['2013-2026, out of sample', part((r) => r.t >= SPLIT)],
]

if (process.argv.includes('--fit')) {
  const z = Object.values(PERIODS[0][1]).flatMap((rows) => standardizedDrops(rows))
  const fit = fitMix(z)
  console.log(`\nFIT on ${z.length} drops before 2013: share ${fit.share}, scale ${fit.scale} (log-likelihood ${fit.ll.toFixed(1)}).`)
  console.log(`pricing.mjs MIX is share ${MIX.share}, scale ${MIX.scale}. Set it to the fit and rerun to see the result.`)
}

if (process.argv.includes('--floor-sweep')) {
  const multiples = [1, 1.5, 2, 2.5, 3]
  const pricers = Object.fromEntries(multiples.map((x) => [`x${x}`, { mix: MIX, marketFloor: true, floorScale: x / INDEX_FLOOR_MULT }]))
  const swept = Object.fromEntries(Object.entries(gapsOf).map(([s, g]) => [s, replay(g, { indexGaps, pricers })]))
  for (const [label, pred] of [['2000-2012', (r) => r.t < SPLIT], ['2013-2026', (r) => r.t >= SPLIT]]) {
    console.log(`\nFLOOR SWEEP ${label}, 5-15% tier. Per stock: loss ratio overall | on floor-priced closures (share of closures).`)
    for (const x of multiples) {
      const p = `x${x}`
      const cells = Object.entries(swept).map(([sym, rows]) => {
        const r = rows.filter(pred)
        if (!r.length) return `${sym} -`
        const f = floorStats(r, p, REFERENCE_TIER)
        return `${sym} ${pad(pct(tierStats(r, p)[REFERENCE_TIER].lossRatio), 4)} |${pad(pct(f.lossRatio), 5)} (${pct(f.closures / r.length)})`
      })
      const z = Object.values(swept).map((rows) => rows.filter(pred)).filter((r) => r.length).map((r) => triggerStats(r, p)[1].z.toFixed(1))
      console.log(`  ${`${x}x ${INDEX}`.padEnd(9)}${x === INDEX_FLOOR_MULT ? '*' : ' '} ${cells.join('   ')}   z(>5%) ${z.join(' ')}`)
    }
  }
  console.log(`  * INDEX_FLOOR_MULT in pricing.mjs`)
}

const NOW = Date.now()
const YEARS = [2, 5, 10]
const TUNE_DEMAND = 'more when volatile'
if (process.argv.includes('--tune-load')) {
  const tenYears = (rows) => rows.filter((r) => r.t >= NOW - 10 * 365.25 * 86_400_000)
  console.log(`\nTUNE LOAD: the markup at which each stock makes the target over the last ten years`)
  for (const [name, demand] of Object.entries(DEMAND)) {
    const each = Object.entries(all).map(([s, rows]) => [s, tuneLoad(tenYears(rows), demand)])
    const need = Math.max(...each.map(([, l]) => l))
    console.log(`  ${name.padEnd(20)} ${each.map(([s, l]) => `${s} ${l.toFixed(2)}`).join('  ')}   all: ${need.toFixed(2)}${name === TUNE_DEMAND ? '   <- LOAD in pricing.mjs' : ''}`)
  }
}
function profitTable(byStock, pricer, title) {
  console.log(`\n${title}`)
  console.log(`${''.padEnd(20)}${Object.keys(byStock).flatMap((s) => YEARS.map((y) => pad(`${s} ${y}y`, 10))).join('')}${YEARS.map((y) => pad(`ALL ${y}y`, 9)).join('')}`)
  const since = (rows, y) => rows.filter((r) => r.t >= NOW - y * 365.25 * 86_400_000)
  for (const [name, demand] of Object.entries(DEMAND)) {
    const cells = Object.values(byStock).flatMap((rows) => YEARS.map((y) => pad(pct(profit(since(rows, y), pricer, demand)), 10)))
    const pooled = YEARS.map((y) => pad(pct(profit(since(Object.values(byStock).flat(), y), pricer, demand)), 9))
    console.log(`${name.padEnd(20)}${cells.join('')}${pooled.join('')}`)
  }
}
const target = `Target ${pct(1 - TARGET_LOSS_RATIO)}; below 0 loses money.`
profitTable(all, 'model', `PROFIT RATIO by who buys, at today's markup (tuned on these same ten years). (premiums - payouts) / premiums, all tiers. ${target}`)
const wf = walkForward(all, DEMAND[TUNE_DEMAND], { now: NOW })
profitTable(wf.rows, 'wf', `PROFIT RATIO, WALK-FORWARD: each year priced with the markup tuned on the ten years before it only. Out of sample. ${target}`)
console.log(`  markup used, oldest year first: ${wf.loads.map((l) => l.load.toFixed(2)).join(' ')}`)

for (const [name, byStock] of PERIODS) {
  console.log(`\n=== ${name} ===`)
  console.log(`LOSS RATIO by tier (payouts / premiums). Correct pricing lands near ${pct(TARGET_LOSS_RATIO)}; above 100% loses money.`)
  console.log(`${''.padEnd(16)}${TIER_NAMES.map((n) => pad(n, 7)).join('')}`)
  for (const [sym, rows] of Object.entries(byStock)) {
    if (!rows.length) continue
    for (const p of PRICERS) console.log(`${`${sym} ${p}`.padEnd(16)}${tierStats(rows, p).map((x) => pad(pct(x.lossRatio), 7)).join('')}`)
  }
  console.log('TAIL CALIBRATION: closures past each deductible, actual vs forecast (|z| > 2 = off).')
  for (const p of ['model', 'previous']) {
    for (const [sym, rows] of Object.entries(byStock)) {
      if (!rows.length) continue
      const t = triggerStats(rows, p)
      console.log(`${`${sym} ${p}`.padEnd(16)}${t.map((x) => `>${x.deductible * 100}%: ${pad(x.hits.toFixed(1), 5)} vs ${pad(x.expected.toFixed(1), 5)} (z ${x.z >= 0 ? '+' : ''}${x.z.toFixed(1)})`).join('   ')}`)
    }
  }
}

console.log('\n=== Whole period ===')
console.log('THE FLOOR: closures priced at the floor (model: the market floor; previous: the fixed 0.8%), 5-15% tier.')
for (const [sym, rows] of Object.entries(all)) {
  for (const p of ['model', 'previous']) {
    const f = floorStats(rows, p, REFERENCE_TIER)
    const w = f.worst ? `; worst ${pct(f.worst.gap, 1)} on ${day(f.worst.t)}, charged ${f.worst[p].rates[REFERENCE_TIER]} ppm, paid ${Math.round(f.worst.pay[REFERENCE_TIER] * 1e6)} ppm` : ''
    console.log(`${`${sym} ${p}`.padEnd(16)}${pad(f.closures, 4)} closures (${pad(pct(f.closures / rows.length), 3)}), loss ratio ${pad(pct(f.lossRatio), 4)}${w}`)
  }
}

console.log('WORST YEARS, 5-15% tier:')
for (const [sym, rows] of Object.entries(all)) {
  for (const p of ['model', 'previous']) {
    const y = yearly(rows, p, REFERENCE_TIER).sort((a, b) => b.lossRatio - a.lossRatio).slice(0, 3)
    console.log(`${`${sym} ${p}`.padEnd(16)}${y.map((a) => `${a.year}: ${pad(pct(a.lossRatio), 4)}`).join('   ')}`)
  }
}

console.log('THE SHARED POOL: all four stocks covered, pool sized to the 20% cap. $1 over the period and the deepest fall.')
for (const k of [0, REFERENCE_TIER, 8]) {
  for (const p of PRICERS) {
    const r = pool(all, p, k)
    console.log(`  ${TIER_NAMES[k].padEnd(7)} ${p.padEnd(9)} $1 -> $${r.growth.toFixed(2).padStart(7)}, max drawdown ${pct(r.maxDrawdown, 1)}`)
  }
}
console.log('Worst closures for the pool (model, 5-15%):')
for (const c of pool(all, 'model', REFERENCE_TIER).closures.sort((a, b) => a.result - b.result).slice(0, 6)) {
  console.log(`  ${c.day}  pool ${pct(c.result, 1).padStart(6)}   ${Object.entries(c.gaps).map(([s, x]) => `${s} ${pct(x, 1)}`).join(', ')}`)
}

const out = arg('--out')
if (out) {
  writeFileSync(out, JSON.stringify(all))
  console.log(`\nrows written to ${out}`)
}
