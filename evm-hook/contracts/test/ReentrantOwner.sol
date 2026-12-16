// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {MorphHook} from "../MorphHook.sol";

/// @notice A contract vault owner that tries to re-enter the hook when it receives ETH from withdraw.
contract ReentrantOwner {
    MorphHook public immutable hook;
    IPoolManager public immutable pm;
    PoolKey public key;
    bool public reentered;
    bytes public lastError;

    constructor(MorphHook _hook, IPoolManager _pm) {
        hook = _hook;
        pm = _pm;
    }

    function init(PoolKey calldata _key, uint160 sqrtPriceX96) external {
        key = _key;
        pm.initialize(_key, sqrtPriceX96);
    }

    function deposit(uint256 amount0) external payable {
        hook.deposit{value: amount0}(key, amount0, 0);
    }

    function configure(address keeper) external {
        hook.configure(key, keeper, 500, 20000);
    }

    function withdraw() external {
        hook.withdraw(key, address(this));
    }

    receive() external payable {
        if (msg.sender != address(hook)) return;
        try hook.withdraw(key, address(this)) {
            reentered = true;
        } catch (bytes memory e) {
            lastError = e;
        }
    }
}
