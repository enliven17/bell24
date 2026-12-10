import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mergeRates } from '../lib/pricing.mjs'

const live = [
  [100n, 200n, 300n],
  [0n, 0n, 0n],
]

test('a fresh price can raise a live rate, never cut it', () => {
  assert.deepEqual(mergeRates([[150, 150, 400], [10, 20, 30]], live)[0], [150, 200, 400])
})

test('a market with no quote yet takes the fresh price', () => {
  assert.deepEqual(mergeRates([[1, 2, 3], [10, 20, 30]], live)[1], [10, 20, 30])
})

test('a fresh 0 withdraws the quote', () => {
  assert.deepEqual(mergeRates([[0, 250, 0], null], live)[0], [0, 250, 0])
})

test('a market the agent could not price keeps what is live', () => {
  assert.deepEqual(mergeRates([null, null], live), [[100, 200, 300], [0, 0, 0]])
})
