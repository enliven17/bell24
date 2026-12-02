'use node'
// The keeper as a Convex action. Internal only: no public function or HTTP route can trigger it,
// so nobody outside can make it spend gas. The cron in crons.js is the only caller.
import { internalAction } from './_generated/server'
import { tick } from '../keeper.mjs'
import deployment from '../../contracts/deployments/base-sepolia.json'

export const tickOnce = internalAction({
  args: {},
  handler: async () => {
    // Only the production deployment holds the key; dev deployments skip quietly.
    if (!process.env.KEEPER_KEY) return console.log('KEEPER_KEY not set, skipping')
    await tick(deployment)
  },
})
