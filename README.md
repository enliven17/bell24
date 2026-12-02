<p align="center"><img src="brand/banner.png" alt="bell24, covered past the closing bell" width="100%"></p>

<p align="center"><b>Protect your stock tokens while Wall Street is closed.</b><br>Built on Base for Base Stocks Maxxing, Programmable Stock Markets track.</p>

<p align="center"><a href="https://bell24.vercel.app"><b>bell24.vercel.app</b></a></p>

<p align="center">
  <img src="brand/logo/mark-color.png" width="56" alt="bell24 mark">
</p>

## What it is

Coinbase's stock tokens on Base (NVDAc, AAPLc, METAc, GOOGLc) trade all weekend, but their Chainlink price freezes at Friday's close. Whatever happens over those 65 hours lands at Monday's open as a single jump.

bell24 lets holders keep the position and cover the jump. Switch on cover before the bell. If the stock reopens against you past your deductible, USDC lands in your wallet automatically. An agent prices every closure, and underwriters back the pool with USDC and keep the premiums when weekends are calm.

| Term | Meaning | Example |
|---|---|---|
| Covered amount | How much of the position is protected | $1,000 of NVDAc |
| Deductible | The part of the drop you absorb | First 5% |
| Limit | The largest drop covered | Up to 15% |
| Premium | The price for this closure, set by the agent | $1.80 this weekend |

**Payout = covered × (drop − deductible), capped at (limit − deductible).** A −9% open on $1,000 with a 5% deductible pays $40.

## Screens

<table>
  <tr>
    <td width="50%"><img src="docs/screens/landing-hero.png" alt="Landing hero"></td>
    <td width="50%"><img src="docs/screens/landing-payout.png" alt="Scroll-driven payout chart"></td>
  </tr>
  <tr>
    <td><b>Landing.</b> Square-cell halftone hero that follows the pointer and drifts with scroll.</td>
    <td><b>Payout.</b> A pinned section where scrolling pushes Monday's open lower and the payout counts up.</td>
  </tr>
  <tr>
    <td><img src="docs/screens/app-home.png" alt="App home"></td>
    <td><img src="docs/screens/app-cover.png" alt="Set up cover"></td>
  </tr>
  <tr>
    <td><b>Home.</b> Holdings, cover status and this weekend's risk note.</td>
    <td><b>Cover.</b> Amount, deductible, plan and a live quote with the payout table.</td>
  </tr>
  <tr>
    <td><img src="docs/screens/app-live.png" alt="Live weekend view"></td>
    <td><img src="docs/screens/app-vault.png" alt="Underwriter vault"></td>
  </tr>
  <tr>
    <td><b>Live.</b> Weekend trading against the frozen close, and the payout if it opened now.</td>
    <td><b>Vault.</b> Deposit USDC, see exposure and every past closure.</td>
  </tr>
</table>

<table>
  <tr>
    <td width="50%"><img src="docs/screens/app-agent.png" alt="Pricing agent"></td>
    <td width="50%"><img src="docs/screens/app-receipt.png" alt="Monday receipts"></td>
  </tr>
  <tr>
    <td><b>Agent.</b> Friday risk note, pricing record and per-stock scores.</td>
    <td><b>Receipts.</b> The Monday card people share, and past payouts.</td>
  </tr>
</table>

## How it works

```
contracts/   Bell24.sol: one contract, an ERC-4626 USDC vault and the cover logic (Foundry, OpenZeppelin 5)
ops/         keeper, pricing agent, deploy and demo scripts (Node, viem)
web/         landing page and the /app that reads and writes the contract (React, wagmi, viem)
```

**Closures.** The keeper schedules each market closure (weekends, holidays, early closes on the NYSE calendar). Cover sells until the bell. At the close the contract locks and records each stock's Chainlink price. Thirty minutes after the open it records the opening price, computes every payout, and the keeper pays them out in USDC. If a price is stale or the keeper is late, the closure voids and every premium is refunded.

**Pricing agent.** For each stock it reads two years of daily bars and the earnings calendar, measures the downside volatility of weekend gaps, and prices the expected payout with a 1.6× load. Rates, scores and a risk note go onchain before sales open, and refresh Friday at noon ET. With `ANTHROPIC_API_KEY` set, Claude writes the note; otherwise a template does.

**Vault.** Underwriters deposit USDC and earn every premium. Cover sold per closure is capped at 20% of the pool, the vault freezes while a closure is under way, and unearned premiums are not counted as assets until the closure settles.

**Autopilot.** Holders set a covered amount, terms and a monthly budget. The keeper renews their cover before every close, capped at what the wallet holds and the budget left this month.

**Testnet.** On Base Sepolia, bell24 uses test USDC and test stock tokens with a faucet. Their price feeds mirror the real Chainlink feeds on Base mainnet, and the Live screen shows the real tokens trading on Base over the weekend.

## Run it

```sh
# contracts
cd contracts && forge test

# web
cd web && npm install && npm run dev

# ops: deploy to Base Sepolia (needs DEPLOYER_KEY with Sepolia ETH in ops/.env), then run the keeper
cd ops && npm install
npm run deploy
npm run keeper        # one idempotent tick; .github/workflows/keeper.yml runs it every 15 minutes
npm run status
npm run demo -- NVDAc -9 180   # replay a closure in minutes: NVDAc opens -9%, settles 180s later
```

`ops/.env` takes `NETWORK` (`base-sepolia`, `base` or `anvil`), `DEPLOYER_KEY` and optionally `ANTHROPIC_API_KEY`. The web app reads `web/src/chain/deployment.json`, written by the deploy script, and optionally `VITE_RPC_URL` and `VITE_BUILDER_CODE` (an ERC-8021 builder code appended to every transaction).

## Brand

<p align="center"><img src="brand/kit/01-logo.png" width="49%" alt="Logo"> <img src="brand/kit/02-colour.png" width="49%" alt="Colour"></p>
<p align="center"><img src="brand/kit/03-type.png" width="49%" alt="Type"> <img src="brand/kit/04-usage.png" width="49%" alt="Usage"></p>

Navy `#002941`, Coral `#FD6E6E`, Sky `#B6DFED`, with Paper `#F8FCFD` and Canvas `#E6F3F8` as neutrals. Inter Tight for display, Inter for text, JetBrains Mono for numbers, Archivo Expanded for the wordmark only. Logos, the kit, banners and social art live in [`brand/`](brand).

## Naming

It is called cover or protection, never insurance. Cover is capped at what the wallet holds, sales stop when the market closes, and the product is not offered to US persons.
