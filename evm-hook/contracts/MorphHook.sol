// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {SqrtPriceMath} from "@uniswap/v4-core/src/libraries/SqrtPriceMath.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {FixedPoint128} from "@uniswap/v4-core/src/libraries/FixedPoint128.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency, CurrencyLibrary} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {LiquidityAmounts} from "@uniswap/v4-periphery/src/libraries/LiquidityAmounts.sol";

/// @title MorphHook (capped beta)
/// @notice One singleton Uniswap v4 hook serving many pools. For each pool it keeps a vault owned by the wallet
///         that initialized the pool. The owner deposits; a keeper (or the owner) can only (a) set the pool's
///         dynamic LP fee inside owner-chosen bounds and (b) reshape the vault's liquidity into up to 8 tick
///         ranges. Funds can only leave the hook through `withdraw`, to an address the owner picks, after the
///         owner's lock. There is no global admin.
/// @dev Permissions: afterInitialize + beforeSwap only (address low bits 0x1080). Liquidity added by anyone
///      else is untouched and works as in any v4 pool.
contract MorphHook is IUnlockCallback {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;
    using CurrencyLibrary for Currency;
    using LPFeeLibrary for uint24;

    // ---------------------------------------------------------------- types

    struct Range {
        int24 tickLower;
        int24 tickUpper;
        uint16 weightBps; // all weights of one reshape sum to 10000
    }

    struct Vault {
        address owner;
        uint24 fee; // current LP fee, hundredths of a bip (2500 = 0.25%)
        uint24 minFee;
        uint24 maxFee;
        bool paused;
        bool registered;
        address keeper;
        uint64 lockUntil;
        address pendingOwner;
        uint64 lastReshape;
        uint40 lastFeeChange;
        // Slow, time-weighted reference price (one slot with lastFeeChange). Only swaps move a v4 price, so the
        // tick seen before the first swap of a block is the tick that was HELD since the previous swap block
        // (obsTick). refTick chases each held tick by at most 1 tick per REF_SECONDS_PER_TICK seconds it was held,
        // so a price only moves the reference in proportion to how long it actually stood. refTime = time up to
        // which that chase has been applied.
        int24 refTick;
        uint48 refTime;
        int24 obsTick;
        uint48 obsBlock;
        // Owner anchor (same slot): the reference is clamped to anchorTick +- maxAnchorDrift, and keeper reshapes
        // need the price inside that band. The owner moves the anchor with ackReference.
        int24 anchorTick;
        uint16 maxAnchorDrift;
        // Movement budget (same slot): total |change| of the reference since the last ack. At 2 * maxAnchorDrift the
        // reference freezes until the owner acks again, so a band cannot be reused forever.
        uint24 refUsed;
        // Ticks where the vault has liquidity: up to 8 packed (lower, upper) pairs, 5 in coverA and 3 in coverB.
        // The reference only advances while the held price sits inside one of them.
        uint256 coverA;
        uint256 coverB;
        uint256 idle0; // vault tokens held by the hook, not in a position
        uint256 idle1;
        uint256 deposited0; // total deposited since the last withdraw (beta cap applies to this)
        uint256 deposited1;
        uint256 feesEarned0; // swap fees collected by the vault's positions (lifetime)
        uint256 feesEarned1;
        uint256 claim0; // vault tokens held as PoolManager ERC6909 claims (after `exit`)
        uint256 claim1;
    }

    // ---------------------------------------------------------------- constants

    uint24 internal constant FEE_FLOOR = 100; // 0.01%
    uint24 internal constant FEE_CEILING = 50_000; // 5%
    uint24 internal constant DEFAULT_MIN_FEE = 500;
    uint24 internal constant DEFAULT_MAX_FEE = 20_000;
    uint256 internal constant MAX_RANGES = 8;
    int24 internal constant MAX_TICK_DISTANCE = 20_000;
    uint64 internal constant MIN_RESHAPE_INTERVAL = 60;
    uint64 internal constant MIN_FEE_INTERVAL = 300;
    /// @notice The reference moves toward the observed price by at most MAX_REF_MOVE ticks per REF_PERIOD
    ///         (30 ticks / 5 min ~ 0.3% per 5 min ~ 3.6% per hour). Time-based, so walking it costs real time.
    int24 internal constant MAX_REF_MOVE = 30;
    uint64 internal constant REF_PERIOD = 300;
    uint256 internal constant REF_SECONDS_PER_TICK = 10; // REF_PERIOD / MAX_REF_MOVE
    /// @notice Keeper reshapes: ranges within CORE_SPACINGS tickSpacings of the reference tick must carry at least
    ///         MIN_CORE_BPS of the weight of each currency they place.
    uint256 internal constant MIN_CORE_BPS = 2000;
    int24 internal constant CORE_SPACINGS = 4;
    /// @notice A range counts as core only if it is at most this many tickSpacings wide.
    int24 internal constant CORE_MAX_WIDTH_SPACINGS = 8;
    /// @notice Keeper reshapes are at least this far apart (the owner is exempt and only waits MIN_RESHAPE_INTERVAL).
    uint64 internal constant MIN_KEEPER_RESHAPE_INTERVAL = 600;
    /// @notice Away from the reference, the keeper's ranges touching the gap around price and reference (the "edges")
    ///         carry at least this share of each currency's weight.
    uint256 internal constant MIN_EDGE_BPS = 1000;
    /// @notice Anchor band: default and allowed range for maxAnchorDrift (ticks).
    uint16 internal constant DEFAULT_ANCHOR_DRIFT = 300;
    uint16 internal constant MIN_ANCHOR_DRIFT = 60;
    uint16 internal constant MAX_ANCHOR_DRIFT = 2000;

    uint8 internal constant ACTION_RESHAPE = 0; // also withdraw (empty ranges, take everything)
    uint8 internal constant ACTION_EXIT = 1; // remove all, keep as ERC6909 claims
    uint8 internal constant ACTION_CLAIM = 2; // burn claims, take one currency to `to`
    uint256 internal constant BPS = 10_000;

    /// @dev transient-storage reentrancy slot (Cancun)
    bytes32 internal constant LOCK_SLOT = keccak256("morph.hook.lock");

    // ---------------------------------------------------------------- immutables / storage

    IPoolManager public immutable poolManager;
    uint24 public immutable defaultFee;
    /// @notice Beta cap: max total deposited per vault, per side (currency0 / currency1), in raw token units.
    ///         Native ETH is always currency0 in v4, so betaCap0 is the ETH cap on native pools.
    uint256 public immutable betaCap0;
    uint256 public immutable betaCap1;
    /// @notice Beta admin. It can ONLY manage who may register pools during the beta and open the beta (one way).
    ///         It cannot touch funds, fees, keepers, ranges or any vault setting.
    address public immutable admin;
    bool public betaOpen;
    mapping(address => bool) public allowedInitializer;

    mapping(PoolId => Vault) internal _vaults;
    mapping(PoolId => Range[]) internal _ranges;
    mapping(PoolId => uint128[]) internal _liquidity;

    // ---------------------------------------------------------------- events

    event PoolRegistered(PoolId indexed poolId, address indexed owner, Currency currency0, Currency currency1, uint24 fee);
    event Configured(PoolId indexed poolId, address keeper, uint24 minFee, uint24 maxFee);
    event FeeSet(PoolId indexed poolId, uint24 oldFee, uint24 newFee, address by);
    event Deposited(PoolId indexed poolId, address indexed from, uint256 amount0, uint256 amount1);
    event Reshaped(
        PoolId indexed poolId,
        Range[] ranges,
        uint128[] liquidityPerRange,
        uint256 idle0,
        uint256 idle1,
        uint256 fees0,
        uint256 fees1
    );
    event Withdrawn(PoolId indexed poolId, address indexed to, uint256 amount0, uint256 amount1);
    event LockExtended(PoolId indexed poolId, uint64 lockUntil);
    event PausedSet(PoolId indexed poolId, bool paused);
    event OwnershipTransferStarted(PoolId indexed poolId, address indexed from, address indexed to);
    event OwnershipTransferred(PoolId indexed poolId, address indexed from, address indexed to);
    event Exited(PoolId indexed poolId, uint256 amount0, uint256 amount1);
    event Claimed(PoolId indexed poolId, Currency indexed currency, address indexed to, uint256 amount);
    event InitializerAllowed(address indexed account, bool allowed);
    event BetaOpened();
    event AnchorSet(PoolId indexed poolId, int24 anchorTick, uint16 maxAnchorDrift);

    // ---------------------------------------------------------------- errors

    error NotPoolManager();
    error NotOwner();
    error NotKeeperOrOwner();
    error NotPendingOwner();
    error UnknownPool();
    error NotDynamicFee();
    error Reentrancy();
    error IsPaused();
    error BadFee();
    error TooSoon();
    error BadRanges();
    error PriceOutOfBand();
    error Locked();
    error LockNotIncreased();
    error BadAmount();
    error CapExceeded();
    error TransferFailed();
    error ZeroAddress();
    error AnchorDrift();
    error EdgeGap();
    error BadDrift();
    error SideRule();
    error CoreTooThin();
    error NotAdmin();
    error NotAllowed();
    error BetaIsOpen();
    error NotExited();
    error WrongCurrency();
    error KeeperTooSoon();

    // ---------------------------------------------------------------- modifiers

    modifier onlyPoolManager() {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        _;
    }

    /// @dev Every external state-changing entry point that moves tokens takes this lock, so a token callback,
    ///      an ETH receiver or anything else cannot re-enter. The only re-entry path is PoolManager calling
    ///      `unlockCallback` during our own `unlock`, which is checked by msg.sender.
    modifier nonReentrant() {
        bytes32 slot = LOCK_SLOT;
        uint256 locked;
        assembly ("memory-safe") {
            locked := tload(slot)
        }
        if (locked != 0) revert Reentrancy();
        assembly ("memory-safe") {
            tstore(slot, 1)
        }
        _;
        assembly ("memory-safe") {
            tstore(slot, 0)
        }
    }

    function _vault(PoolKey calldata key, bool ownerOnly) internal view returns (PoolId id, Vault storage v) {
        id = key.toId();
        v = _vaults[id];
        if (!v.registered) revert UnknownPool();
        if (ownerOnly) {
            if (msg.sender != v.owner) revert NotOwner();
        } else if (msg.sender != v.owner && msg.sender != v.keeper) {
            revert NotKeeperOrOwner();
        }
    }

    // ---------------------------------------------------------------- constructor

    /// @param _admin beta admin (allow-list only). Passed explicitly because CREATE2 deployers are msg.sender.
    constructor(IPoolManager _poolManager, address _admin, uint24 _defaultFee, uint256 _betaCap0, uint256 _betaCap1) {
        if (_defaultFee < DEFAULT_MIN_FEE || _defaultFee > DEFAULT_MAX_FEE) revert BadFee();
        if (_admin == address(0)) revert ZeroAddress();
        poolManager = _poolManager;
        admin = _admin;
        defaultFee = _defaultFee;
        betaCap0 = _betaCap0;
        betaCap1 = _betaCap1;
        // The address must encode exactly these permissions (mined with CREATE2), or deployment reverts.
        Hooks.validateHookPermissions(
            IHooks(address(this)),
            Hooks.Permissions({
                beforeInitialize: false,
                afterInitialize: true,
                beforeAddLiquidity: false,
                afterAddLiquidity: false,
                beforeRemoveLiquidity: false,
                afterRemoveLiquidity: false,
                beforeSwap: true,
                afterSwap: false,
                beforeDonate: false,
                afterDonate: false,
                beforeSwapReturnDelta: false,
                afterSwapReturnDelta: false,
                afterAddLiquidityReturnDelta: false,
                afterRemoveLiquidityReturnDelta: false
            })
        );
    }

    /// @dev Only PoolManager pays this contract ETH outside `deposit` (when we `take` native currency).
    receive() external payable {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
    }

    // ---------------------------------------------------------------- hook callbacks

    /// @notice Registers the pool. Owner = `sender`, i.e. whoever called PoolManager.initialize. If a router
    ///         (e.g. PositionManager) initializes, the router becomes owner and the vault is unusable, so the
    ///         owner's wallet must call PoolManager.initialize directly.
    function afterInitialize(address sender, PoolKey calldata key, uint160, int24 tick)
        external
        onlyPoolManager
        returns (bytes4)
    {
        // Without the dynamic flag the fee override in beforeSwap would be ignored: refuse such pools.
        if (!key.fee.isDynamicFee()) revert NotDynamicFee();
        // capped beta: only allow-listed wallets may register pools until the admin opens the beta
        if (!betaOpen && !allowedInitializer[sender]) revert NotAllowed();
        PoolId id = key.toId();
        Vault storage v = _vaults[id]; // PoolManager guarantees a pool is initialized once
        v.owner = sender;
        v.fee = defaultFee;
        v.minFee = DEFAULT_MIN_FEE;
        v.maxFee = DEFAULT_MAX_FEE;
        v.registered = true;
        // the initialize price is the first reference and observation
        v.refTick = tick;
        v.obsTick = tick;
        v.refTime = uint48(block.timestamp);
        v.obsBlock = uint48(block.number);
        v.anchorTick = tick;
        v.maxAnchorDrift = DEFAULT_ANCHOR_DRIFT;
        // Mirror the fee into slot0 so StateView readers see it (beforeSwap overrides it anyway).
        poolManager.updateDynamicLPFee(key, defaultFee);
        emit PoolRegistered(id, sender, key.currency0, key.currency1, defaultFee);
        return IHooks.afterInitialize.selector;
    }

    /// @notice Every swap pays the vault's current fee. Returns no delta: the hook never touches swap amounts.
    /// @dev Also feeds the reference, once per block: the pre-swap tick is the tick held since the previous swap
    ///      block. refTick chases it for the time elapsed, but only if the vault had liquidity at that tick (a price
    ///      held where the vault provides nothing moves nothing), and never beyond the owner's anchor band. Swaps
    ///      inside a block add no weight; nothing sent in the current block can change what is recorded.
    function beforeSwap(address, PoolKey calldata key, SwapParams calldata, bytes calldata)
        external
        onlyPoolManager
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        PoolId id = key.toId();
        Vault storage v = _vaults[id];
        if (v.obsBlock != block.number) {
            (, int24 held,,) = poolManager.getSlot0(id); // pre-swap tick = tick held since the last swap block
            (v.refTick, v.refTime, v.refUsed) = _refNow(v, held);
            v.obsTick = held;
            v.obsBlock = uint48(block.number);
        }
        return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, v.fee | LPFeeLibrary.OVERRIDE_FEE_FLAG);
    }

    /// @dev Moves `ref` toward `obs` (the tick held since `since`) by at most one tick per REF_SECONDS_PER_TICK.
    ///      If it reaches `obs` the clock resets to now (no banked allowance: a long quiet period cannot be spent on
    ///      a sudden jump); otherwise only the time used is consumed (carry < REF_SECONDS_PER_TICK seconds).
    function _advanceRef(int24 ref, uint48 since, int24 obs) internal view returns (int24, uint48) {
        uint256 allowed = (block.timestamp - since) / REF_SECONDS_PER_TICK;
        uint256 dist = obs > ref ? uint256(int256(obs) - ref) : uint256(int256(ref) - obs);
        if (dist <= allowed) return (obs, uint48(block.timestamp));
        int24 step = int24(int256(allowed)); // allowed < dist <= 2 * 887272, fits int24
        return (obs > ref ? ref + step : ref - step, uint48(since + allowed * REF_SECONDS_PER_TICK));
    }

    /// @dev Reference as of now for a pool whose current tick is `spot`. If a swap already ran in this block the
    ///      stored value is used (the price may have been moved in this block). Otherwise `spot` has been held since
    ///      the last swap block: it moves the reference only if the vault has liquidity at `spot`; if not, the
    ///      elapsed time is dropped. The result stays inside the anchor band and within the movement budget.
    function _refNow(Vault storage v, int24 spot) internal view returns (int24 r, uint48 t, uint24 used) {
        r = v.refTick;
        used = v.refUsed;
        if (v.obsBlock == block.number) return (r, v.refTime, used);
        t = uint48(block.timestamp);
        if (_covered(v, spot)) (r, t) = _advanceRef(r, v.refTime, spot);
        int24 drift = int24(uint24(v.maxAnchorDrift));
        // budget: cumulative |movement| since the last ack is capped at 2 * maxAnchorDrift (then the reference freezes)
        int24 left = int24(used) >= 2 * drift ? int24(0) : 2 * drift - int24(used);
        int24 moved = r - v.refTick;
        if (moved > left) (r, t) = (v.refTick + left, uint48(block.timestamp));
        if (-moved > left) (r, t) = (v.refTick - left, uint48(block.timestamp));
        // the anchor band always applies (also after the owner narrows it)
        if (r < v.anchorTick - drift) (r, t) = (v.anchorTick - drift, uint48(block.timestamp));
        if (r > v.anchorTick + drift) (r, t) = (v.anchorTick + drift, uint48(block.timestamp));
        moved = r - v.refTick;
        used += uint24(moved < 0 ? -moved : moved);
    }

    /// @dev Store the reference as of now (before the vault's coverage changes, so the new coverage only counts
    ///      from now on).
    function _syncRef(Vault storage v, int24 spot) internal {
        (v.refTick, v.refTime, v.refUsed) = _refNow(v, spot);
    }

    function _covered(Vault storage v, int24 t) internal view returns (bool) {
        uint256 a = v.coverA;
        uint256 b = v.coverB;
        for (uint256 i; i < MAX_RANGES; ++i) {
            uint256 w = i < 5 ? a >> (48 * i) : b >> (48 * (i - 5));
            int24 lo = int24(uint24(w));
            int24 hi = int24(uint24(w >> 24));
            if (lo < hi && lo <= t && t < hi) return true;
        }
        return false;
    }

    /// @dev Records where the vault provides liquidity, for the reference rule. Keeper ranges count only if they are
    ///      dense: at most `maxWidth` ticks wide (8 spacings) and >= MIN_EDGE_BPS of the weight, so a thin, wide range
    ///      cannot be used to walk the reference cheaply. The owner's ranges all count (`maxWidth` = max).
    function _setCover(Vault storage v, Range[] memory rs, uint128[] memory liq, int24 maxWidth) internal {
        uint256 a;
        uint256 b;
        for (uint256 i; i < rs.length; ++i) {
            if (liq[i] == 0) continue;
            if (maxWidth != type(int24).max && (rs[i].tickUpper - rs[i].tickLower > maxWidth || rs[i].weightBps < MIN_EDGE_BPS)) continue;
            uint256 w = uint256(uint24(rs[i].tickLower)) | (uint256(uint24(rs[i].tickUpper)) << 24);
            if (i < 5) a |= w << (48 * i);
            else b |= w << (48 * (i - 5));
        }
        v.coverA = a;
        v.coverB = b;
    }

    // ---------------------------------------------------------------- beta allow-list (admin)

    /// @notice During the beta, only allow-listed wallets can register pools. Admin cannot do anything else.
    function setAllowedInitializer(address account, bool allowed) external {
        if (msg.sender != admin) revert NotAdmin();
        if (betaOpen) revert BetaIsOpen();
        allowedInitializer[account] = allowed;
        emit InitializerAllowed(account, allowed);
    }

    /// @notice One way: after this anyone can register pools (caps still apply per vault).
    function openBeta() external {
        if (msg.sender != admin) revert NotAdmin();
        if (betaOpen) revert BetaIsOpen();
        betaOpen = true;
        emit BetaOpened();
    }

    // ---------------------------------------------------------------- owner actions

    function configure(PoolKey calldata key, address keeper, uint24 minFee, uint24 maxFee) external {
        (PoolId id, Vault storage v) = _vault(key, true);
        if (minFee < FEE_FLOOR || maxFee > FEE_CEILING || minFee > maxFee) revert BadFee();
        v.keeper = keeper;
        v.minFee = minFee;
        v.maxFee = maxFee;
        emit Configured(id, keeper, minFee, maxFee);
        // keep the live fee inside the new bounds
        uint24 old = v.fee;
        uint24 clamped = old < minFee ? minFee : (old > maxFee ? maxFee : old);
        if (clamped != old) _applyFee(key, id, v, clamped);
    }

    /// @notice Adds tokens to the vault's idle balance. Native ETH (currency0 == 0) must come as msg.value.
    function deposit(PoolKey calldata key, uint256 amount0, uint256 amount1) external payable nonReentrant {
        (PoolId id, Vault storage v) = _vault(key, true);
        if (amount0 == 0 && amount1 == 0) revert BadAmount();
        if (key.currency0.isAddressZero()) {
            if (msg.value != amount0) revert BadAmount();
        } else if (msg.value != 0) {
            revert BadAmount();
        }
        if (v.deposited0 + amount0 > betaCap0 || v.deposited1 + amount1 > betaCap1) revert CapExceeded();
        // effects first; the pull below re-verifies the exact amount arrived (fee-on-transfer is rejected)
        v.deposited0 += amount0;
        v.deposited1 += amount1;
        v.idle0 += amount0;
        v.idle1 += amount1;
        if (amount0 > 0 && !key.currency0.isAddressZero()) _pullExact(key.currency0, amount0);
        if (amount1 > 0) _pullExact(key.currency1, amount1);
        emit Deposited(id, msg.sender, amount0, amount1);
    }

    /// @notice Removes all of the vault's liquidity and sends everything (principal, fees, idle, claims) to `to`.
    ///         Works while paused; only the owner's lock can delay it. Convenience path: it moves both tokens in one
    ///         transaction, so a token that cannot be transferred makes it revert. Then use `exit` + `claim`.
    function withdraw(PoolKey calldata key, address to) external nonReentrant {
        (PoolId id, Vault storage v) = _vault(key, true);
        if (to == address(0)) revert ZeroAddress();
        if (block.timestamp < v.lockUntil) revert Locked();
        if (_ranges[id].length > 0 || v.claim0 > 0 || v.claim1 > 0) {
            _syncRef(v, _tick(id));
            poolManager.unlock(abi.encode(ACTION_RESHAPE, abi.encode(key, new Range[](0), true)));
        }
        uint256 a0 = v.idle0;
        uint256 a1 = v.idle1;
        v.idle0 = 0;
        v.idle1 = 0;
        v.deposited0 = 0;
        v.deposited1 = 0;
        emit Withdrawn(id, to, a0, a1);
        if (a0 > 0) key.currency0.transfer(to, a0);
        if (a1 > 0) key.currency1.transfer(to, a1);
    }

    /// @notice Removes all liquidity WITHOUT moving any token: the proceeds stay in PoolManager as ERC6909 claims
    ///         owned by the hook for this vault (`claimsOf`). Pauses the vault. Works even when a token blocks the
    ///         hook (blacklist, pause), so the other token can always be claimed.
    function exit(PoolKey calldata key) external nonReentrant {
        (PoolId id, Vault storage v) = _vault(key, true);
        if (block.timestamp < v.lockUntil) revert Locked();
        if (_ranges[id].length > 0) {
            _syncRef(v, _tick(id));
            poolManager.unlock(abi.encode(ACTION_EXIT, abi.encode(key)));
        }
        v.paused = true;
        emit PausedSet(id, true);
        emit Exited(id, v.idle0 + v.claim0, v.idle1 + v.claim1);
    }

    /// @notice Sends one currency to `to`: its claims straight from PoolManager (burn + take, in its own unlock),
    ///         then the hook-held idle part if the token lets the hook transfer it (if not, that part stays idle and
    ///         can be claimed later). Only once no liquidity is placed (`exit` first).
    function claim(PoolKey calldata key, Currency currency, address to) external nonReentrant {
        (PoolId id, Vault storage v) = _vault(key, true);
        if (to == address(0)) revert ZeroAddress();
        if (block.timestamp < v.lockUntil) revert Locked();
        if (_ranges[id].length > 0) revert NotExited();
        bool zero = currency == key.currency0;
        if (!zero && !(currency == key.currency1)) revert WrongCurrency();
        uint256 c = zero ? v.claim0 : v.claim1;
        uint256 i = zero ? v.idle0 : v.idle1;
        if (zero) {
            v.claim0 = 0;
            v.idle0 = 0;
            v.deposited0 = 0;
        } else {
            v.claim1 = 0;
            v.idle1 = 0;
            v.deposited1 = 0;
        }
        if (c > 0) poolManager.unlock(abi.encode(ACTION_CLAIM, abi.encode(currency, to, c)));
        if (i > 0 && !_trySend(currency, to, i)) {
            // token refuses the hook as sender: keep it idle, claimable later
            if (zero) v.idle0 = i;
            else v.idle1 = i;
            i = 0;
        }
        emit Claimed(id, currency, to, c + i);
    }

    /// @notice Owner confirms the current reference as the new anchor (after a genuine market move). Keeper
    ///         reshapes need the price within maxAnchorDrift of the anchor, and the reference never leaves that band.
    function ackReference(PoolKey calldata key) external {
        (PoolId id, Vault storage v) = _vault(key, true);
        _syncRef(v, _tick(id));
        v.anchorTick = v.refTick;
        v.refUsed = 0;
        emit AnchorSet(id, v.anchorTick, v.maxAnchorDrift);
    }

    function setMaxAnchorDrift(PoolKey calldata key, uint16 maxDrift) external {
        (PoolId id, Vault storage v) = _vault(key, true);
        if (maxDrift < MIN_ANCHOR_DRIFT || maxDrift > MAX_ANCHOR_DRIFT) revert BadDrift();
        _syncRef(v, _tick(id));
        v.maxAnchorDrift = maxDrift;
        _syncRef(v, _tick(id)); // re-clamp to the new band
        emit AnchorSet(id, v.anchorTick, maxDrift);
    }

    function extendLock(PoolKey calldata key, uint64 until) external {
        (PoolId id, Vault storage v) = _vault(key, true);
        if (until <= v.lockUntil) revert LockNotIncreased();
        v.lockUntil = until;
        emit LockExtended(id, until);
    }

    function pause(PoolKey calldata key) external {
        (PoolId id, Vault storage v) = _vault(key, true);
        v.paused = true;
        emit PausedSet(id, true);
    }

    function unpause(PoolKey calldata key) external {
        (PoolId id, Vault storage v) = _vault(key, true);
        v.paused = false;
        emit PausedSet(id, false);
    }

    /// @notice Two-step ownership transfer: the new owner must call acceptOwnership.
    function transferOwnership(PoolKey calldata key, address newOwner) external {
        (PoolId id, Vault storage v) = _vault(key, true);
        v.pendingOwner = newOwner;
        emit OwnershipTransferStarted(id, msg.sender, newOwner);
    }

    function acceptOwnership(PoolKey calldata key) external {
        PoolId id = key.toId();
        Vault storage v = _vaults[id];
        if (!v.registered) revert UnknownPool();
        if (msg.sender != v.pendingOwner) revert NotPendingOwner();
        emit OwnershipTransferred(id, v.owner, msg.sender);
        v.owner = msg.sender;
        v.pendingOwner = address(0);
        // the previous owner's keeper must not keep powers under the new owner
        v.keeper = address(0);
        emit Configured(id, address(0), v.minFee, v.maxFee);
    }

    // ---------------------------------------------------------------- keeper actions

    /// @notice Changes the LP fee: inside [minFee, maxFee], at most x2 or /2 per call, at most once per 5 min.
    function setFee(PoolKey calldata key, uint24 fee) external {
        (PoolId id, Vault storage v) = _vault(key, false);
        if (v.paused) revert IsPaused();
        uint24 old = v.fee;
        if (fee < v.minFee || fee > v.maxFee || fee > 2 * uint256(old) || 2 * uint256(fee) < old) revert BadFee();
        if (block.timestamp < uint256(v.lastFeeChange) + MIN_FEE_INTERVAL) revert TooSoon();
        _applyFee(key, id, v, fee);
    }

    /// @notice Moves ALL of the vault's liquidity into `ranges`. No swaps: each range only receives what it can
    ///         hold at the current price; the rest stays idle in the hook. Reverts unless the pool price is
    ///         inside [minSqrtPriceX96, maxSqrtPriceX96].
    /// @dev The caller's band alone does not stop a compromised keeper (it picks the band). Keeper reshapes are
    ///      therefore also bound to the slow on-chain reference (see _checkKeeperRanges). The owner skips those
    ///      reference rules: it is the owner's own money.
    function reshape(PoolKey calldata key, Range[] calldata ranges, uint160 minSqrtPriceX96, uint160 maxSqrtPriceX96)
        external
        nonReentrant
    {
        (PoolId id, Vault storage v) = _vault(key, false);
        if (v.paused) revert IsPaused();
        if (block.timestamp < uint256(v.lastReshape) + MIN_RESHAPE_INTERVAL) revert TooSoon();

        (uint160 sqrtPriceX96, int24 tick,,) = poolManager.getSlot0(id);
        if (sqrtPriceX96 < minSqrtPriceX96 || sqrtPriceX96 > maxSqrtPriceX96) revert PriceOutOfBand();

        uint256 n = ranges.length;
        if (n == 0 || n > MAX_RANGES) revert BadRanges();
        uint256 weightSum;
        for (uint256 i; i < n; ++i) {
            Range calldata r = ranges[i];
            if (
                r.weightBps == 0 || r.tickLower >= r.tickUpper || r.tickLower % key.tickSpacing != 0
                    || r.tickUpper % key.tickSpacing != 0 || r.tickLower < tick - MAX_TICK_DISTANCE
                    || r.tickUpper > tick + MAX_TICK_DISTANCE || r.tickLower < TickMath.MIN_TICK
                    || r.tickUpper > TickMath.MAX_TICK
            ) revert BadRanges();
            weightSum += r.weightBps;
        }
        if (weightSum != BPS) revert BadRanges();
        _syncRef(v, tick);
        if (msg.sender != v.owner) {
            if (block.timestamp < uint256(v.lastReshape) + MIN_KEEPER_RESHAPE_INTERVAL) revert KeeperTooSoon();
            int24 drift = int24(uint24(v.maxAnchorDrift));
            if (tick < v.anchorTick - drift || tick > v.anchorTick + drift) revert AnchorDrift();
            int24 d = int24(v.minFee / 100); // fee-bounded distance in ticks (1 tick = 1 bp = 100 pips)
            _checkKeeperRanges(ranges, tick, v.refTick, key.tickSpacing, d > 0 ? d : int24(1));
        }

        v.lastReshape = uint64(block.timestamp);
        poolManager.unlock(abi.encode(ACTION_RESHAPE, abi.encode(key, ranges, msg.sender == v.owner)));
    }

    /// @dev Keeper-only rules. Invariants: (a) the vault never quotes better than the slow reference `ref`: it only
    ///      bids at or below min(tick, ref) and asks at or above max(tick, ref), except inside a straddle when price
    ///      and reference are within d = minFee/100 ticks (covered by the swap fee); (b) the vault is never
    ///      gapped around the price: near the reference a narrow straddle holds the price, away from it the bids
    ///      and asks start right at the edges of the gap, so moving the price always trades against the vault.
    ///  1. Bid (tickUpper <= tick): tickUpper <= min(tick, ref). Ask (tickLower > tick): tickLower >= max(tick+1, ref).
    ///  2. Range holding the price: only when |tick - ref| <= d, and it must hold ref too.
    ///  3. Every range within MAX_TICK_DISTANCE of ref.
    ///  4. Near (|tick - ref| <= d): narrow straddles (<= CORE_MAX_WIDTH_SPACINGS wide) carry >= MIN_CORE_BPS of each
    ///     currency's weight. Away: a bid ending exactly at floor(min(tick, ref)) and an ask starting exactly at
    ///     ceil(max(tick+1, ref)) (aligned to m) carry >= MIN_EDGE_BPS of each currency's weight.
    function _checkKeeperRanges(Range[] calldata ranges, int24 tick, int24 ref, int24 m, int24 d) internal pure {
        bool near = tick - ref <= d && ref - tick <= d;
        int24 lo = tick < ref ? tick : ref;
        int24 hi = tick + 1 > ref ? tick + 1 : ref;
        int24 bidEdge = _floorTo(lo, m);
        int24 askEdge = _ceilTo(hi, m);
        uint256 w0;
        uint256 w1;
        uint256 edge0;
        uint256 edge1;
        uint256 core;
        for (uint256 i; i < ranges.length; ++i) {
            Range calldata r = ranges[i];
            if (r.tickLower < ref - MAX_TICK_DISTANCE || r.tickUpper > ref + MAX_TICK_DISTANCE) revert BadRanges();
            uint256 w = r.weightBps;
            bool narrow = r.tickUpper - r.tickLower <= CORE_MAX_WIDTH_SPACINGS * m; // only narrow ranges count as core / edge
            if (r.tickUpper <= tick) {
                if (r.tickUpper > lo) revert SideRule(); // bid above the reference
                w1 += w;
                if (r.tickUpper == bidEdge && narrow) edge1 += w;
            } else if (r.tickLower > tick) {
                if (r.tickLower < hi) revert SideRule(); // ask below the reference
                w0 += w;
                if (r.tickLower == askEdge && narrow) edge0 += w;
            } else {
                if (!near || ref < r.tickLower || ref >= r.tickUpper) revert SideRule();
                w0 += w;
                w1 += w;
                if (narrow) core += w;
            }
        }
        if (near) {
            if (core == 0 || core * BPS < MIN_CORE_BPS * w0 || core * BPS < MIN_CORE_BPS * w1) revert CoreTooThin();
        } else if (edge0 == 0 || edge1 == 0 || edge0 * BPS < MIN_EDGE_BPS * w0 || edge1 * BPS < MIN_EDGE_BPS * w1) {
            revert EdgeGap();
        }
    }

    function _floorTo(int24 t, int24 m) internal pure returns (int24) {
        int24 q = t / m;
        if (t < 0 && t % m != 0) q -= 1;
        return q * m;
    }

    function _ceilTo(int24 t, int24 m) internal pure returns (int24) {
        int24 q = t / m;
        if (t > 0 && t % m != 0) q += 1;
        return q * m;
    }

    function _tick(PoolId id) internal view returns (int24 t) {
        (, t,,) = poolManager.getSlot0(id);
    }

    /// @dev Reference as of now (view).
    function _referenceTick(Vault storage v, int24 spot) internal view returns (int24 r) {
        (r,,) = _refNow(v, spot);
    }

    // ---------------------------------------------------------------- unlock callback

    /// @dev Only PoolManager can call this, and PoolManager only calls back the contract that called `unlock`,
    ///      i.e. this hook from reshape/withdraw/exit/claim. Price cannot move inside (no swaps here).
    function unlockCallback(bytes calldata data) external onlyPoolManager returns (bytes memory) {
        (uint8 action, bytes memory body) = abi.decode(data, (uint8, bytes));
        if (action == ACTION_CLAIM) {
            (Currency currency, address to, uint256 amount) = abi.decode(body, (Currency, address, uint256));
            poolManager.burn(address(this), currency.toId(), amount);
            poolManager.take(currency, to, amount);
            return "";
        }
        if (action == ACTION_EXIT) {
            PoolKey memory k = abi.decode(body, (PoolKey));
            _exit(k, k.toId());
            return "";
        }
        (PoolKey memory key, Range[] memory newRanges, bool byOwner) = abi.decode(body, (PoolKey, Range[], bool));
        PoolId id = key.toId();
        Vault storage v = _vaults[id];

        // 1) Remove every position of this vault; collected fees are compounded into idle. Claims left by an
        //    earlier `exit` are folded back in (burning them credits us like removed liquidity).
        Flow memory f;
        _removeAll(key, id, f);
        f.out0 += _burnClaims(key.currency0, v, true);
        f.out1 += _burnClaims(key.currency1, v, false);
        uint256 idle0 = v.idle0 + f.out0;
        uint256 idle1 = v.idle1 + f.out1;
        v.feesEarned0 += f.fees0;
        v.feesEarned1 += f.fees1;

        // 2) Place the new ranges from idle balances only (no swaps).
        uint128[] memory liq = new uint128[](newRanges.length);
        _place(key, id, newRanges, idle0, idle1, liq, f);

        // 3) Settle the net with PoolManager. Checked math: we can never spend more than the vault's idle.
        v.idle0 = idle0 - f.in0;
        v.idle1 = idle1 - f.in1;
        _settleNet(key.currency0, f.out0, f.in0);
        _settleNet(key.currency1, f.out1, f.in1);

        delete _ranges[id];
        for (uint256 i; i < newRanges.length; ++i) {
            _ranges[id].push(newRanges[i]);
        }
        _liquidity[id] = liq;
        _setCover(v, newRanges, liq, byOwner ? int24(type(int24).max) : CORE_MAX_WIDTH_SPACINGS * key.tickSpacing);

        if (newRanges.length > 0) emit Reshaped(id, newRanges, liq, v.idle0, v.idle1, f.fees0, f.fees1);
        return "";
    }

    /// @dev exit: remove everything and mint the proceeds as ERC6909 claims to the hook. No token moves.
    function _exit(PoolKey memory key, PoolId id) internal {
        Vault storage v = _vaults[id];
        Flow memory f;
        _removeAll(key, id, f);
        v.feesEarned0 += f.fees0;
        v.feesEarned1 += f.fees1;
        if (f.out0 > 0) poolManager.mint(address(this), key.currency0.toId(), f.out0);
        if (f.out1 > 0) poolManager.mint(address(this), key.currency1.toId(), f.out1);
        v.claim0 += f.out0;
        v.claim1 += f.out1;
        delete _ranges[id];
        delete _liquidity[id];
        v.coverA = 0;
        v.coverB = 0;
    }

    function _burnClaims(Currency currency, Vault storage v, bool zero) internal returns (uint256 c) {
        c = zero ? v.claim0 : v.claim1;
        if (c == 0) return 0;
        if (zero) v.claim0 = 0;
        else v.claim1 = 0;
        poolManager.burn(address(this), currency.toId(), c);
    }

    // ---------------------------------------------------------------- views

    function vaultOf(PoolKey calldata key)
        external
        view
        returns (
            address owner,
            address keeper,
            uint24 fee,
            uint24 minFee,
            uint24 maxFee,
            uint64 lockUntil,
            bool paused,
            uint256 idle0,
            uint256 idle1,
            uint256 deposited0,
            uint256 deposited1,
            uint256 feesEarned0,
            uint256 feesEarned1,
            uint64 lastReshape,
            uint64 lastFeeChange
        )
    {
        Vault storage v = _vaults[key.toId()];
        return (
            v.owner,
            v.keeper,
            v.fee,
            v.minFee,
            v.maxFee,
            v.lockUntil,
            v.paused,
            v.idle0,
            v.idle1,
            v.deposited0,
            v.deposited1,
            v.feesEarned0,
            v.feesEarned1,
            v.lastReshape,
            v.lastFeeChange
        );
    }

    /// @notice The keeper's reshape reference as of now (what reshape checks if called in this block).
    ///         `blockNumber` = block of the latest observation, `timestamp` = time the stored reference was advanced to.
    function referenceOf(PoolKey calldata key) external view returns (int24 tick, uint64 blockNumber, uint64 timestamp) {
        PoolId id = key.toId();
        Vault storage v = _vaults[id];
        (, int24 spot,,) = poolManager.getSlot0(id);
        return (_referenceTick(v, spot), v.obsBlock, v.refTime);
    }

    /// @notice Keeper limits right now: reference, current tick, fee-bounded distance d (ticks), near = |tick - ref|
    ///         <= d; bids must end at or below `bidEdge` and asks start at or above `askEdge` (away from the reference
    ///         one bid must end exactly at bidEdge and one ask start exactly at askEdge); `spotCovered` = the vault
    ///         has liquidity at the current tick (only then does the reference advance).
    function keeperBounds(PoolKey calldata key)
        external
        view
        returns (int24 ref, int24 tick, int24 d, bool near, int24 bidEdge, int24 askEdge, bool spotCovered)
    {
        PoolId id = key.toId();
        Vault storage v = _vaults[id];
        tick = _tick(id);
        ref = _referenceTick(v, tick);
        d = int24(v.minFee / 100);
        if (d == 0) d = 1;
        near = tick - ref <= d && ref - tick <= d;
        bidEdge = _floorTo(tick < ref ? tick : ref, key.tickSpacing);
        askEdge = _ceilTo(tick + 1 > ref ? tick + 1 : ref, key.tickSpacing);
        spotCovered = _covered(v, tick);
    }

    /// @notice Owner anchor: keeper reshapes need the price within anchorTick +- maxAnchorDrift. `refUsed` = ticks
    ///         the reference has moved since the last ack (as of now); at `refBudget` (2 * maxAnchorDrift) it freezes.
    function anchorOf(PoolKey calldata key)
        external
        view
        returns (int24 anchorTick, uint16 maxAnchorDrift, uint24 refUsed, uint24 refBudget)
    {
        PoolId id = key.toId();
        Vault storage v = _vaults[id];
        (,, refUsed) = _refNow(v, _tick(id));
        return (v.anchorTick, v.maxAnchorDrift, refUsed, 2 * uint24(v.maxAnchorDrift));
    }

    /// @notice Vault funds held as PoolManager ERC6909 claims after `exit` (not in vaultOf idle, not in positions).
    function claimsOf(PoolKey calldata key) external view returns (uint256 claim0, uint256 claim1) {
        Vault storage v = _vaults[key.toId()];
        return (v.claim0, v.claim1);
    }

    function pendingOwnerOf(PoolKey calldata key) external view returns (address) {
        return _vaults[key.toId()].pendingOwner;
    }

    function rangesOf(PoolKey calldata key) external view returns (Range[] memory ranges, uint128[] memory liquidity) {
        PoolId id = key.toId();
        return (_ranges[id], _liquidity[id]);
    }

    /// @notice What the vault's positions would return if removed now: principal at the current price plus
    ///         uncollected fees. Idle balances are NOT included (see vaultOf). Rounds down like PoolManager.
    function positionAmounts(PoolKey calldata key) external view returns (uint256 amount0, uint256 amount1) {
        PoolId id = key.toId();
        (uint160 sqrtP, int24 tick,,) = poolManager.getSlot0(id);
        Range[] storage rs = _ranges[id];
        uint128[] storage ls = _liquidity[id];
        for (uint256 i; i < rs.length; ++i) {
            uint128 l = ls[i];
            if (l == 0) continue;
            Range memory r = rs[i];
            uint160 sA = TickMath.getSqrtPriceAtTick(r.tickLower);
            uint160 sB = TickMath.getSqrtPriceAtTick(r.tickUpper);
            // same branch rule as Pool.modifyLiquidity (by tick, not price)
            if (tick < r.tickLower) {
                amount0 += SqrtPriceMath.getAmount0Delta(sA, sB, l, false);
            } else if (tick < r.tickUpper) {
                amount0 += SqrtPriceMath.getAmount0Delta(sqrtP, sB, l, false);
                amount1 += SqrtPriceMath.getAmount1Delta(sA, sqrtP, l, false);
            } else {
                amount1 += SqrtPriceMath.getAmount1Delta(sA, sB, l, false);
            }
            (uint256 f0, uint256 f1) = _pendingFees(id, r, l, _salt(id, i));
            amount0 += f0;
            amount1 += f1;
        }
    }

    // ---------------------------------------------------------------- internals

    function _applyFee(PoolKey calldata key, PoolId id, Vault storage v, uint24 fee) internal {
        emit FeeSet(id, v.fee, fee, msg.sender);
        v.fee = fee;
        v.lastFeeChange = uint40(block.timestamp);
        poolManager.updateDynamicLPFee(key, fee);
    }

    /// @dev One position per range index; salt binds it to this pool and index. Positions are owned by the hook.
    function _salt(PoolId id, uint256 i) internal pure returns (bytes32) {
        return keccak256(abi.encode(id, i));
    }

    /// @dev Running totals of one unlock, kept in memory to stay clear of stack-depth limits.
    struct Flow {
        uint256 out0; // owed to us by PoolManager (removed principal + fees)
        uint256 out1;
        uint256 fees0;
        uint256 fees1;
        uint256 in0; // owed by us to PoolManager (new liquidity)
        uint256 in1;
    }

    function _modify(PoolKey memory key, Range memory r, int256 liquidityDelta, bytes32 salt)
        internal
        returns (BalanceDelta delta, BalanceDelta feesAccrued)
    {
        return poolManager.modifyLiquidity(
            key,
            ModifyLiquidityParams({
                tickLower: r.tickLower,
                tickUpper: r.tickUpper,
                liquidityDelta: liquidityDelta,
                salt: salt
            }),
            ""
        );
    }

    function _removeAll(PoolKey memory key, PoolId id, Flow memory f) internal {
        Range[] storage rs = _ranges[id];
        uint128[] storage ls = _liquidity[id];
        for (uint256 i; i < rs.length; ++i) {
            uint128 l = ls[i];
            if (l == 0) continue;
            (BalanceDelta delta, BalanceDelta feesAccrued) = _modify(key, rs[i], -int256(uint256(l)), _salt(id, i));
            // removing liquidity: both deltas are >= 0 (owed to us) and already include the fees
            f.out0 += uint256(int256(delta.amount0()));
            f.out1 += uint256(int256(delta.amount1()));
            f.fees0 += uint256(int256(feesAccrued.amount0()));
            f.fees1 += uint256(int256(feesAccrued.amount1()));
        }
    }

    /// @dev Splits each currency by weight among the ranges that can hold it (above price: currency0 only,
    ///      below: currency1 only, straddling: both). Each range gets the max liquidity its budget allows.
    function _place(
        PoolKey memory key,
        PoolId id,
        Range[] memory ranges,
        uint256 idle0,
        uint256 idle1,
        uint128[] memory liq,
        Flow memory f
    ) internal {
        if (ranges.length == 0) return;
        (uint160 sqrtP,,,) = poolManager.getSlot0(id);
        uint256 w0;
        uint256 w1;
        for (uint256 i; i < ranges.length; ++i) {
            if (sqrtP < TickMath.getSqrtPriceAtTick(ranges[i].tickUpper)) w0 += ranges[i].weightBps;
            if (sqrtP > TickMath.getSqrtPriceAtTick(ranges[i].tickLower)) w1 += ranges[i].weightBps;
        }
        for (uint256 i; i < ranges.length; ++i) {
            Range memory r = ranges[i];
            uint160 sA = TickMath.getSqrtPriceAtTick(r.tickLower);
            uint160 sB = TickMath.getSqrtPriceAtTick(r.tickUpper);
            uint256 b0 = sqrtP < sB ? FullMath.mulDiv(idle0, r.weightBps, w0) : 0;
            uint256 b1 = sqrtP > sA ? FullMath.mulDiv(idle1, r.weightBps, w1) : 0;
            uint128 l = LiquidityAmounts.getLiquidityForAmounts(sqrtP, sA, sB, b0, b1);
            liq[i] = l;
            if (l == 0) continue;
            (BalanceDelta delta,) = _modify(key, r, int256(uint256(l)), _salt(id, i));
            // adding liquidity to a fresh position: both deltas are <= 0 (we owe), no fees
            f.in0 += uint256(-int256(delta.amount0()));
            f.in1 += uint256(-int256(delta.amount1()));
        }
    }

    /// @dev `out` is owed to us, `spent` we owe. Pay or take only the difference.
    function _settleNet(Currency currency, uint256 out, uint256 spent) internal {
        if (out > spent) {
            poolManager.take(currency, address(this), out - spent);
        } else if (spent > out) {
            uint256 owe = spent - out;
            poolManager.sync(currency);
            if (currency.isAddressZero()) {
                poolManager.settle{value: owe}();
            } else {
                currency.transfer(address(poolManager), owe);
                poolManager.settle();
            }
        }
    }

    function _pendingFees(PoolId id, Range memory r, uint128 l, bytes32 salt)
        internal
        view
        returns (uint256 f0, uint256 f1)
    {
        (, uint256 last0, uint256 last1) =
            poolManager.getPositionInfo(id, address(this), r.tickLower, r.tickUpper, salt);
        (uint256 in0, uint256 in1) = poolManager.getFeeGrowthInside(id, r.tickLower, r.tickUpper);
        unchecked {
            f0 = FullMath.mulDiv(in0 - last0, l, FixedPoint128.Q128);
            f1 = FullMath.mulDiv(in1 - last1, l, FixedPoint128.Q128);
        }
    }

    /// @dev Transfer that reports failure instead of reverting (native or ERC20, tolerating missing return data).
    function _trySend(Currency currency, address to, uint256 amount) internal returns (bool ok) {
        bytes memory ret;
        if (currency.isAddressZero()) {
            (ok,) = to.call{value: amount}("");
            return ok;
        }
        address token = Currency.unwrap(currency);
        (ok, ret) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
        ok = ok && (ret.length == 0 ? token.code.length > 0 : (ret.length >= 32 && abi.decode(ret, (bool))));
    }

    /// @dev transferFrom that tolerates tokens returning nothing, and rejects fee-on-transfer tokens by
    ///      checking that exactly `amount` arrived.
    function _pullExact(Currency currency, uint256 amount) internal {
        address token = Currency.unwrap(currency);
        uint256 before = currency.balanceOfSelf();
        (bool ok, bytes memory ret) =
            token.call(abi.encodeWithSelector(0x23b872dd, msg.sender, address(this), amount));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool))) || token.code.length == 0) revert TransferFailed();
        if (currency.balanceOfSelf() - before != amount) revert TransferFailed();
    }
}
