// Deploy bell24. On Base Sepolia it also deploys test USDC, test stock tokens with a faucet, and mock
// Chainlink feeds that the keeper mirrors from the real Base mainnet feeds. Then it seeds the vault and
// runs the first keeper pass, which schedules the next closure and prices it.
import { MAINNET_USDC, MARKETS, NETWORK, artifact, log, net, publicClient, saveDeployment, wallet } from './lib/config.mjs'
import { bell24, deployContract, mainnetPrice, send } from './lib/chain.mjs'
import { tick } from './keeper.mjs'
import { exportAbi } from './export-abi.mjs'

const SEED_USDC = 50_000n * 10n ** 6n
const FAUCET_USDC = 10_000n * 10n ** 6n
const FAUCET_USD_OF_STOCK = 5_000n // each stock faucet hands out about this much

async function main() {
  if (!net.testnet && process.env.ALLOW_MAINNET !== '1') throw new Error('Refusing to deploy to mainnet without ALLOW_MAINNET=1')
  const w = wallet()
  const me = w.account.address
  const eth = await publicClient.getBalance({ address: me })
  log(`deploying to ${NETWORK} from ${me}, balance ${Number(eth) / 1e18} ETH`)
  if (eth === 0n) throw new Error(`Fund ${me} with ${NETWORK} ETH first`)

  const token = artifact('Mocks.sol', 'FaucetToken')
  const feedArt = artifact('Mocks.sol', 'MockFeed')
  const core = artifact('Bell24.sol', 'Bell24')

  let usdc = MAINNET_USDC
  let firstBlock
  const markets = []
  if (net.testnet) {
    const u = await deployContract(w, token, ['USD Coin (bell24 test)', 'USDC', 6, FAUCET_USDC])
    usdc = u.address
    firstBlock = u.block
    log(`USDC ${usdc}`)
    for (const m of MARKETS) {
      const { answer } = await mainnetPrice(m.feed)
      const faucetAmount = (FAUCET_USD_OF_STOCK * 10n ** 16n) / answer // 8-decimal tokens worth ~$5,000
      const t = await deployContract(w, token, [`${m.name} (bell24 test)`, m.symbol, 8, faucetAmount])
      const f = await deployContract(w, feedArt, [`${m.symbol} / USD`, answer, me])
      markets.push({ ...m, token: t.address, feed: f.address, mainnetToken: m.token, mainnetFeed: m.feed })
      log(`${m.symbol} token ${t.address} feed ${f.address} at $${Number(answer) / 1e8}`)
    }
  } else {
    for (const m of MARKETS) markets.push({ ...m, mainnetToken: m.token, mainnetFeed: m.feed })
  }

  const b = await deployContract(w, core, [usdc, me, me, me])
  firstBlock ??= b.block
  log(`Bell24 ${b.address}`)
  for (const m of markets) {
    await send(w, { address: b.address, abi: core.abi, functionName: 'addMarket', args: [m.token, m.feed, m.symbol] })
  }

  const d = {
    network: NETWORK,
    chainId: net.chain.id,
    testnet: net.testnet,
    deployBlock: Number(firstBlock),
    owner: me,
    bell24: b.address,
    usdc,
    markets: markets.map(({ symbol, name, ticker, token: t, feed, mainnetToken, mainnetFeed }) => ({ symbol, name, ticker, token: t, feed, mainnetToken, mainnetFeed })),
  }
  saveDeployment(d)
  exportAbi()
  log('wrote contracts/deployments and web/src/chain/deployment.json')

  if (net.testnet) {
    for (let i = 0n; i * FAUCET_USDC < SEED_USDC; i++) await send(w, { address: usdc, abi: token.abi, functionName: 'faucet' })
    await send(w, { address: usdc, abi: token.abi, functionName: 'approve', args: [b.address, SEED_USDC] })
    await send(w, { address: b.address, abi: core.abi, functionName: 'deposit', args: [SEED_USDC, me] })
    log(`seeded the vault with ${Number(SEED_USDC) / 1e6} USDC`)
  }

  await tick()
  const pool = await bell24(d).read('totalAssets')
  log(`done. Pool ${Number(pool) / 1e6} USDC`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
