// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC4626} from "@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {AggregatorV3Interface} from "./interfaces/AggregatorV3Interface.sol";

/// @title bell24: cover for stock tokens across the market closure.
/// @notice Underwriters deposit USDC into this ERC-4626 vault. Holders of a listed stock token buy cover for the next
/// closure (Friday close to Monday open). After the open, the Chainlink price decides: if the token reopened below
/// Friday's close by more than the deductible, the holder is paid USDC, capped at the limit. Both prices are the feed's
/// answer at a fixed time (closesAt, settlesAt), proven from round history, never whatever it says when someone calls.
/// Payout = covered x (drop - deductible), capped at (limit - deductible).
contract Bell24 is ERC4626, Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum Phase {
        None,
        Open, // sales run until closesAt
        Locked, // reference prices taken at the close, vault frozen
        Finalized, // opening prices taken, payouts owed
        Voided // something went wrong, premiums owed back
    }

    enum Status {
        None,
        Active,
        Paid,
        Expired, // settled with no payout
        Refunded, // closure voided or holder cancelled
        Replaced // superseded by a new policy for the same stock and closure, premium refunded
    }

    struct Market {
        IERC20Metadata token;
        AggregatorV3Interface feed;
        string symbol;
    }

    struct Closure {
        uint64 closesAt;
        uint64 opensAt;
        uint64 settlesAt;
        Phase phase;
        uint128 premiums; // live premiums of active policies
        uint128 reserved; // sum of maximum payouts of active policies
        uint128 owed; // set at finalize (payouts) or void (refunds)
        uint128 paid;
    }

    struct Policy {
        address holder;
        uint32 closureId;
        uint8 market;
        uint8 tier;
        Status status;
        bool autopilot;
        uint128 covered;
        uint128 premium;
        uint128 payout;
    }

    struct Autopilot {
        uint128 covered;
        uint128 monthlyBudget;
        uint8 tier;
        bool on;
    }

    uint256 public constant MAX_MARKETS = 16;
    uint256 public constant TIERS = 9; // tier = deductibleIndex * 3 + limitIndex
    uint256 public constant MIN_COVER = 10e6; // 10 USDC
    uint256 public constant MIN_PREMIUM = 0.1e6; // 0.10 USDC
    uint32 public constant MIN_RATE_PPM = 100; // 0.01% of covered
    uint32 public constant MAX_RATE_PPM = 50_000; // 5% of covered
    uint256 public constant MONTH = 30 days;
    uint256 private constant WAD = 1e18;

    IERC20 private immutable _usdc;

    Market[] private _markets;
    Closure[] private _closures; // index 0 is unused
    Policy[] private _policies; // index 0 is unused
    uint256 public currentClosure;

    mapping(uint256 => mapping(uint256 => uint256)) public refPrice; // closure => market => price at the close
    mapping(uint256 => mapping(uint256 => uint256)) public openPrice; // closure => market => price after the open
    // closure => market => premium per tier, in ppm of covered, set by the agent. Each tier has its own rate: the
    // expected payout of a 3-10% band is not a fixed multiple of a 5-15% band's, it depends on the stock's volatility.
    mapping(uint256 => mapping(uint256 => uint32[TIERS])) private _rates;
    mapping(uint256 => mapping(uint256 => uint8)) public scoreOf; // closure => market => 0..100, set by the agent
    mapping(uint256 => string) public noteOf; // closure => the agent's risk note (JSON)
    mapping(uint256 => mapping(uint256 => uint256[TIERS])) private _bucket; // closure => market => covered per tier
    mapping(uint256 => mapping(address => mapping(uint256 => uint256))) public policyFor; // closure => holder => market => id
    mapping(address => uint256[]) private _policiesOf;
    mapping(uint256 => uint256[]) private _policiesIn;
    mapping(address => mapping(uint256 => Autopilot)) public autopilotOf;
    mapping(address => mapping(uint256 => mapping(uint256 => uint256))) public spentOf; // holder => market => month => USDC
    address[] private _autopilotHolders; // everyone who ever set autopilot, for the keeper
    mapping(address => bool) private _isAutopilotHolder;

    uint256 public unpaidOwed; // payouts and refunds owed but not yet claimed
    address public keeper;
    address public agent;
    uint16 public capBps = 2000; // reserved payouts can never exceed this share of the pool
    bool public salesPaused;
    uint32 public maxPriceAge = 3 days;
    uint32 public settleDelay = 30 minutes;
    uint32 public finalizeWindow = 12 hours;

    event MarketAdded(uint256 indexed market, address token, address feed, string symbol);
    event ClosureScheduled(uint256 indexed closureId, uint64 closesAt, uint64 opensAt, uint64 settlesAt);
    event ClosureLocked(uint256 indexed closureId);
    event ClosureFinalized(uint256 indexed closureId, uint256 owed);
    event ClosureVoided(uint256 indexed closureId, uint256 refunds);
    /// `ratesPpm` is market-major: market i's rate for tier t is at i * TIERS + t.
    event RatesSet(uint256 indexed closureId, uint32[] ratesPpm, uint8[] scores, string note);
    event CoverBought(
        uint256 indexed policyId,
        address indexed holder,
        uint256 indexed closureId,
        uint256 market,
        uint256 covered,
        uint256 tier,
        uint256 premium,
        bool autopilot
    );
    event CoverCancelled(uint256 indexed policyId, address indexed holder, uint256 refund);
    event Claimed(uint256 indexed policyId, address indexed holder, uint256 amount, Status status);
    event AutopilotSet(address indexed holder, uint256 indexed market, uint256 covered, uint256 tier, uint256 monthlyBudget);
    event RolesSet(address keeper, address agent);
    event ParamsSet(uint16 capBps, uint32 maxPriceAge, uint32 settleDelay, uint32 finalizeWindow, bool salesPaused);

    error NotKeeper();
    error NotAgent();
    error RateCut();
    error NotHolder();
    error BadMarket();
    error BadTier();
    error BadParams();
    error WrongPhase();
    error SalesClosed();
    error TooSmall();
    error OverHoldings();
    error NoQuote();
    error PremiumTooHigh();
    error OverCapacity();
    error OverBudget();
    error AutopilotOff();
    error AlreadyCovered();
    error StalePrice();
    error BadRound();
    error NothingToClaim();

    modifier onlyKeeper() {
        if (msg.sender != keeper && msg.sender != owner()) revert NotKeeper();
        _;
    }

    constructor(IERC20 usdc_, address owner_, address keeper_, address agent_)
        ERC20("bell24 Vault USDC", "b24USDC")
        ERC4626(usdc_)
        Ownable(owner_)
    {
        _usdc = usdc_;
        keeper = keeper_;
        agent = agent_;
        _closures.push();
        _policies.push();
    }

    // ---------------------------------------------------------------- tiers and maths

    function deductibleBps(uint256 tier) public pure returns (uint256) {
        if (tier >= TIERS) revert BadTier();
        uint256 d = tier / 3;
        return d == 0 ? 300 : d == 1 ? 500 : 800;
    }

    function limitBps(uint256 tier) public pure returns (uint256) {
        if (tier >= TIERS) revert BadTier();
        uint256 l = tier % 3;
        return l == 0 ? 1000 : l == 1 ? 1500 : 2000;
    }

    function maxPayout(uint256 covered, uint256 tier) public pure returns (uint256) {
        return covered * (limitBps(tier) - deductibleBps(tier)) / 10_000;
    }

    /// Payout per unit covered, in WAD, for a move from `ref` to `open`.
    function payoutRatioWad(uint256 ref, uint256 open, uint256 tier) public pure returns (uint256) {
        if (open >= ref || ref == 0) return 0;
        uint256 drop = (ref - open) * WAD / ref;
        uint256 ded = deductibleBps(tier) * 1e14;
        uint256 lim = limitBps(tier) * 1e14;
        if (drop <= ded) return 0;
        return Math.min(drop, lim) - ded;
    }

    /// Premium in USDC for `covered` USDC of `market` at `tier` in the current closure. Zero when there is no quote.
    function quote(uint256 market, uint256 covered, uint256 tier) public view returns (uint256) {
        if (tier >= TIERS) revert BadTier();
        uint256 rate = _rates[currentClosure][market][tier];
        if (rate == 0) return 0;
        uint256 p = Math.ceilDiv(covered * rate, 1e6);
        return p < MIN_PREMIUM ? MIN_PREMIUM : p;
    }

    function rateOf(uint256 closureId, uint256 market, uint256 tier) external view returns (uint32) {
        return _rates[closureId][market][tier];
    }

    function ratesOf(uint256 closureId, uint256 market) external view returns (uint32[TIERS] memory) {
        return _rates[closureId][market];
    }

    // ---------------------------------------------------------------- prices

    function price(uint256 market) public view returns (uint256 answer, uint256 updatedAt) {
        (, int256 a,, uint256 u,) = _markets[market].feed.latestRoundData();
        if (a <= 0) revert StalePrice();
        return (uint256(a), u);
    }

    /// USDC value (6 decimals) of the stock tokens `holder` has in `market`, at the current feed price.
    function holdingsValue(address holder, uint256 market) public view returns (uint256) {
        if (market >= _markets.length) revert BadMarket();
        Market storage m = _markets[market];
        (uint256 p, uint256 u) = price(market);
        if (u + maxPriceAge < block.timestamp) revert StalePrice();
        uint256 scale = 10 ** (uint256(m.token.decimals()) + m.feed.decimals());
        return Math.mulDiv(m.token.balanceOf(holder) * p, 1e6, scale);
    }

    /// The answer of `market`'s feed that was live at time `t`: round `r` was updated at or before `t`, and it is the
    /// latest round or the round after it was updated after `t`. Reverts on any other round, so a caller can only
    /// name the one true answer, never pick a price. A feed that cannot prove it (dead, or an aggregator change at
    /// `t`) blocks the call until the closure voids on time.
    function _priceAt(uint256 market, uint80 r, uint256 t) private view returns (int256 answer, uint256 updatedAt) {
        AggregatorV3Interface f = _markets[market].feed;
        (, answer,, updatedAt,) = f.getRoundData(r);
        if (updatedAt == 0 || updatedAt > t) revert BadRound();
        (uint80 latest,,,,) = f.latestRoundData();
        if (r == latest) return (answer, updatedAt);
        try f.getRoundData(r + 1) returns (uint80, int256, uint256, uint256 next, uint80) {
            if (next > t) return (answer, updatedAt);
        } catch {}
        revert BadRound();
    }

    // ---------------------------------------------------------------- admin

    function addMarket(IERC20Metadata token, AggregatorV3Interface feed, string calldata symbol) external onlyOwner {
        if (_markets.length >= MAX_MARKETS || address(token) == address(0) || address(feed) == address(0)) revert BadMarket();
        Phase p = _closures[currentClosure].phase;
        if (p == Phase.Open || p == Phase.Locked) revert WrongPhase();
        _markets.push(Market(token, feed, symbol));
        emit MarketAdded(_markets.length - 1, address(token), address(feed), symbol);
    }

    function setRoles(address keeper_, address agent_) external onlyOwner {
        keeper = keeper_;
        agent = agent_;
        emit RolesSet(keeper_, agent_);
    }

    function setParams(uint16 capBps_, uint32 maxPriceAge_, uint32 settleDelay_, uint32 finalizeWindow_, bool salesPaused_)
        external
        onlyOwner
    {
        if (capBps_ < 500 || capBps_ > 5000 || maxPriceAge_ < 1 hours || finalizeWindow_ < 1 hours || settleDelay_ > 6 hours) {
            revert BadParams();
        }
        capBps = capBps_;
        maxPriceAge = maxPriceAge_;
        settleDelay = settleDelay_;
        finalizeWindow = finalizeWindow_;
        salesPaused = salesPaused_;
        emit ParamsSet(capBps_, maxPriceAge_, settleDelay_, finalizeWindow_, salesPaused_);
    }

    // ---------------------------------------------------------------- closure lifecycle

    function scheduleClosure(uint64 closesAt, uint64 opensAt) external onlyKeeper {
        Phase p = _closures[currentClosure].phase;
        if (p == Phase.Open || p == Phase.Locked) revert WrongPhase();
        _checkWindow(closesAt, opensAt);
        _closures.push(Closure(closesAt, opensAt, opensAt + settleDelay, Phase.Open, 0, 0, 0, 0));
        currentClosure = _closures.length - 1;
        emit ClosureScheduled(currentClosure, closesAt, opensAt, opensAt + settleDelay);
    }

    /// Move the current closure before it starts, for a market holiday. Policies already sold stay valid.
    function rescheduleClosure(uint64 closesAt, uint64 opensAt) external onlyOwner {
        Closure storage c = _closures[currentClosure];
        if (c.phase != Phase.Open || block.timestamp >= c.closesAt) revert WrongPhase();
        _checkWindow(closesAt, opensAt);
        c.closesAt = closesAt;
        c.opensAt = opensAt;
        c.settlesAt = opensAt + settleDelay;
        emit ClosureScheduled(currentClosure, closesAt, opensAt, c.settlesAt);
    }

    function _checkWindow(uint64 closesAt, uint64 opensAt) private view {
        if (closesAt <= block.timestamp || opensAt <= closesAt || opensAt - closesAt > 5 days) revert BadParams();
    }

    /// Post every market's rate for every tier (market-major, see RatesSet) and the risk note. The agent can raise a
    /// rate or withdraw a quote (0) but never cut a live one: a leaked agent key cannot cheapen cover before the bell
    /// and buy it. The owner can set any rate, to correct a mistake.
    function setRates(uint256 closureId, uint32[] calldata ratesPpm, uint8[] calldata scores, string calldata note) external {
        bool isOwner = msg.sender == owner();
        if (msg.sender != agent && !isOwner) revert NotAgent();
        Closure storage c = _closures[closureId];
        if (closureId != currentClosure || c.phase != Phase.Open || block.timestamp >= c.closesAt) revert WrongPhase();
        uint256 n = _markets.length;
        if (ratesPpm.length != n * TIERS || scores.length != n) revert BadParams();
        for (uint256 i; i < n; i++) {
            if (scores[i] > 100) revert BadParams();
            uint32[TIERS] storage live = _rates[closureId][i];
            for (uint256 t; t < TIERS; t++) {
                uint32 r = ratesPpm[i * TIERS + t];
                if (r != 0 && (r < MIN_RATE_PPM || r > MAX_RATE_PPM)) revert BadParams();
                if (!isOwner && r != 0 && r < live[t]) revert RateCut();
                live[t] = r;
            }
            scoreOf[closureId][i] = scores[i];
        }
        noteOf[closureId] = note;
        emit RatesSet(closureId, ratesPpm, scores, note);
    }

    /// Anyone, after the close: record each stock's price as it stood at the bell. The feed keeps moving after the
    /// close (post-market, overnight), so the caller names the feed round that was live at closesAt, one per market,
    /// and the contract checks it. Who locks, and when, cannot change the reference price.
    function lock(uint80[] calldata rounds) external {
        uint256 id = currentClosure;
        Closure storage c = _closures[id];
        if (c.phase != Phase.Open || block.timestamp < c.closesAt) revert WrongPhase();
        // Too late: nobody locked over the whole closure. Refund rather than settle a closure nobody ran.
        if (block.timestamp >= c.opensAt) return _void(id);
        uint256 n = _markets.length;
        if (rounds.length != n) revert BadParams();
        for (uint256 i; i < n; i++) {
            (int256 a, uint256 u) = _priceAt(i, rounds[i], c.closesAt);
            if (a <= 0 || u + maxPriceAge < c.closesAt) return _void(id);
            refPrice[id][i] = uint256(a);
        }
        c.phase = Phase.Locked;
        emit ClosureLocked(id);
    }

    /// Anyone, from 30 minutes after the open: record each stock's price as it stood at settlesAt and fix what the
    /// pool owes. As with lock, the caller names the feed round live at settlesAt, so the moment of the call within
    /// finalizeWindow cannot move the payout.
    function finalize(uint80[] calldata rounds) external {
        uint256 id = currentClosure;
        Closure storage c = _closures[id];
        if (c.phase != Phase.Locked || block.timestamp < c.settlesAt) revert WrongPhase();
        if (block.timestamp > c.settlesAt + finalizeWindow) return _void(id);
        uint256 n = _markets.length;
        if (rounds.length != n) revert BadParams();
        uint256 owed;
        for (uint256 i; i < n; i++) {
            // No freshness check: a feed that has not moved since the close is within its deviation threshold,
            // far inside every deductible, so its last answer is still the right one to settle on.
            (int256 a,) = _priceAt(i, rounds[i], c.settlesAt);
            if (a <= 0) return _void(id);
            uint256 p = uint256(a);
            openPrice[id][i] = p;
            uint256 ref = refPrice[id][i];
            for (uint256 t; t < TIERS; t++) {
                uint256 cov = _bucket[id][i][t];
                if (cov != 0) owed += cov * payoutRatioWad(ref, p, t) / WAD;
            }
        }
        c.owed = SafeCast.toUint128(owed);
        unpaidOwed += owed;
        c.phase = Phase.Finalized;
        emit ClosureFinalized(id, owed);
    }

    /// Owner can call off a closure before it locks. Every premium is refunded.
    function voidClosure() external onlyOwner {
        if (_closures[currentClosure].phase != Phase.Open) revert WrongPhase();
        _void(currentClosure);
    }

    function _void(uint256 id) private {
        Closure storage c = _closures[id];
        c.phase = Phase.Voided;
        c.owed = c.premiums;
        unpaidOwed += c.premiums;
        emit ClosureVoided(id, c.premiums);
    }

    // ---------------------------------------------------------------- cover

    function buyCover(uint256 market, uint256 covered, uint256 tier, uint256 maxPremium)
        external
        nonReentrant
        returns (uint256 policyId)
    {
        if (covered > holdingsValue(msg.sender, market)) revert OverHoldings();
        return _buy(msg.sender, market, covered, tier, maxPremium, false);
    }

    function cancelCover(uint256 policyId) external nonReentrant {
        Policy storage p = _policies[policyId];
        if (p.holder != msg.sender) revert NotHolder();
        _salesOpen(p.closureId);
        if (p.status != Status.Active) revert WrongPhase();
        uint256 refund = _release(policyId, Status.Refunded);
        policyFor[p.closureId][p.holder][p.market] = 0;
        _usdc.safeTransfer(p.holder, refund);
        emit CoverCancelled(policyId, p.holder, refund);
    }

    /// Renew every closure, within a monthly budget. Covered is capped at holdings when the keeper renews.
    function setAutopilot(uint256 market, uint256 covered, uint256 tier, uint256 monthlyBudget) external {
        if (market >= _markets.length) revert BadMarket();
        if (tier >= TIERS) revert BadTier();
        bool on = covered > 0;
        if (on && (covered < MIN_COVER || monthlyBudget < MIN_PREMIUM)) revert TooSmall();
        if (on && !_isAutopilotHolder[msg.sender]) {
            _isAutopilotHolder[msg.sender] = true;
            _autopilotHolders.push(msg.sender);
        }
        autopilotOf[msg.sender][market] = Autopilot(SafeCast.toUint128(covered), SafeCast.toUint128(monthlyBudget), SafeCast.toUint8(tier), on);
        emit AutopilotSet(msg.sender, market, covered, tier, monthlyBudget);
    }

    function renew(address holder, uint256 market) external onlyKeeper nonReentrant returns (uint256 policyId) {
        Autopilot memory a = autopilotOf[holder][market];
        if (!a.on) revert AutopilotOff();
        if (policyFor[currentClosure][holder][market] != 0) revert AlreadyCovered();
        uint256 covered = Math.min(a.covered, holdingsValue(holder, market));
        uint256 month = block.timestamp / MONTH;
        uint256 spent = spentOf[holder][market][month];
        if (spent >= a.monthlyBudget) revert OverBudget();
        policyId = _buy(holder, market, covered, a.tier, a.monthlyBudget - spent, true);
        spentOf[holder][market][month] = spent + _policies[policyId].premium;
    }

    function _salesOpen(uint256 closureId) private view {
        Closure storage c = _closures[closureId];
        if (closureId != currentClosure || c.phase != Phase.Open || block.timestamp >= c.closesAt || salesPaused) {
            revert SalesClosed();
        }
    }

    function _buy(address holder, uint256 market, uint256 covered, uint256 tier, uint256 maxPremium, bool auto_)
        private
        returns (uint256 policyId)
    {
        uint256 id = currentClosure;
        _salesOpen(id);
        if (tier >= TIERS) revert BadTier();
        if (covered < MIN_COVER) revert TooSmall();
        uint256 premium = quote(market, covered, tier);
        if (premium == 0) revert NoQuote();
        if (premium > maxPremium) revert PremiumTooHigh();

        // Replacing an existing policy refunds it first, so capacity counts only the new one.
        uint256 old = policyFor[id][holder][market];
        uint256 refund = old != 0 ? _release(old, Status.Replaced) : 0;

        Closure storage c = _closures[id];
        uint256 maxPay = maxPayout(covered, tier);
        // The old premium left `unearned` but is still in the balance until refunded below.
        uint256 ta = totalAssets();
        ta = ta > refund ? ta - refund : 0;
        if (c.reserved + maxPay > ta * capBps / 10_000) revert OverCapacity();

        c.premiums += SafeCast.toUint128(premium);
        c.reserved += SafeCast.toUint128(maxPay);
        _bucket[id][market][tier] += covered;
        policyId = _policies.length;
        _policies.push(Policy(holder, SafeCast.toUint32(id), SafeCast.toUint8(market), SafeCast.toUint8(tier), Status.Active, auto_, SafeCast.toUint128(covered), SafeCast.toUint128(premium), 0));
        policyFor[id][holder][market] = policyId;
        _policiesOf[holder].push(policyId);
        _policiesIn[id].push(policyId);

        _usdc.safeTransferFrom(holder, address(this), premium);
        if (refund != 0) _usdc.safeTransfer(holder, refund);
        emit CoverBought(policyId, holder, id, market, covered, tier, premium, auto_);
    }

    /// Take an active policy out of its closure's totals. Returns its premium for refund.
    function _release(uint256 policyId, Status to) private returns (uint256) {
        Policy storage p = _policies[policyId];
        Closure storage c = _closures[p.closureId];
        c.premiums -= p.premium;
        c.reserved -= SafeCast.toUint128(maxPayout(p.covered, p.tier));
        _bucket[p.closureId][p.market][p.tier] -= p.covered;
        p.status = to;
        return p.premium;
    }

    // ---------------------------------------------------------------- settlement

    /// Anyone can settle a policy once its closure is finalized or voided. USDC always goes to the holder.
    function claim(uint256 policyId) external nonReentrant returns (uint256) {
        if (!claimable(policyId)) revert NothingToClaim();
        return _claim(policyId);
    }

    /// Settle many policies, skipping any that cannot be settled. The keeper calls this after finalize.
    /// No try/catch on an external self-call: gas estimation would size the outer call so inner ones starve.
    function claimMany(uint256[] calldata ids) external nonReentrant {
        for (uint256 i; i < ids.length; i++) {
            if (claimable(ids[i])) _claim(ids[i]);
        }
    }

    function claimable(uint256 policyId) public view returns (bool) {
        if (policyId == 0 || policyId >= _policies.length) return false;
        Policy storage p = _policies[policyId];
        Phase ph = _closures[p.closureId].phase;
        return p.status == Status.Active && (ph == Phase.Finalized || ph == Phase.Voided);
    }

    function _claim(uint256 policyId) private returns (uint256 amount) {
        Policy storage p = _policies[policyId];
        Closure storage c = _closures[p.closureId];
        if (c.phase == Phase.Finalized) {
            amount = p.covered * payoutRatioWad(refPrice[p.closureId][p.market], openPrice[p.closureId][p.market], p.tier) / WAD;
            p.status = amount > 0 ? Status.Paid : Status.Expired;
        } else {
            amount = p.premium;
            p.status = Status.Refunded;
        }
        p.payout = SafeCast.toUint128(amount);
        if (amount != 0) {
            c.paid += SafeCast.toUint128(amount);
            unpaidOwed -= amount;
            _usdc.safeTransfer(p.holder, amount);
        }
        emit Claimed(policyId, p.holder, amount, p.status);
    }

    // ---------------------------------------------------------------- vault

    /// The vault is frozen from the close until the opening prices are in, so no one trades on weekend news.
    function frozen() public view returns (bool) {
        Closure storage c = _closures[currentClosure];
        return c.phase == Phase.Locked || (c.phase == Phase.Open && block.timestamp >= c.closesAt);
    }

    /// USDC that belongs to underwriters: excludes payouts and refunds owed, and premiums not yet earned.
    function totalAssets() public view override returns (uint256) {
        uint256 bal = _usdc.balanceOf(address(this));
        Closure storage c = _closures[currentClosure];
        uint256 unearned = (c.phase == Phase.Open || c.phase == Phase.Locked) ? c.premiums : 0;
        uint256 out = unpaidOwed + unearned;
        return bal > out ? bal - out : 0;
    }

    /// Assets underwriters can take out now while keeping the current closure's payouts inside the cap.
    function freeAssets() public view returns (uint256) {
        if (frozen()) return 0;
        Closure storage c = _closures[currentClosure];
        uint256 need = c.phase == Phase.Open ? Math.ceilDiv(uint256(c.reserved) * 10_000, capBps) : 0;
        uint256 ta = totalAssets();
        return ta > need ? ta - need : 0;
    }

    function maxDeposit(address a) public view override returns (uint256) {
        return frozen() ? 0 : super.maxDeposit(a);
    }

    function maxMint(address a) public view override returns (uint256) {
        return frozen() ? 0 : super.maxMint(a);
    }

    function maxWithdraw(address owner_) public view override returns (uint256) {
        return Math.min(super.maxWithdraw(owner_), freeAssets());
    }

    function maxRedeem(address owner_) public view override returns (uint256) {
        return Math.min(super.maxRedeem(owner_), _convertToShares(freeAssets(), Math.Rounding.Floor));
    }

    function deposit(uint256 assets, address receiver) public override nonReentrant returns (uint256) {
        return super.deposit(assets, receiver);
    }

    function mint(uint256 shares, address receiver) public override nonReentrant returns (uint256) {
        return super.mint(shares, receiver);
    }

    function withdraw(uint256 assets, address receiver, address owner_) public override nonReentrant returns (uint256) {
        return super.withdraw(assets, receiver, owner_);
    }

    function redeem(uint256 shares, address receiver, address owner_) public override nonReentrant returns (uint256) {
        return super.redeem(shares, receiver, owner_);
    }

    function _decimalsOffset() internal pure override returns (uint8) {
        return 6;
    }

    // ---------------------------------------------------------------- views for the app and the keeper

    function marketCount() external view returns (uint256) {
        return _markets.length;
    }

    function getMarkets() external view returns (Market[] memory) {
        return _markets;
    }

    function closureCount() external view returns (uint256) {
        return _closures.length - 1;
    }

    function getClosure(uint256 id) external view returns (Closure memory) {
        return _closures[id];
    }

    function getPolicy(uint256 id) external view returns (Policy memory) {
        return _policies[id];
    }

    function policyCount() external view returns (uint256) {
        return _policies.length - 1;
    }

    function policiesOf(address holder) external view returns (uint256[] memory) {
        return _policiesOf[holder];
    }

    function policiesIn(uint256 closureId) external view returns (uint256[] memory) {
        return _policiesIn[closureId];
    }

    function autopilotHolders() external view returns (address[] memory) {
        return _autopilotHolders;
    }

    function coveredIn(uint256 closureId, uint256 market) external view returns (uint256[TIERS] memory) {
        return _bucket[closureId][market];
    }

    /// What a policy would pay now, or did pay, against the closing price and `current` (feed decimals).
    function payoutAt(uint256 policyId, uint256 current) external view returns (uint256) {
        Policy storage p = _policies[policyId];
        return p.covered * payoutRatioWad(refPrice[p.closureId][p.market], current, p.tier) / WAD;
    }
}
