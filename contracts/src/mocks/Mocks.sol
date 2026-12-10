// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {AggregatorV3Interface} from "../interfaces/AggregatorV3Interface.sol";

/// Testnet only. Anyone can mint from the faucet.
contract FaucetToken is ERC20 {
    uint8 private immutable _dec;
    uint256 public immutable faucetAmount;

    constructor(string memory name_, string memory symbol_, uint8 decimals_, uint256 faucetAmount_) ERC20(name_, symbol_) {
        _dec = decimals_;
        faucetAmount = faucetAmount_;
    }

    function decimals() public view override returns (uint8) {
        return _dec;
    }

    function faucet() external {
        _mint(msg.sender, faucetAmount);
    }
}

/// Testnet only. A Chainlink-shaped feed that the keeper mirrors from the real Base mainnet NAV feed.
contract MockFeed is AggregatorV3Interface, Ownable {
    string public description;
    uint80 private _round;
    mapping(uint80 => int256) private _answers;
    mapping(uint80 => uint256) private _times;
    address public updater;

    event AnswerUpdated(int256 answer, uint256 updatedAt, uint80 round);

    error NotUpdater();
    error BadAnswer();
    error BadTime();
    error NoData();

    constructor(string memory description_, int256 answer_, address owner_) Ownable(owner_) {
        description = description_;
        updater = owner_;
        _set(answer_, block.timestamp);
    }

    function decimals() external pure returns (uint8) {
        return 8;
    }

    function setUpdater(address u) external onlyOwner {
        updater = u;
    }

    function setAnswer(int256 answer_) external {
        if (msg.sender != updater && msg.sender != owner()) revert NotUpdater();
        _set(answer_, block.timestamp);
    }

    /// Post an answer as of `updatedAt`, no earlier than the last round and no later than now. The keeper uses it to
    /// copy the real feed's price at the bell into the mock, the way the real feed's round history records it.
    function setAnswerAt(int256 answer_, uint256 updatedAt) external {
        if (msg.sender != updater && msg.sender != owner()) revert NotUpdater();
        if (updatedAt > block.timestamp || updatedAt < _times[_round]) revert BadTime();
        _set(answer_, updatedAt);
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (_round, _answers[_round], _times[_round], _times[_round], _round);
    }

    /// Like Chainlink: reverts for a round that does not exist.
    function getRoundData(uint80 r) external view returns (uint80, int256, uint256, uint256, uint80) {
        if (r == 0 || r > _round) revert NoData();
        return (r, _answers[r], _times[r], _times[r], r);
    }

    function _set(int256 answer_, uint256 updatedAt) private {
        if (answer_ <= 0) revert BadAnswer();
        _round++;
        _answers[_round] = answer_;
        _times[_round] = updatedAt;
        emit AnswerUpdated(answer_, updatedAt, _round);
    }
}
