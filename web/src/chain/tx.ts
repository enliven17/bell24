// Writes: right chain, simulate (so a revert explains itself), send with the builder code, wait for the receipt.
import { BaseError, ContractFunctionRevertedError, UserRejectedRequestError, maxUint256, type Abi } from 'viem'
import { getConnection, getWalletClient, switchChain } from 'wagmi/actions'
import { bell24Abi, faucetTokenAbi } from './abi'
import { DATA_SUFFIX } from './attribution'
import { D, chain, pub, wagmiConfig, type Address } from './config'

const b = { address: D.bell24, abi: bell24Abi as Abi }

const REASONS: Record<string, string> = {
  OverHoldings: 'Cover is capped at what you hold. Lower the amount.',
  OverCapacity: 'The pool is full for this closure. Try a smaller amount.',
  SalesClosed: 'Sales are closed for this closure.',
  PremiumTooHigh: 'The price changed. Review the new quote and try again.',
  NoQuote: 'The agent has not priced this closure yet. Try again in a few minutes.',
  StalePrice: 'The price feed is stale, so cover cannot be sold right now.',
  TooSmall: 'The amount is below the minimum of $10.',
  NotHolder: 'This policy belongs to another wallet.',
  NothingToClaim: 'Nothing to settle on this policy.',
  WrongPhase: 'That cannot be done at this point of the closure.',
  ERC4626ExceededMaxWithdraw: 'That is more than you can withdraw right now.',
  ERC4626ExceededMaxDeposit: 'The vault is frozen while a closure is under way.',
  ERC20InsufficientBalance: 'Your USDC balance is too low.',
  ERC20InsufficientAllowance: 'USDC approval is too low.',
}

/** A sentence a person can act on, for any error a write can throw. */
export function explain(e: unknown): string {
  if (e instanceof BaseError) {
    if (e.walk((x) => x instanceof UserRejectedRequestError)) return 'You cancelled in your wallet.'
    const revert = e.walk((x) => x instanceof ContractFunctionRevertedError)
    if (revert instanceof ContractFunctionRevertedError) {
      const name = revert.data?.errorName
      if (name && REASONS[name]) return REASONS[name]
      if (name) return `The contract refused: ${name}.`
    }
    return e.shortMessage
  }
  return e instanceof Error ? e.message : 'Something went wrong.'
}

async function ensureChain() {
  const c = getConnection(wagmiConfig)
  if (!c.address) throw new Error('Connect a wallet first.')
  if (c.chainId !== chain.id) await switchChain(wagmiConfig, { chainId: chain.id })
  return c.address
}

type Write = { address: Address; abi: Abi; functionName: string; args?: readonly unknown[] }

async function send(call: Write) {
  const account = await ensureChain()
  const reader = pub()
  const wallet = await getWalletClient(wagmiConfig, { chainId: chain.id })
  const { request } = await reader.simulateContract({ ...call, account })
  const hash = await wallet.writeContract({ ...request, dataSuffix: DATA_SUFFIX })
  const receipt = await reader.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw new Error('The transaction reverted.')
  return hash
}

const usdcApprove = (amount: bigint) => send({ address: D.usdc, abi: faucetTokenAbi as Abi, functionName: 'approve', args: [D.bell24, amount] })

/** Approve only when the allowance is short. `keep` is allowance other plans (autopilot) still rely on. */
async function ensureAllowance(allowance: bigint, need: bigint, keep = 0n) {
  if (allowance >= need + keep) return
  await usdcApprove(need + keep)
}

export const tx = {
  async buy(p: { market: number; covered: bigint; tier: number; maxPremium: bigint; allowance: bigint; keep: bigint }) {
    await ensureAllowance(p.allowance, p.maxPremium, p.keep)
    return send({ ...b, functionName: 'buyCover', args: [BigInt(p.market), p.covered, BigInt(p.tier), p.maxPremium] })
  },
  async setAutopilot(p: { market: number; covered: bigint; tier: number; budget: bigint; allowance: bigint; keep: bigint }) {
    // A year of budget, so renewals keep working. The contract still spends at most the monthly budget.
    if (p.budget > 0n) await ensureAllowance(p.allowance, p.budget * 12n, p.keep)
    return send({ ...b, functionName: 'setAutopilot', args: [BigInt(p.market), p.covered, BigInt(p.tier), p.budget] })
  },
  cancel: (policyId: number) => send({ ...b, functionName: 'cancelCover', args: [BigInt(policyId)] }),
  claim: (policyId: number) => send({ ...b, functionName: 'claim', args: [BigInt(policyId)] }),
  async deposit(amount: bigint, allowance: bigint, keep: bigint, receiver: Address) {
    await ensureAllowance(allowance, amount, keep)
    return send({ ...b, functionName: 'deposit', args: [amount, receiver] })
  },
  withdraw: (amount: bigint, owner: Address) => send({ ...b, functionName: 'withdraw', args: [amount, owner, owner] }),
  redeemAll: (shares: bigint, owner: Address) => send({ ...b, functionName: 'redeem', args: [shares, owner, owner] }),
  /** Testnet faucets: test USDC and every test stock token. */
  async faucet(tokens: Address[]) {
    for (const t of [D.usdc, ...tokens]) await send({ address: t, abi: faucetTokenAbi as Abi, functionName: 'faucet' })
  },
  maxUint256,
}
