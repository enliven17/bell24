import { cronJobs } from 'convex/server'
import { internal } from './_generated/api'

const crons = cronJobs()
// Each tick is idempotent, so a slow or doubled run is harmless.
crons.interval('keeper tick', { minutes: 15 }, internal.keeper.tickOnce)
export default crons
