import { test } from 'node:test'
import assert from 'node:assert/strict'
import { roundAt } from '../lib/chain.mjs'

/** A fake feed: `times[i]` (seconds) is when round first + i was written. Unknown rounds revert, like Chainlink. */
function fakeFeed(times, { phase = 0n } = {}) {
  const first = (phase << 64n) + 1n
  const latest = first + BigInt(times.length - 1)
  let reads = 0
  const client = {
    async readContract({ functionName, args }) {
      reads++
      const id = functionName === 'latestRoundData' ? latest : args[0]
      if (id < first || id > latest) throw new Error('No data present')
      const at = BigInt(times[Number(id - first)])
      return [id, 100n, at, at, id]
    },
  }
  return { client, first, reads: () => reads }
}

const ms = (s) => s * 1000

test('latest round when nothing came after the time', async () => {
  const f = fakeFeed([10, 20, 30])
  assert.equal(await roundAt(f.client, '0xfeed', ms(35)), f.first + 2n)
  assert.equal(await roundAt(f.client, '0xfeed', ms(30)), f.first + 2n) // updated exactly at t counts
})

test('finds the round live at the time when later rounds exist', async () => {
  const f = fakeFeed([10, 20, 30, 40, 50])
  assert.equal(await roundAt(f.client, '0xfeed', ms(25)), f.first + 1n)
  assert.equal(await roundAt(f.client, '0xfeed', ms(10)), f.first)
  assert.equal(await roundAt(f.client, '0xfeed', ms(49)), f.first + 3n)
})

test('a late keeper over many rounds needs only a few reads', async () => {
  // 5,000 rounds after the bell: a keeper that missed the whole weekend
  const times = [100, ...Array.from({ length: 5000 }, (_, i) => 200 + i)]
  const f = fakeFeed(times, { phase: 3n })
  assert.equal(await roundAt(f.client, '0xfeed', ms(150)), f.first)
  assert.ok(f.reads() < 40, String(f.reads()))
})

test('throws when the phase has no round that old', async () => {
  const f = fakeFeed([50, 60], { phase: 2n })
  await assert.rejects(roundAt(f.client, '0xfeed', ms(40)), /no round at or before/)
})
