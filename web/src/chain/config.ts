import type { Chain } from 'viem'
import { createConfig, http } from 'wagmi'
import { getPublicClient } from 'wagmi/actions'
import { base, baseSepolia, foundry } from 'wagmi/chains'
import { baseAccount, injected } from 'wagmi/connectors'
import deployment from './deployment.json'

export type Address = `0x${string}`
export type Market = { symbol: string; name: string; ticker: string; token: Address; feed: Address; mainnetToken: Address; mainnetFeed: Address }
export type Deployment = {
  network: string
  chainId: number
  testnet: boolean
  deployBlock: number
  owner: Address
  bell24: Address
  usdc: Address
  markets: Market[]
}

export const D = deployment as Deployment

const CHAINS = { [base.id]: base, [baseSepolia.id]: baseSepolia, [foundry.id]: foundry } as const
export const chain: Chain = CHAINS[D.chainId as keyof typeof CHAINS] ?? baseSepolia

export const explorer = chain.blockExplorers?.default.url
export const txUrl = (hash: string) => (explorer ? `${explorer}/tx/${hash}` : undefined)
export const addressUrl = (a: string) => (explorer ? `${explorer}/address/${a}` : undefined)

export const wagmiConfig = createConfig({
  chains: [chain] as [Chain],
  connectors: [
    baseAccount({ appName: 'bell24', appLogoUrl: `${location.origin}/favicon.svg` }),
    injected({ shimDisconnect: true }),
  ],
  // batch: one HTTP request carries every read of a refresh.
  transports: { [chain.id]: http(import.meta.env.VITE_RPC_URL || undefined, { batch: true }) },
})

declare module 'wagmi' {
  interface Register {
    config: typeof wagmiConfig
  }
}

/** The read client for the deployment chain. */
export function pub() {
  const c = getPublicClient(wagmiConfig, { chainId: chain.id })
  if (!c) throw new Error(`No client for chain ${chain.id}`)
  return c
}
