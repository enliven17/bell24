// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {Bell24} from "../src/Bell24.sol";
import {FaucetToken, MockFeed} from "../src/mocks/Mocks.sol";
import {AggregatorV3Interface} from "../src/interfaces/AggregatorV3Interface.sol";

contract Bell24Test is Test {
    Bell24 b;
    FaucetToken usdc;
    FaucetToken nvda;
    FaucetToken aapl;
    MockFeed nvdaFeed;
    MockFeed aaplFeed;

    address keeper = makeAddr("keeper");
    address agent = makeAddr("agent");
    address lp = makeAddr("lp");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");

    uint256 constant T_5_15 = 4; // 5% deductible, 15% limit
    uint256 constant T_3_10 = 0;
    uint256 constant T_8_20 = 8;
    uint64 closesAt;
    uint64 opensAt;

    function setUp() public {
        vm.warp(1_800_000_000);
        usdc = new FaucetToken("USD Coin", "USDC", 6, 0);
        nvda = new FaucetToken("NVIDIA", "NVDAc", 8, 0);
        aapl = new FaucetToken("Apple", "AAPLc", 8, 0);
        nvdaFeed = new MockFeed("NVDAc / USD", 100e8, address(this));
        aaplFeed = new MockFeed("AAPLc / USD", 200e8, address(this));
        // From the artifact rather than `new`, so the test contract does not embed Bell24 and stays under the assembler limit.
        b = Bell24(deployCode("Bell24.sol:Bell24", abi.encode(usdc, address(this), keeper, agent)));
        b.addMarket(IERC20Metadata(address(nvda)), AggregatorV3Interface(address(nvdaFeed)), "NVDAc");
        b.addMarket(IERC20Metadata(address(aapl)), AggregatorV3Interface(address(aaplFeed)), "AAPLc");

        _fund(lp, 100_000e6);
        vm.prank(lp);
        b.deposit(100_000e6, lp);

        // alice: 50 NVDA = $5,000, bob: 10 AAPL = $2,000
        deal(address(nvda), alice, 50e8);
        deal(address(aapl), bob, 10e8);
        _fund(alice, 1_000e6);
        _fund(bob, 1_000e6);
        _schedule();
    }

    function _fund(address who, uint256 amt) internal {
        deal(address(usdc), who, usdc.balanceOf(who) + amt);
        vm.prank(who);
        usdc.approve(address(b), type(uint256).max);
    }

    function _schedule() internal {
        closesAt = uint64(block.timestamp + 1 days);
        opensAt = closesAt + 65 hours;
        vm.prank(keeper);
        b.scheduleClosure(closesAt, opensAt);
        uint8[] memory scores = new uint8[](2);
        scores[0] = 80;
        scores[1] = 30;
        vm.prank(agent);
        b.setRates(b.currentClosure(), _flat(3000, 1500), scores, '{"headline":"test"}');
    }

    /// The same rate for every tier of each market, market-major as setRates takes it.
    function _flat(uint32 nvdaRate, uint32 aaplRate) internal pure returns (uint32[] memory r) {
        r = new uint32[](18);
        for (uint256 t; t < 9; t++) {
            r[t] = nvdaRate;
            r[9 + t] = aaplRate;
        }
    }

    function _settle(int256 nvdaOpen, int256 aaplOpen) internal {
        vm.warp(closesAt);
        b.lock(_latest());
        vm.warp(opensAt + 1);
        nvdaFeed.setAnswer(nvdaOpen);
        aaplFeed.setAnswer(aaplOpen);
        vm.warp(opensAt + 30 minutes);
        b.finalize(_latest());
    }

    /// Each feed's latest round id, in market order: the right hint whenever no update came after the bell.
    function _latest() internal view returns (uint80[] memory r) {
        r = new uint80[](2);
        (r[0],,,,) = nvdaFeed.latestRoundData();
        (r[1],,,,) = aaplFeed.latestRoundData();
    }

    function _rounds(uint80 nvdaRound, uint80 aaplRound) internal pure returns (uint80[] memory r) {
        r = new uint80[](2);
        r[0] = nvdaRound;
        r[1] = aaplRound;
    }

    // ------------------------------------------------------------ maths

    function test_payoutTable() public view {
        // README: -9% on $1,000 with a 5% deductible pays $40, -3% pays nothing, -25% caps at $100.
        assertEq(1000e6 * b.payoutRatioWad(100e8, 97e8, T_5_15) / 1e18, 0);
        assertEq(1000e6 * b.payoutRatioWad(100e8, 91e8, T_5_15) / 1e18, 40e6);
        assertEq(1000e6 * b.payoutRatioWad(100e8, 75e8, T_5_15) / 1e18, 100e6);
        assertEq(b.payoutRatioWad(100e8, 120e8, T_5_15), 0);
        assertEq(b.maxPayout(1000e6, T_5_15), 100e6);
        assertEq(b.maxPayout(1000e6, T_3_10), 70e6);
        assertEq(b.maxPayout(1000e6, T_8_20), 120e6);
    }

    function test_quoteFormula() public {
        // $1,000 at 3000 ppm = $3.00
        assertEq(b.quote(0, 1000e6, T_5_15), 3e6);
        // floor
        assertEq(b.quote(1, 10e6, T_8_20), 0.1e6);
        // Each tier charges its own rate: tier t at (t + 1) * 1000 ppm costs $(t + 1) on $1,000.
        uint32[] memory r = _flat(0, 1500);
        for (uint256 t; t < 9; t++) r[t] = uint32((t + 1) * 1000);
        b.setRates(1, r, new uint8[](2), "");
        for (uint256 t; t < 9; t++) assertEq(b.quote(0, 1000e6, t), (t + 1) * 1e6);
        assertEq(b.rateOf(1, 0, T_3_10), 1000);
        assertEq(b.ratesOf(1, 0)[T_8_20], 9000);
    }

    function test_holdingsValue() public view {
        assertEq(b.holdingsValue(alice, 0), 5_000e6);
        assertEq(b.holdingsValue(bob, 1), 2_000e6);
        assertEq(b.holdingsValue(bob, 0), 0);
    }

    // ------------------------------------------------------------ happy path

    function test_buyLockFinalizeClaim() public {
        vm.prank(alice);
        uint256 id = b.buyCover(0, 1000e6, T_5_15, 3e6);
        assertEq(usdc.balanceOf(alice), 997e6);
        // premiums are unearned until finalize
        assertEq(b.totalAssets(), 100_000e6);

        _settle(91e8, 200e8); // NVDA -9%
        assertEq(b.getClosure(1).owed, 40e6);
        assertEq(b.totalAssets(), 100_000e6 + 3e6 - 40e6);

        uint256 paid = b.claim(id);
        assertEq(paid, 40e6);
        assertEq(usdc.balanceOf(alice), 1037e6);
        assertEq(uint8(b.getPolicy(id).status), uint8(Bell24.Status.Paid));
        assertEq(b.unpaidOwed(), 0);
        assertEq(b.totalAssets(), 100_000e6 - 37e6);

        vm.expectRevert(Bell24.NothingToClaim.selector);
        b.claim(id);
    }

    function test_calmWeekendExpires() public {
        vm.prank(bob);
        uint256 id = b.buyCover(1, 2000e6, T_5_15, 10e6);
        uint256 prem = b.getPolicy(id).premium;
        _settle(100e8, 196e8); // AAPL -2%, inside the deductible
        assertEq(b.claim(id), 0);
        assertEq(uint8(b.getPolicy(id).status), uint8(Bell24.Status.Expired));
        assertEq(b.totalAssets(), 100_000e6 + prem);
    }

    function test_claimManySkipsBadIds() public {
        vm.prank(alice);
        uint256 a = b.buyCover(0, 1000e6, T_5_15, 10e6);
        vm.prank(bob);
        uint256 c = b.buyCover(1, 1000e6, T_8_20, 10e6);
        _settle(80e8, 150e8);
        uint256[] memory ids = new uint256[](4);
        ids[0] = a;
        ids[1] = 999;
        ids[2] = c;
        ids[3] = a; // twice
        b.claimMany(ids);
        assertEq(uint8(b.getPolicy(a).status), uint8(Bell24.Status.Paid));
        assertEq(uint8(b.getPolicy(c).status), uint8(Bell24.Status.Paid));
        assertEq(b.getPolicy(a).payout, 100e6); // -20% capped at 15%
        assertEq(b.getPolicy(c).payout, 120e6); // -25% capped at 20%
    }

    // ------------------------------------------------------------ sales rules

    function test_coverCappedAtHoldings() public {
        vm.prank(alice);
        vm.expectRevert(Bell24.OverHoldings.selector);
        b.buyCover(0, 5_001e6, T_5_15, 100e6);
    }

    function test_slippageGuard() public {
        vm.prank(alice);
        vm.expectRevert(Bell24.PremiumTooHigh.selector);
        b.buyCover(0, 1000e6, T_5_15, 2.99e6);
    }

    function test_noQuoteNoSale() public {
        vm.warp(closesAt + 1);
        b.lock(_latest());
        vm.warp(opensAt + 30 minutes);
        b.finalize(_latest());
        vm.prank(keeper);
        b.scheduleClosure(uint64(block.timestamp + 1 days), uint64(block.timestamp + 3 days));
        nvdaFeed.setAnswer(100e8);
        vm.prank(alice);
        vm.expectRevert(Bell24.NoQuote.selector);
        b.buyCover(0, 1000e6, T_5_15, 100e6);
    }

    function test_salesCloseAtTheBell() public {
        vm.warp(closesAt);
        vm.prank(alice);
        vm.expectRevert(Bell24.SalesClosed.selector);
        b.buyCover(0, 1000e6, T_5_15, 100e6);
    }

    function test_salesPaused() public {
        b.setParams(2000, 3 days, 30 minutes, 12 hours, true);
        vm.prank(alice);
        vm.expectRevert(Bell24.SalesClosed.selector);
        b.buyCover(0, 1000e6, T_5_15, 100e6);
    }

    function test_capacityCap() public {
        // cap = 20% of $100k = $20k of max payouts. A 3/10 tier reserves 7% of covered.
        deal(address(nvda), alice, 10_000e8); // $1M
        _fund(alice, 100_000e6);
        vm.prank(alice);
        vm.expectRevert(Bell24.OverCapacity.selector);
        b.buyCover(0, 300_000e6, T_3_10, 10_000e6); // reserves $21k
        vm.prank(alice);
        b.buyCover(0, 285_000e6, T_3_10, 10_000e6); // reserves $19.95k
    }

    function test_replaceRefundsOldPremium() public {
        vm.startPrank(alice);
        uint256 first = b.buyCover(0, 1000e6, T_5_15, 10e6);
        uint256 second = b.buyCover(0, 2000e6, T_5_15, 10e6);
        vm.stopPrank();
        assertEq(uint8(b.getPolicy(first).status), uint8(Bell24.Status.Replaced));
        assertEq(b.policyFor(1, alice, 0), second);
        assertEq(usdc.balanceOf(alice), 1000e6 - 6e6);
        assertEq(b.getClosure(1).premiums, 6e6);
        assertEq(b.getClosure(1).reserved, 200e6);
        assertEq(b.coveredIn(1, 0)[T_5_15], 2000e6);
    }

    function test_cancelRefunds() public {
        vm.prank(alice);
        uint256 id = b.buyCover(0, 1000e6, T_5_15, 10e6);
        vm.prank(bob);
        vm.expectRevert(Bell24.NotHolder.selector);
        b.cancelCover(id);
        vm.prank(alice);
        b.cancelCover(id);
        assertEq(usdc.balanceOf(alice), 1000e6);
        assertEq(b.getClosure(1).reserved, 0);
        assertEq(b.policyFor(1, alice, 0), 0);
        _settle(50e8, 200e8);
        vm.expectRevert(Bell24.NothingToClaim.selector);
        b.claim(id);
    }

    function test_cannotCancelAfterClose() public {
        vm.prank(alice);
        uint256 id = b.buyCover(0, 1000e6, T_5_15, 10e6);
        vm.warp(closesAt);
        vm.prank(alice);
        vm.expectRevert(Bell24.SalesClosed.selector);
        b.cancelCover(id);
    }

    // ------------------------------------------------------------ vault

    function test_vaultFrozenDuringClosure() public {
        vm.warp(closesAt);
        assertTrue(b.frozen());
        assertEq(b.maxWithdraw(lp), 0);
        assertEq(b.maxDeposit(lp), 0);
        vm.prank(lp);
        vm.expectRevert();
        b.withdraw(1e6, lp, lp);
        b.lock(_latest());
        assertTrue(b.frozen());
        vm.warp(opensAt + 30 minutes);
        b.finalize(_latest());
        assertFalse(b.frozen());
        assertEq(b.maxWithdraw(lp), 100_000e6);
    }

    function test_withdrawKeepsReservedBacked() public {
        vm.prank(alice);
        b.buyCover(0, 5000e6, T_8_20, 100e6); // reserves $600
        // $600 must stay backed at a 20% cap: $3,000 locked
        assertEq(b.freeAssets(), 97_000e6);
        assertEq(b.maxWithdraw(lp), 97_000e6);
        vm.prank(lp);
        b.withdraw(97_000e6, lp, lp);
        vm.prank(lp);
        vm.expectRevert();
        b.withdraw(1, lp, lp);
    }

    function test_lpEarnsPremiums() public {
        vm.prank(alice);
        b.buyCover(0, 5000e6, T_5_15, 100e6);
        uint256 prem = b.getClosure(1).premiums;
        _settle(100e8, 200e8);
        uint256 shares = b.balanceOf(lp);
        assertApproxEqAbs(b.convertToAssets(shares), 100_000e6 + prem, 1);
        vm.prank(lp);
        b.redeem(shares, lp, lp);
        assertApproxEqAbs(usdc.balanceOf(lp), 100_000e6 + prem, 1);
    }

    function test_lateDepositDoesNotShareOldPremiums() public {
        vm.prank(alice);
        b.buyCover(0, 5000e6, T_5_15, 100e6);
        uint256 prem = b.getClosure(1).premiums;
        address late = makeAddr("late");
        _fund(late, 100_000e6);
        vm.prank(late);
        b.deposit(100_000e6, late); // before the close, premiums still unearned
        _settle(100e8, 200e8);
        // both deposited 100k; both share the premium equally because both carried the weekend risk
        assertApproxEqAbs(b.convertToAssets(b.balanceOf(late)), 100_000e6 + prem / 2, 2);
    }

    // ------------------------------------------------------------ failure paths

    function test_lateLockVoidsAndRefunds() public {
        vm.prank(alice);
        uint256 id = b.buyCover(0, 1000e6, T_5_15, 10e6);
        vm.warp(opensAt);
        b.lock(_latest());
        assertEq(uint8(b.getClosure(1).phase), uint8(Bell24.Phase.Voided));
        assertEq(b.claim(id), 3e6);
        assertEq(usdc.balanceOf(alice), 1000e6);
        assertEq(b.totalAssets(), 100_000e6);
    }

    function test_staleFeedAtLockVoids() public {
        vm.prank(alice);
        b.buyCover(0, 1000e6, T_5_15, 10e6);
        b.setParams(2000, 1 hours, 30 minutes, 12 hours, false);
        vm.warp(closesAt); // feeds last moved a day before the close
        b.lock(_latest());
        assertEq(uint8(b.getClosure(1).phase), uint8(Bell24.Phase.Voided));
        assertEq(b.unpaidOwed(), 3e6);
    }

    function test_staleHoldingsPriceBlocksSale() public {
        b.setParams(2000, 1 hours, 30 minutes, 12 hours, false);
        vm.warp(block.timestamp + 2 hours);
        vm.prank(alice);
        vm.expectRevert(Bell24.StalePrice.selector);
        b.buyCover(0, 1000e6, T_5_15, 10e6);
    }

    function test_lateFinalizeVoids() public {
        vm.prank(alice);
        uint256 id = b.buyCover(0, 1000e6, T_5_15, 10e6);
        vm.warp(closesAt);
        b.lock(_latest());
        vm.warp(opensAt + 30 minutes + 12 hours + 1);
        nvdaFeed.setAnswer(50e8);
        b.finalize(_latest());
        assertEq(uint8(b.getClosure(1).phase), uint8(Bell24.Phase.Voided));
        assertEq(b.claim(id), 3e6);
    }

    function test_finalizeTooEarly() public {
        vm.warp(closesAt);
        b.lock(_latest());
        vm.warp(opensAt + 29 minutes);
        uint80[] memory r = _latest();
        vm.expectRevert(Bell24.WrongPhase.selector);
        b.finalize(r);
    }

    // ------------------------------------------------------------ prices at a fixed time

    /// The feed keeps moving after the bell. A late lock must still record the price at closesAt.
    function test_lateLockRecordsThePriceAtTheBell() public {
        vm.prank(alice);
        uint256 id = b.buyCover(0, 1000e6, T_5_15, 10e6);
        uint80[] memory atBell = _latest(); // rounds 1 and 1, both set in setUp, before the close
        vm.warp(closesAt + 47 minutes);
        nvdaFeed.setAnswer(97e8); // post-market slide
        aaplFeed.setAnswer(196e8);
        vm.warp(closesAt + 2 days); // Sunday night, overnight session already trading
        nvdaFeed.setAnswer(92e8);

        // The live prices are not the price at the bell: rejected.
        uint80[] memory now_ = _latest();
        vm.expectRevert(Bell24.BadRound.selector);
        b.lock(now_);

        b.lock(atBell);
        assertEq(b.refPrice(1, 0), 100e8);
        assertEq(b.refPrice(1, 1), 200e8);

        // Monday: 91 at settlesAt is a -9% open against the 100 close, so $40 on $1,000 at a 5% deductible.
        vm.warp(opensAt + 30 minutes);
        nvdaFeed.setAnswer(91e8);
        b.finalize(_latest());
        assertEq(b.claim(id), 40e6);
    }

    function test_lockRejectsARoundBeforeTheOneAtTheBell() public {
        vm.warp(closesAt - 1 hours);
        nvdaFeed.setAnswer(101e8); // round 2, the one live at the bell
        vm.warp(closesAt + 1);
        vm.expectRevert(Bell24.BadRound.selector);
        b.lock(_rounds(1, 1)); // round 1 was superseded before the bell
        b.lock(_rounds(2, 1));
        assertEq(b.refPrice(1, 0), 101e8);
    }

    function test_lockRejectsUnknownRoundAndWrongLength() public {
        vm.warp(closesAt + 1);
        vm.expectRevert(MockFeed.NoData.selector);
        b.lock(_rounds(9, 1));
        uint80[] memory one = new uint80[](1);
        vm.expectRevert(Bell24.BadParams.selector);
        b.lock(one);
    }

    /// Finalizing late in the window must not let anyone pick a better or worse Monday price.
    function test_lateFinalizeRecordsThePriceAtSettlement() public {
        vm.prank(alice);
        uint256 id = b.buyCover(0, 1000e6, T_5_15, 10e6);
        vm.warp(closesAt);
        b.lock(_latest());
        vm.warp(opensAt + 1);
        nvdaFeed.setAnswer(91e8); // round 2: live at settlesAt
        vm.warp(opensAt + 3 hours);
        nvdaFeed.setAnswer(80e8); // round 3: later in the day
        uint80[] memory latest = _latest();
        vm.expectRevert(Bell24.BadRound.selector);
        b.finalize(latest);
        b.finalize(_rounds(2, 1));
        assertEq(b.openPrice(1, 0), 91e8);
        assertEq(b.claim(id), 40e6);
    }

    function test_ownerVoidOnlyBeforeLock() public {
        b.voidClosure();
        vm.prank(keeper);
        b.scheduleClosure(uint64(block.timestamp + 1 days), uint64(block.timestamp + 3 days));
        vm.warp(block.timestamp + 1 days);
        b.lock(_latest());
        vm.expectRevert(Bell24.WrongPhase.selector);
        b.voidClosure();
    }

    function test_cannotScheduleOverOpenClosure() public {
        vm.prank(keeper);
        vm.expectRevert(Bell24.WrongPhase.selector);
        b.scheduleClosure(uint64(block.timestamp + 2 days), uint64(block.timestamp + 4 days));
    }

    function test_reschedule() public {
        b.rescheduleClosure(uint64(block.timestamp + 10 minutes), uint64(block.timestamp + 20 minutes));
        assertEq(b.getClosure(1).settlesAt, block.timestamp + 50 minutes);
    }

    // ------------------------------------------------------------ roles

    function test_roles() public {
        vm.prank(alice);
        vm.expectRevert(Bell24.NotKeeper.selector);
        b.scheduleClosure(1, 2);
        uint32[] memory rates = _flat(3000, 1500);
        uint8[] memory scores = new uint8[](2);
        vm.prank(alice);
        vm.expectRevert(Bell24.NotAgent.selector);
        b.setRates(1, rates, scores, "");
        rates[4] = 60_000; // above the bound
        vm.prank(agent);
        vm.expectRevert(Bell24.BadParams.selector);
        b.setRates(1, rates, scores, "");
        vm.prank(agent);
        vm.expectRevert(Bell24.BadParams.selector);
        b.setRates(1, new uint32[](2), scores, ""); // one rate per market is not one per tier
        vm.prank(alice);
        vm.expectRevert(Bell24.NotKeeper.selector);
        b.renew(alice, 0);
    }

    // ------------------------------------------------------------ rate changes

    /// A leaked agent key must not be able to cheapen cover before the bell and buy it.
    function test_agentCannotCutALiveRate() public {
        uint32[] memory r = _flat(3000, 1500);
        r[T_5_15] = 2999;
        vm.prank(agent);
        vm.expectRevert(Bell24.RateCut.selector);
        b.setRates(1, r, new uint8[](2), "");
        assertEq(b.quote(0, 1000e6, T_5_15), 3e6);
    }

    function test_agentCanRaiseAndWithdrawQuotes() public {
        vm.prank(agent);
        b.setRates(1, _flat(4000, 0), new uint8[](2), ""); // NVDA up, AAPL withdrawn
        assertEq(b.quote(0, 1000e6, T_5_15), 4e6);
        assertEq(b.quote(1, 1000e6, T_5_15), 0);
        vm.prank(bob);
        vm.expectRevert(Bell24.NoQuote.selector);
        b.buyCover(1, 1000e6, T_5_15, 10e6);
        // From no quote, any rate is a raise: the market reopens.
        vm.prank(agent);
        b.setRates(1, _flat(4000, 1000), new uint8[](2), "");
        assertEq(b.quote(1, 1000e6, T_5_15), 1e6);
    }

    function test_ownerCanCutARate() public {
        b.setRates(1, _flat(1000, 1500), new uint8[](2), "");
        assertEq(b.quote(0, 1000e6, T_5_15), 1e6);
    }

    // ------------------------------------------------------------ autopilot

    function test_autopilotRenewsWithinBudget() public {
        vm.prank(alice);
        b.setAutopilot(0, 1000e6, T_5_15, 5e6); // $3 premium, $5 a month
        assertEq(b.autopilotHolders().length, 1);
        assertEq(b.autopilotHolders()[0], alice);
        vm.prank(keeper);
        uint256 id = b.renew(alice, 0);
        assertTrue(b.getPolicy(id).autopilot);
        assertEq(b.getPolicy(id).premium, 3e6);
        vm.prank(keeper);
        vm.expectRevert(Bell24.AlreadyCovered.selector);
        b.renew(alice, 0);

        _settle(100e8, 200e8);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(keeper);
        b.scheduleClosure(uint64(block.timestamp + 1 days), uint64(block.timestamp + 3 days));
        uint8[] memory scores = new uint8[](2);
        vm.prank(agent);
        b.setRates(2, _flat(3000, 3000), scores, "");
        // same month: $2 left, premium $3
        if (block.timestamp / 30 days == (block.timestamp - 4 days) / 30 days) {
            vm.prank(keeper);
            vm.expectRevert(Bell24.PremiumTooHigh.selector);
            b.renew(alice, 0);
        }
    }

    function test_autopilotCapsAtHoldings() public {
        vm.prank(alice);
        b.setAutopilot(0, 9_000e6, T_5_15, 100e6);
        vm.prank(keeper);
        uint256 id = b.renew(alice, 0);
        assertEq(b.getPolicy(id).covered, 5_000e6);
    }

    function test_autopilotOff() public {
        vm.prank(alice);
        b.setAutopilot(0, 0, 0, 0);
        vm.prank(keeper);
        vm.expectRevert(Bell24.AutopilotOff.selector);
        b.renew(alice, 0);
    }

    // ------------------------------------------------------------ fuzz

    function testFuzz_payoutBounded(uint256 covered, uint64 openPx, uint8 tier) public view {
        covered = bound(covered, 0, 1e15);
        tier = uint8(bound(tier, 0, 8));
        uint256 r = b.payoutRatioWad(100e8, bound(openPx, 1, 300e8), tier);
        assertLe(covered * r / 1e18, b.maxPayout(covered, tier));
    }

    function testFuzz_settlementSolvent(uint96 a, uint96 c, uint64 nOpen, uint64 aOpen, uint8 t1, uint8 t2) public {
        uint256 ca = bound(a, 10e6, 5_000e6);
        uint256 cb = bound(c, 10e6, 2_000e6);
        t1 = uint8(bound(t1, 0, 8));
        t2 = uint8(bound(t2, 0, 8));
        vm.prank(alice);
        uint256 ida = b.buyCover(0, ca, t1, 1_000e6);
        vm.prank(bob);
        uint256 idb = b.buyCover(1, cb, t2, 1_000e6);
        _settle(int256(bound(nOpen, 1e8, 200e8)), int256(bound(aOpen, 1e8, 400e8)));
        uint256 owed = b.getClosure(1).owed;
        uint256 paid = b.claim(ida) + b.claim(idb);
        assertLe(paid, owed);
        assertLe(owed - paid, 2); // rounding dust only
        assertGe(usdc.balanceOf(address(b)), b.unpaidOwed());
        assertLe(paid, b.maxPayout(ca, t1) + b.maxPayout(cb, t2));
    }
}
