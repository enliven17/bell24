<p align="center"><img src="brand/banner.png" alt="bell24, covered past the closing bell" width="100%"></p>

<p align="center"><b>Protect your stock tokens while Wall Street is closed.</b><br>Built on Base for Base Stocks Maxxing, Programmable Stock Markets track.</p>

<p align="center"><a href="https://bell24.xyz"><b>bell24.xyz</b></a></p>

<p align="center">
  <img src="brand/logo/mark-color.png" width="56" alt="bell24 mark">
</p>

## What it is

Coinbase's stock tokens on Base (NVDAc, AAPLc, METAc, GOOGLc) trade all weekend, but US stock markets don't. Their Chainlink price follows the stock through regular, after-hours and overnight sessions, then stands still from Friday evening until overnight trading opens on Sunday at 8pm ET. Whatever happens over those 50 or so hours lands as a single jump, and by Monday's open it is priced in.

bell24 lets holders keep the position and cover the drop from Friday's close to Monday's open. Switch on cover before the bell. If the stock reopens against you past your deductible, USDC lands in your wallet automatically. An agent prices every closure, and underwriters back the pool with USDC and keep the premiums when weekends are calm.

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
    <td><b>Live.</b> Weekend trading against Friday's close, and the payout if it opened now.</td>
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

**Closures.** The keeper schedules each market closure (weekends, holidays, early closes on the NYSE calendar). Cover sells until the bell. After the close the contract locks and records each stock's Chainlink price as it stood at the bell. Thirty minutes after the open it records the price as it stood at that moment, computes every payout, and the keeper pays them out in USDC. The feed keeps moving after hours, so the caller names the feed round that was live at each of those two moments, and the contract checks the round against the feed's history: whoever calls, and however late, the prices are the same. If a price is stale or nobody locks or settles in time, the closure voids and every premium is refunded.

**Pricing agent.** A fixed formula sets the prices; Claude only writes the risk note. For each stock it measures the downside volatility of the last 52 weekend gaps, never below a market floor of 1.5× QQQ's weekend volatility over five years, and raises it when earnings land inside the closure. It then scales that volatility by how jumpy the stock has been: a stock swinging twice its usual amount over the last 20 trading days is priced at twice the weekend risk, never below usual. Buyers come when markets look shaky, and that is when the big Monday drops cluster. The contract settles on the 10:00 price, not the 9:30 open, so the price also carries the move between the two (measured on the feeds: about half a day's volatility). Each of the nine tiers is priced at its own expected payout under a two-part gap distribution (7% of weekends 3.8× wilder, fitted on 2000–2012). The markup is set so that over the last ten years every stock, the riskiest included, keeps underwriters 37.5% of premiums when buyers come mostly in volatile weeks. A tier whose fair price is above the contract's 5% ceiling gets no quote. Daily prices come from Yahoo Finance, or Nasdaq's historical quotes when Yahoo fails; the earnings calendar from Nasdaq, or Yahoo when Nasdaq fails. These are testnet sources only: their terms do not allow commercial use, and mainnet will use a licensed market-data provider. Prices are checked against the Chainlink feed the contract settles on, and a print that is off (a close more than 2% away, an open more than 10%) is replaced by the feed's price, so one bad print cannot make cover expensive for weeks. If the price history, the index or the earnings calendar cannot be read and checked, the stock gets no quote, or keeps the rates already posted. Rates, scores and the note go onchain before sales open and refresh Friday at noon ET. The contract lets the agent raise a rate but not cut one, so a leaked agent key cannot cheapen cover before the bell. With `ANTHROPIC_API_KEY` set, Claude writes the note; otherwise a template does.

**Backtest.** `npm run backtest` in `ops/` replays every weekend since 2000 for the four stocks. Each closure is priced only from the data before it, then charged and paid by the contract's rules, on the 10:00 settlement price (the open plus the measured open-to-10:00 move). The report covers underwriters' profit over the last 2, 5 and 10 years under three buying patterns (every weekend, more when volatile, only when volatile), loss ratio by tier, how often each deductible was hit against the forecast, closures priced at the floor, worst years and the shared pool. The gap distribution and the market floor were chosen on 2000–2012 (`-- --fit`, `-- --floor-sweep`); the markup is tuned on the last ten years (`-- --tune-load`). A walk-forward table prices each year with the markup tuned on the ten years before it only: that is the out-of-sample result to expect.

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
npm run keeper        # one idempotent tick; in production a Convex cron (ops/convex) runs it every 15 minutes
npm run status
npm run demo -- NVDAc -9 180   # replay a closure in minutes: NVDAc opens -9%, settles 180s later
npm run agent                  # dry run: this week's rates for every tier, nothing sent
npm run backtest               # walk-forward backtest since 2000
```

`ops/.env` takes `NETWORK` (`base-sepolia`, `base` or `anvil`), `DEPLOYER_KEY` and optionally `ANTHROPIC_API_KEY`. The web app reads `web/src/chain/deployment.json`, written by the deploy script, and optionally `VITE_RPC_URL` and `VITE_BUILDER_CODE` (an ERC-8021 builder code appended to every transaction).

## Brand

<p align="center"><img src="brand/kit/01-logo.png" width="49%" alt="Logo"> <img src="brand/kit/02-colour.png" width="49%" alt="Colour"></p>
<p align="center"><img src="brand/kit/03-type.png" width="49%" alt="Type"> <img src="brand/kit/04-usage.png" width="49%" alt="Usage"></p>

Navy `#002941`, Coral `#FD6E6E`, Sky `#B6DFED`, with Paper `#F8FCFD` and Canvas `#E6F3F8` as neutrals. Inter Tight for display, Inter for text, JetBrains Mono for numbers, Archivo Expanded for the wordmark only. Logos, the kit, banners and social art live in [`brand/`](brand).

## Naming

It is called cover or protection, never insurance. Cover is capped at what the wallet holds, sales stop when the market closes, and the product is not offered to US persons.
