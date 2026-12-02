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
    int256 private _answer;
    uint256 private _updatedAt;
    uint80 private _round;
    address public updater;

    event AnswerUpdated(int256 answer, uint256 updatedAt, uint80 round);

    error NotUpdater();
    error BadAnswer();

    constructor(string memory description_, int256 answer_, address owner_) Ownable(owner_) {
        description = description_;
        updater = owner_;
        _set(answer_);
    }

    function decimals() external pure returns (uint8) {
        return 8;
    }

    function setUpdater(address u) external onlyOwner {
        updater = u;
    }

    function setAnswer(int256 answer_) external {
        if (msg.sender != updater && msg.sender != owner()) revert NotUpdater();
        _set(answer_);
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (_round, _answer, _updatedAt, _updatedAt, _round);
    }

    function _set(int256 answer_) private {
        if (answer_ <= 0) revert BadAnswer();
        _answer = answer_;
        _updatedAt = block.timestamp;
        _round++;
        emit AnswerUpdated(answer_, block.timestamp, _round);
    }
}
