// Networks, the four stock markets and the clients every ops script shares.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPublicClient, createWalletClient, http } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { base, baseSepolia, foundry } from 'viem/chains'
import ABIS from './abis.json' with { type: 'json' }

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

/**
 * Coinbase stock tokens on Base mainnet and their Chainlink NAV feeds, from
 * https://api.coinbase.com/v1/tokenized-stocks and /v1/tokenized-stocks/nav-feeds (checked 2026-12-02).
 * `ticker` is the underlying listing, used for gap history and the earnings calendar.
 */
export const MARKETS = [
  { symbol: 'NVDAc', name: 'NVIDIA', ticker: 'NVDA', token: '0xb20000000000000000000078ee7ce2fE4908108C', feed: '0x04689a41629776563E6822F76f2e57D148d28513' },
  { symbol: 'AAPLc', name: 'Apple', ticker: 'AAPL', token: '0xb200000000000000000000C2e324d24d7eEcd1fb', feed: '0x787f13dEa48Db0897CbCDD985de77809D837F988' },
  { symbol: 'METAc', name: 'Meta', ticker: 'META', token: '0xb2000000000000000000008bC8786B856E61707C', feed: '0x6526aE6797A76123638b863AeE4dD27Ba4E4b27D' },
  { symbol: 'GOOGLc', name: 'Alphabet', ticker: 'GOOGL', token: '0xb2000000000000000000002D0BA3164cc74f58B7', feed: '0x5bF49E0ffA937CE2FfF033c739aD7C634c4D34F2' },
]

export const MAINNET_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'

const NETWORKS = {
  'base-sepolia': { chain: baseSepolia, rpc: process.env.BASE_SEPOLIA_RPC_URL || 'https://sepolia.base.org', testnet: true },
  base: { chain: base, rpc: process.env.BASE_RPC_URL || 'https://mainnet.base.org', testnet: false },
  // Local end-to-end runs: `anvil --block-time 2`. Mirrors still read real mainnet prices.
  anvil: { chain: foundry, rpc: process.env.ANVIL_RPC_URL || 'http://127.0.0.1:8545', testnet: true },
}

export const NETWORK = process.env.NETWORK || 'base-sepolia'
export const net = NETWORKS[NETWORK]
if (!net) throw new Error(`Unknown NETWORK "${NETWORK}". Use base-sepolia or base.`)

export const publicClient = createPublicClient({ chain: net.chain, transport: http(net.rpc, { retryCount: 3 }) })
/** Base mainnet, read only: the real Chainlink feeds the testnet mirrors. */
export const mainnetClient = createPublicClient({ chain: base, transport: http(NETWORKS.base.rpc, { retryCount: 3 }) })

/** Signer from a key in the environment: DEPLOYER_KEY (owner) by default, KEEPER_KEY for the keeper. */
export function wallet(name = 'DEPLOYER_KEY') {
  const key = process.env[name]
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error(`${name} is missing or malformed. Put it in ops/.env.`)
  const account = privateKeyToAccount(key)
  return { account, client: createWalletClient({ account, chain: net.chain, transport: http(net.rpc, { retryCount: 3 }) }) }
}

export function artifact(file, name) {
  const p = join(ROOT, 'contracts', 'out', file, `${name}.json`)
  if (!existsSync(p)) throw new Error(`Missing ${p}. Run "forge build" in contracts/ first.`)
  const j = JSON.parse(readFileSync(p, 'utf8'))
  return { abi: j.abi, bytecode: j.bytecode.object }
}

const deploymentPath = () => join(ROOT, 'contracts', 'deployments', `${NETWORK}.json`)
export const webDeploymentPath = join(ROOT, 'web', 'src', 'chain', 'deployment.json')

export function loadDeployment() {
  const p = deploymentPath()
  if (!existsSync(p)) throw new Error(`No deployment for ${NETWORK}. Run "npm run deploy" first.`)
  return JSON.parse(readFileSync(p, 'utf8'))
}

export function saveDeployment(d) {
  const json = `${JSON.stringify(d, null, 2)}\n`
  mkdirSync(dirname(deploymentPath()), { recursive: true })
  writeFileSync(deploymentPath(), json)
  mkdirSync(dirname(webDeploymentPath), { recursive: true })
  writeFileSync(webDeploymentPath, json)
}

export const BELL24 = () => ABIS.Bell24
export const MOCK_FEED = () => ABIS.MockFeed
const ROUND = [{ type: 'uint80' }, { type: 'int256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint80' }]
export const FEED_ABI = [
  { type: 'function', name: 'latestRoundData', stateMutability: 'view', inputs: [], outputs: ROUND },
  { type: 'function', name: 'getRoundData', stateMutability: 'view', inputs: [{ type: 'uint80' }], outputs: ROUND },
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
]

export const log = (...a) => console.log(new Date().toISOString(), ...a)
