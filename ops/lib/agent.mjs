// The pricing agent: scores each stock for the coming closure, sets the rate the contract charges,
// and writes the Friday risk note. Numbers come from the model in pricing.mjs; Claude only writes the words.
import Anthropic from '@anthropic-ai/sdk'
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod'
import { z } from 'zod'
import { checkAgainstFeed, dailyBars, earningsInClosure } from './data.mjs'
import { feedHistory } from './chain.mjs'
import { INDEX, INDEX_WEEKENDS, MIN_WEEKENDS, drivers, level, marketFloor, priceMarket, stressSeries, templateNote, weekendGaps } from './pricing.mjs'
import { log, mainnetClient } from './config.mjs'

export const AGENT_MODEL = 'claude-opus-5-5'

const NoteSchema = z.object({
  headline: z.string().describe('One sentence, under 70 characters, naming the riskiest stock and its premium multiplier.'),
  body: z.string().describe('Two or three plain sentences: why it is risky, and which stocks stay near normal.'),
})

async function claudeNote(facts) {
  if (!process.env.ANTHROPIC_API_KEY) return null
  try {
    const client = new Anthropic()
    const res = await client.beta.messages.parse({
      model: AGENT_MODEL,
      max_tokens: 2000,
      output_config: { effort: 'low', format: betaZodOutputFormat(NoteSchema) },
      // Server-side fallback: if the model declines, the API reruns the request on a fallback model.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system:
        'You write the Friday risk note for bell24, which sells cover against the price gap of stock tokens between the Friday close and the Monday open. ' +
        'Use only the numbers given. Do not predict prices or give advice. Call it cover, never insurance. Plain words, no hype.',
      messages: [{ role: 'user', content: `This closure's pricing, as JSON:\n${JSON.stringify(facts)}` }],
    })
    if (res.stop_reason === 'refusal' || !res.parsed_output) return null
    return res.parsed_output
  } catch (e) {
    log('agent: Claude note failed, using the template:', e.message)
    return null
  }
}

/**
 * Price every market for the closure from `closeDay` to `openDay`. Fails closed: a market whose history cannot be
 * read and checked, or every market when the earnings calendar cannot be read, comes back as `null` with a reason in
 * `unavailable`, never at a guessed price. The keeper keeps the rates already posted for those markets (none, before
 * the first good read) and retries on its next pass.
 */
export async function runAgent(markets, { closureId, closeDay, openDay, writeNote = true }) {
  const unavailable = {}
  let earnings = {}
  try {
    const calendar = await earningsInClosure(closeDay, openDay, markets.map((m) => m.ticker))
    if (calendar.errors.length) log(`agent: earnings calendar from ${calendar.source} (${calendar.errors.join('; ')})`)
    earnings = calendar.earnings
  } catch (e) {
    log('agent: earnings calendar unavailable:', e.message)
    for (const m of markets) unavailable[m.symbol] = 'Earnings calendar unavailable'
  }

  // The market floor needs five years of index weekends. Without them no stock can be priced safely.
  let floor = null
  try {
    const index = await dailyBars(INDEX, Date.now(), 10)
    if (index.errors.length) log(`agent: ${INDEX} from ${index.source} (${index.errors.join('; ')})`)
    const indexGaps = weekendGaps(index.bars)
    if (indexGaps.length < INDEX_WEEKENDS) throw new Error(`only ${indexGaps.length} weekends of history`)
    floor = marketFloor(indexGaps)
  } catch (e) {
    log(`agent: no checked history for ${INDEX}: ${e.message}`)
    for (const m of markets) unavailable[m.symbol] ??= 'Market index unavailable'
  }

  const priced = {}
  for (const m of markets) {
    if (unavailable[m.symbol]) continue
    try {
      const history = await dailyBars(m.ticker)
      if (history.errors.length) log(`agent: ${m.ticker} from ${history.source} (${history.errors.join('; ')})`)
      let bars = history.bars
      // Yahoo's prints are checked against the feed the contract settles on; a bad one is replaced, not priced.
      try {
        const checked = checkAgainstFeed(bars, await feedHistory(mainnetClient, m.feed, Date.now() - 400 * 86_400_000))
        bars = checked.bars
        for (const f of checked.fixed) log(`agent: ${m.ticker} ${f.day} ${f.field} ${f.yahoo} replaced by the feed's ${f.feed}`)
      } catch (e) {
        log(`agent: could not check ${m.ticker} against its feed, pricing on Yahoo alone: ${e.message}`)
      }
      const gaps = weekendGaps(bars)
      if (gaps.length < MIN_WEEKENDS) throw new Error(`only ${gaps.length} weekends of history`)
      const stress = stressSeries(bars).at(-1)
      if (!stress || !Number.isFinite(stress.ratio)) throw new Error('not enough daily bars to measure stress')
      const p = priceMarket({ gaps, earnings: earnings[m.ticker] ?? null, floor, stress: stress.ratio, dailyVol: stress.vol })
      priced[m.symbol] = { ...p, drivers: drivers(p, earnings[m.ticker]) }
    } catch (e) {
      log(`agent: no checked history for ${m.ticker}: ${e.message}`)
      unavailable[m.symbol] = 'Price history unavailable'
    }
  }

  const degraded = Object.keys(unavailable).length > 0
  const summary = markets
    .map((m) => (priced[m.symbol] ? `${m.symbol} ${priced[m.symbol].score}/${priced[m.symbol].rate}ppm` : `${m.symbol} unavailable`))
    .join(', ')
  if (!Object.keys(priced).length) return { rates: markets.map(() => null), scores: markets.map(() => null), note: null, summary, degraded }

  const top = Math.max(...Object.values(priced).map((p) => p.score))
  const facts = Object.fromEntries(
    Object.entries(priced).map(([s, p]) => [s, { score: p.score, premiumMultiplier: p.mult, drivers: p.drivers }]),
  )
  // A degraded pass is retried every keeper tick until the data is back: the template keeps those retries free.
  const written = writeNote && !degraded ? await claudeNote(facts) : null
  const words = written ?? templateNote(priced)
  const note = {
    v: 2,
    at: new Date().toISOString(),
    closure: closureId,
    level: level(top),
    headline: words.headline.slice(0, 140),
    body: words.body.slice(0, 600),
    writer: written ? AGENT_MODEL : 'template',
    inputs: ['Weekend gaps, last 52 closures (Yahoo Finance, Nasdaq as fallback)', `${INDEX} weekend gaps, last five years (market floor)`, 'Earnings calendar (Nasdaq, Yahoo Finance as fallback)', 'Chainlink NAV feeds on Base'],
    markets: Object.fromEntries(
      Object.entries(priced).map(([s, p]) => [s, { score: p.score, level: p.level, mult: p.mult, rate: p.rate, sigma: p.sigma, drivers: p.drivers, gaps: p.gaps }]),
    ),
    ...(degraded ? { degraded: true, unavailable } : {}),
  }
  return {
    rates: markets.map((m) => priced[m.symbol]?.rates ?? null),
    scores: markets.map((m) => priced[m.symbol]?.score ?? null),
    note: JSON.stringify(note),
    summary,
    degraded,
  }
}
