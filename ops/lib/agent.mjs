// The pricing agent: scores each stock for the coming closure, sets the rate the contract charges,
// and writes the Friday risk note. Numbers come from the model in pricing.mjs; Claude only writes the words.
import Anthropic from '@anthropic-ai/sdk'
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod'
import { z } from 'zod'
import { dailyBars, earningsInClosure } from './data.mjs'
import { drivers, level, priceMarket, templateNote, weekendGaps } from './pricing.mjs'
import { log } from './config.mjs'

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
 * Price every market for the closure from `closeDay` to `openDay`.
 * Returns the arrays `setRates` takes and the note as a JSON string.
 */
export async function runAgent(markets, { closureId, closeDay, openDay }) {
  let earnings = {}
  try {
    earnings = await earningsInClosure(closeDay, openDay, markets.map((m) => m.ticker))
  } catch (e) {
    log('agent: earnings calendar unavailable:', e.message)
  }

  const priced = {}
  for (const m of markets) {
    let gaps = []
    try {
      gaps = weekendGaps(await dailyBars(m.ticker))
    } catch (e) {
      log(`agent: no history for ${m.ticker} (${e.message}), pricing it as a volatile stock`)
      gaps = Array.from({ length: 8 }, (_, i) => ({ t: i, gap: (i % 2 ? 1 : -1) * 0.04 }))
    }
    const p = priceMarket({ gaps, earnings: earnings[m.ticker] ?? null })
    priced[m.symbol] = { ...p, drivers: drivers(p, earnings[m.ticker]) }
  }

  const top = Math.max(...Object.values(priced).map((p) => p.score))
  const facts = Object.fromEntries(
    Object.entries(priced).map(([s, p]) => [s, { score: p.score, premiumMultiplier: p.mult, drivers: p.drivers }]),
  )
  const written = await claudeNote(facts)
  const words = written ?? templateNote(priced)
  const note = {
    v: 1,
    at: new Date().toISOString(),
    closure: closureId,
    level: level(top),
    headline: words.headline.slice(0, 140),
    body: words.body.slice(0, 600),
    writer: written ? AGENT_MODEL : 'template',
    inputs: ['Weekend gaps, last 52 closures (Yahoo Finance)', 'Earnings calendar (Nasdaq)', 'Chainlink NAV feeds on Base'],
    markets: Object.fromEntries(
      Object.entries(priced).map(([s, p]) => [s, { score: p.score, level: p.level, mult: p.mult, rate: p.rate, sigma: p.sigma, drivers: p.drivers, gaps: p.gaps }]),
    ),
  }
  return {
    rates: markets.map((m) => priced[m.symbol].rate),
    scores: markets.map((m) => priced[m.symbol].score),
    note: JSON.stringify(note),
    summary: markets.map((m) => `${m.symbol} ${priced[m.symbol].score}/${priced[m.symbol].rate}ppm`).join(', '),
  }
}
