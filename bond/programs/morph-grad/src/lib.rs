//! Morph graduation
//!
//! When a Morph launchpad coin leaves Meteora's bonding curve, Meteora puts its liquidity in a
//! DAMM v2 pool and gives this program's address the position: 90% unlocked, 10% locked for good.
//! This program moves the 90% into a permanent Morph Evolving Lock.
//!
//! 1. `register` (anyone): checks that a position really is a Morph coin's own migration.
//! 2. `observe` (keeper): records the DAMM price. A move needs the last 12 readings, over an hour.
//! 3. `open_lock` (keeper): makes an EMPTY permanent lock and its two empty DLMM positions.
//! 4. `move_liquidity` (keeper, one or more times): takes part of the 90% out of DAMM, straight into
//!    the lock's vaults, and places all of it, or fails as a whole. The last one seals the lock.
//! 5. `lock_in_place` (anyone, 7 days after the migration): what is still unlocked in the DAMM
//!    position gets locked there for good.
//!
//! The principal can only go DAMM position -> lock vault -> the lock's DLMM positions, inside one
//! instruction. If the steps stop anywhere, the rest is still in the DAMM position: open another
//! lock, or lock it in place. SOL goes below the lowest reading and coin above the highest.
//!
//! Fees are half the coin's creator's, half Morph's, after Meteora's cut:
//! * on the curve, DBC keeps the creator's half for the creator to claim there (`check_config`
//!   requires that share to be 50), so what this program collects from it all goes to Morph;
//! * after it, pool and lock fees are collected into accounts of a per-coin address (`dev`, also the
//!   lock's dev) that never hold principal, and `split_fees` pays them out half and half.
//!
//! Not reviewed by a human audit firm.

use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::token::{Mint, Token, TokenAccount};
use anchor_spl::token_interface;
use morph_lock::dlmm;

#[cfg(not(feature = "localtest"))]
declare_id!("Grad111111111111111111111111111111111111111"); // PLACEHOLDER: the deploy writes the real address here
#[cfg(feature = "localtest")]
declare_id!("BKtKo8uTM39PopRXFKFCvBjM6KpXWfzUqJf3bbn3JkqM");

declare_program!(dbc_grad);
declare_program!(damm_grad);
use damm_grad as damm;
use dbc_grad as dbc;

/// Addresses fixed at build time. The deploy (.github/workflows/bond-mainnet.yml) fills in the placeholders; a build
/// without them fails.
#[cfg(not(feature = "localtest"))]
pub mod addresses {
    use super::*;
    const PLACEHOLDER: Pubkey = Pubkey::new_from_array([0; 32]);
    /// PLACEHOLDER: Morph's wallet, gets half of the fees.
    pub const TREASURY: Pubkey = PLACEHOLDER;
    /// PLACEHOLDER: runs the graduation, and is the first keeper of every lock. A wallet of its own.
    pub const KEEPER: Pubkey = PLACEHOLDER;
    /// PLACEHOLDER: may replace the keeper of a lock, nothing else.
    pub const OWNER: Pubkey = PLACEHOLDER;
    /// The one Meteora preset a Morph pool may use (its number 31): 4% bin steps (70 bins = 15.6x), 1% fee.
    pub const PRESET: Pubkey = pubkey!("Ak1mPM231mXP9e7GKNBdoSpyZRQ5nSpWuA2LH5xZKop2");

    const fn set(k: &Pubkey) -> bool {
        !same(k, &PLACEHOLDER)
    }
    const _: () = assert!(
        set(&TREASURY) && set(&KEEPER) && set(&OWNER),
        "morph-grad: set the placeholder addresses in src/lib.rs before building for deploy"
    );
}
#[cfg(feature = "localtest")]
#[path = "localtest_addresses.rs"]
pub mod addresses;
use addresses::*;

/// The live Evolving Lock. The crate linked here must have the same address: Anchor writes a missing
/// optional account as that address, and the live program takes no other for "none".
pub const LOCK_PROGRAM: Pubkey = pubkey!("G7KseUgHNWS49LvsJfhQbKsS3tLaNLUbQwsqCSUiUBkH");
const _: () = assert!(same(&morph_lock::ID_CONST, &LOCK_PROGRAM), "morph-lock must be built with its live address");

const fn same(a: &Pubkey, b: &Pubkey) -> bool {
    let (a, b, mut i) = (a.to_bytes(), b.to_bytes(), 0);
    while i < 32 {
        if a[i] != b[i] {
            return false;
        }
        i += 1;
    }
    true
}

pub const AUTHORITY_SEED: &[u8] = b"authority";
pub const DEV_SEED: &[u8] = b"dev";
pub const GRAD_SEED: &[u8] = b"grad";
pub const SOL_SEED: &[u8] = b"sol";
pub const COIN_SEED: &[u8] = b"coin";

pub const WSOL: Pubkey = anchor_spl::token::spl_token::native_mint::ID;
/// DBC's pool authority: only it can make a pool on a DAMM config that names it.
pub const DBC_AUTHORITY: Pubkey = pubkey!("FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM");

pub const READINGS: usize = 12;
/// 11 gaps of at least this: an hour or more.
pub const MIN_GAP: i64 = 330;
/// After a longer gap, or with an older last reading, the readings start over.
pub const MAX_GAP: i64 = 900;
/// Bins per side: all that one standard DLMM position holds.
pub const BINS: i32 = 70;
/// Bins a side must still have when the price moved after its position was opened.
pub const MIN_BINS: i32 = 60;
/// The SOL goes under the lowest reading; that may be at most this many percent of the graduation price.
/// Coins bought cheaply on the curve could otherwise be sold into it, after a pump, for more than DAMM pays.
pub const MAX_RISE_PCT: u128 = 250;
pub const FALLBACK_SECS: i64 = 7 * 86_400;
/// Token units a move may leave in a lock vault: DLMM rounds down at most once per bin.
pub const DUST: u64 = BINS as u64;

#[program]
pub mod morph_grad {
    use super::*;

    /// Check that `position` is what DBC made when it migrated a coin launched on Morph's terms
    /// (`check_config`), and start its record.
    /// Records are per position, so nothing registered for a coin can stand in another position's way.
    pub fn register(ctx: Context<Register>) -> Result<()> {
        let a = &ctx.accounts;
        let coin: Box<dbc::accounts::VirtualPool> = read(&a.virtual_pool, &dbc::ID)?;
        let coin = coin.pool_state;
        let config: Box<dbc::accounts::PoolConfig> = read(&a.config, &dbc::ID)?;
        require!(coin.config == a.config.key() && coin.is_migrated == 1, GradError::NotOurCoin);
        check_config(&config, a.authority.key)?;

        // only DBC can make a pool at this address
        let damm_config: Box<damm::accounts::Config> = read(&a.damm_config, &damm::ID)?;
        require_keys_eq!(damm_config.pool_creator_authority, DBC_AUTHORITY, GradError::WrongPool);
        let (hi, lo) = (coin.base_mint.max(WSOL), coin.base_mint.min(WSOL));
        let (pool, _) = Pubkey::find_program_address(
            &[b"pool", a.damm_config.key.as_ref(), hi.as_ref(), lo.as_ref()],
            &damm::ID,
        );
        require_keys_eq!(pool, a.pool.key(), GradError::WrongPool);
        let pool: Box<damm::accounts::Pool> = read(&a.pool, &damm::ID)?;

        let position: Box<damm::accounts::Position> = read(&a.position, &damm::ID)?;
        require_keys_eq!(position.pool, a.pool.key(), GradError::WrongPosition);
        require!(
            a.position_nft_account.mint == position.nft_mint
                && a.position_nft_account.owner == a.authority.key()
                && a.position_nft_account.amount == 1,
            GradError::WrongPosition
        );
        // 9 parts unlocked to 1 locked for good, and at least half of what the curve raised: nobody gives
        // that away to fake one, and Meteora's own cut (0.2% now) can grow without blocking anything
        let all = position
            .unlocked_liquidity
            .checked_add(position.permanent_locked_liquidity)
            .ok_or(GradError::Math)?;
        let sol = (all >> 64).checked_mul(config.migration_sqrt_price).ok_or(GradError::Math)? >> 64;
        require!(
            sol >= config.migration_quote_threshold as u128 / 2
                && position.unlocked_liquidity >= all / 100 * 89
                && position.unlocked_liquidity <= all / 100 * 91,
            GradError::WrongPosition
        );

        let key = a.position.key();
        let g = &mut ctx.accounts.grad;
        g.pool = position.pool;
        g.position = key;
        g.mint = pool.token_a_mint;
        g.start_price = price(config.migration_sqrt_price)?;
        g.bump = ctx.bumps.grad;
        Ok(())
    }

    /// Record the DAMM price.
    pub fn observe(ctx: Context<Observe>) -> Result<()> {
        let price = damm_price(&ctx.accounts.pool)?;
        let now = Clock::get()?.unix_timestamp;
        let g = &mut ctx.accounts.grad;
        if now - g.last_at > MAX_GAP {
            g.count = 0;
        } else {
            require!(now - g.last_at >= MIN_GAP, GradError::TooSoon);
        }
        g.prices.rotate_right(1);
        g.prices[0] = price;
        g.count = (g.count + 1).min(READINGS as u8);
        g.last_at = now;
        Ok(())
    }

    /// Make an empty permanent lock (any unused `id`) and its two empty positions: SOL in the 70 bins
    /// under the lowest reading and the price, coin in the 70 over the highest. The keeper pays the rent.
    pub fn open_lock(ctx: Context<OpenLock>, id: u64) -> Result<()> {
        let pair = check_pair(&ctx.accounts.lb_pair, &ctx.accounts.grad.mint)?;
        let (sol_top, coin_bottom) = edges(&ctx.accounts.grad, &ctx.accounts.pool, &pair)?;
        let now = Clock::get()?.unix_timestamp;

        // the lock's dev pays for what the lock makes, so it gets exactly that first
        let rent = Rent::get()?;
        let need = rent.minimum_balance(8 + morph_lock::Lock::INIT_SPACE)
            + 2 * rent.minimum_balance(TokenAccount::LEN)
            + 2 * rent.minimum_balance(8 + std::mem::size_of::<dlmm::accounts::PositionV2>());
        let a = &ctx.accounts;
        system_program::transfer(
            CpiContext::new(
                a.system_program.to_account_info(),
                system_program::Transfer { from: a.keeper.to_account_info(), to: a.dev.to_account_info() },
            ),
            need,
        )?;

        let dev: &[&[u8]] = &[DEV_SEED, a.grad.mint.as_ref(), &[ctx.bumps.dev]];
        morph_lock::cpi::create_lock(
            CpiContext::new_with_signer(
                a.lock_program.to_account_info(),
                morph_lock::cpi::accounts::CreateLock {
                    dev: a.dev.to_account_info(),
                    lb_pair: a.lb_pair.to_account_info(),
                    lock: a.lock.to_account_info(),
                    mint_x: a.mint_x.to_account_info(),
                    mint_y: a.mint_y.to_account_info(),
                    vault_x: a.vault_x.to_account_info(),
                    vault_y: a.vault_y.to_account_info(),
                    dev_x: a.dev_x.to_account_info(),
                    dev_y: a.dev_y.to_account_info(),
                    token_x_program: a.token_program.to_account_info(),
                    token_y_program: a.token_program.to_account_info(),
                    system_program: a.system_program.to_account_info(),
                },
                &[dev],
            ),
            id,
            morph_lock::PERMANENT,
            KEEPER,
            0,
            0,
        )?;
        let lock = a.lock.key();
        for (position, seed, bump, lower) in [
            (&a.sol_position, SOL_SEED, ctx.bumps.sol_position, sol_top - BINS + 1),
            (&a.coin_position, COIN_SEED, ctx.bumps.coin_position, coin_bottom),
        ] {
            morph_lock::cpi::open_position(
                CpiContext::new_with_signer(
                    a.lock_program.to_account_info(),
                    morph_lock::cpi::accounts::OpenPosition {
                        payer: a.dev.to_account_info(),
                        lock: a.lock.to_account_info(),
                        position: position.to_account_info(),
                        lb_pair: a.lb_pair.to_account_info(),
                        dlmm_program: a.dlmm_program.to_account_info(),
                        event_authority: a.dlmm_event_authority.to_account_info(),
                        system_program: a.system_program.to_account_info(),
                        rent: a.rent.to_account_info(),
                    },
                    &[dev, &[seed, lock.as_ref(), &[bump]]],
                ),
                lower,
                BINS,
            )?;
        }

        let g = &mut ctx.accounts.grad;
        g.lock = lock;
        g.opened_at = now;
        g.sol_top = sol_top;
        g.coin_bottom = coin_bottom;
        Ok(())
    }

    /// Move `liquidity` (at most what is unlocked) from the DAMM position into the current lock's
    /// positions. The last move seals the lock. `remaining_accounts` = `bin_arrays` DLMM bin arrays,
    /// then anything a later DAMM version may ask for.
    pub fn move_liquidity<'info>(
        ctx: Context<'_, '_, 'info, 'info, MoveLiquidity<'info>>,
        liquidity: u128,
        bin_arrays: u8,
    ) -> Result<()> {
        let pair = check_pair(&ctx.accounts.lb_pair, &ctx.accounts.grad.mint)?;
        let (top, bottom) = edges(&ctx.accounts.grad, &ctx.accounts.pool, &pair)?;
        let (sol_top, coin_bottom) = (ctx.accounts.grad.sol_top, ctx.accounts.grad.coin_bottom);
        let (sol_low, coin_high) = (sol_top - BINS + 1, coin_bottom + BINS - 1);
        // the price may have moved since the positions were opened: stay on the safe side of it
        let (top, bottom) = (top.min(sol_top), bottom.max(coin_bottom));
        require!(
            top - sol_low + 1 >= MIN_BINS && coin_high - bottom + 1 >= MIN_BINS,
            GradError::PriceLeft
        );
        let n = bin_arrays as usize;
        require!(n <= ctx.remaining_accounts.len(), GradError::BadAccounts);
        let (bins, extra) = ctx.remaining_accounts.split_at(n);

        take_from_damm(&ctx.accounts, ctx.bumps.authority, extra, liquidity)?;

        ctx.accounts.vault_x.reload()?;
        ctx.accounts.vault_y.reload()?;
        let a = &ctx.accounts;
        let mint = a.grad.mint;
        let dev: &[&[u8]] = &[DEV_SEED, mint.as_ref(), &[ctx.bumps.dev]];
        // SOL evenly over its bins. An even spread of the coin's VALUE would crowd the coins just over the
        // price, cheaper to buy back than from DAMM after a dump; this strategy puts them further up.
        for (position, x, y, lo, hi, strategy_type) in [
            (&a.sol_position, 0, a.vault_y.amount, sol_low, top, dlmm::types::StrategyType::SpotImBalanced),
            (&a.coin_position, a.vault_x.amount, 0, bottom, coin_high, dlmm::types::StrategyType::BidAskImBalanced),
        ] {
            add_to_lock(a, position, dev, bins, x, y, pair.active_id, lo, hi, strategy_type)?;
        }
        ctx.accounts.vault_x.reload()?;
        ctx.accounts.vault_y.reload()?;
        let a = &ctx.accounts;
        require!(a.vault_x.amount <= DUST && a.vault_y.amount <= DUST, GradError::LeftIdle);

        let left: Box<damm::accounts::Position> = read(&a.position, &damm::ID)?;
        if left.unlocked_liquidity == 0 {
            morph_lock::cpi::seal(CpiContext::new_with_signer(
                a.lock_program.to_account_info(),
                morph_lock::cpi::accounts::DevOnly {
                    dev: a.dev.to_account_info(),
                    lock: a.lock.to_account_info(),
                },
                &[dev],
            ))?;
        }
        emit!(Moved { position: a.grad.position, lock: a.lock.key(), liquidity, left: left.unlocked_liquidity });
        Ok(())
    }

    /// 7 days after the migration anyone may lock what is still unlocked in a DAMM position of ours,
    /// where it is, for good. Waits while a lock is open for placing (at most the lock's one hour).
    pub fn lock_in_place<'info>(ctx: Context<'_, '_, '_, 'info, LockInPlace<'info>>) -> Result<()> {
        let a = &ctx.accounts;
        let now = Clock::get()?.unix_timestamp;
        let pool: Box<damm::accounts::Pool> = read(&a.pool, &damm::ID)?;
        // set by DAMM to the time the migration made the pool
        require!(now >= (pool.activation_point as i64).saturating_add(FALLBACK_SECS), GradError::TooEarly);
        if *a.grad.owner == crate::ID {
            let g = Grad::try_deserialize(&mut &a.grad.try_borrow_data()?[..])?;
            require!(now >= g.opened_at + morph_lock::PLACE_WINDOW_SECS, GradError::StillPlacing);
        }
        let position: Box<damm::accounts::Position> = read(&a.position, &damm::ID)?;
        damm::cpi::permanent_lock_position(
            CpiContext::new_with_signer(
                a.damm_program.to_account_info(),
                damm::cpi::accounts::PermanentLockPosition {
                    pool: a.pool.to_account_info(),
                    position: a.position.to_account_info(),
                    position_nft_account: a.position_nft_account.to_account_info(),
                    signer: a.authority.to_account_info(),
                    event_authority: a.damm_event_authority.to_account_info(),
                    program: a.damm_program.to_account_info(),
                },
                &[&[AUTHORITY_SEED, &[ctx.bumps.authority]]],
            )
            .with_remaining_accounts(ctx.remaining_accounts.to_vec()),
            position.unlocked_liquidity,
        )
    }

    /// The owner's only power: hand a lock's reshaping role to another keeper.
    pub fn set_keeper(ctx: Context<SetKeeper>, keeper: Pubkey) -> Result<()> {
        let a = &ctx.accounts;
        morph_lock::cpi::set_keeper(
            CpiContext::new_with_signer(
                a.lock_program.to_account_info(),
                morph_lock::cpi::accounts::DevOnly {
                    dev: a.dev.to_account_info(),
                    lock: a.lock.to_account_info(),
                },
                &[&[DEV_SEED, a.mint.key.as_ref(), &[ctx.bumps.dev]]],
            ),
            keeper,
        )
    }

    /// Our share of the curve's trading fees -> Morph. DBC keeps the creator's share apart for them.
    pub fn claim_curve_fees<'info>(ctx: Context<'_, '_, '_, 'info, ClaimCurve<'info>>) -> Result<()> {
        let a = &ctx.accounts;
        dbc::cpi::claim_trading_fee(
            CpiContext::new_with_signer(
                a.dbc_program.to_account_info(),
                dbc::cpi::accounts::ClaimTradingFee {
                    pool_authority: a.dbc_authority.to_account_info(),
                    config: a.config.to_account_info(),
                    pool: a.virtual_pool.to_account_info(),
                    token_a_account: a.treasury_x.to_account_info(),
                    token_b_account: a.treasury_y.to_account_info(),
                    base_vault: a.base_vault.to_account_info(),
                    quote_vault: a.quote_vault.to_account_info(),
                    base_mint: a.mint_x.to_account_info(),
                    quote_mint: a.mint_y.to_account_info(),
                    fee_claimer: a.authority.to_account_info(),
                    token_base_program: a.token_program.to_account_info(),
                    token_quote_program: a.token_program.to_account_info(),
                    event_authority: a.dbc_event_authority.to_account_info(),
                    program: a.dbc_program.to_account_info(),
                },
                &[&[AUTHORITY_SEED, &[ctx.bumps.authority]]],
            )
            .with_remaining_accounts(ctx.remaining_accounts.to_vec()),
            u64::MAX,
            u64::MAX,
        )
    }

    /// Our share of what buyers paid over the curve's target -> Morph. Once per coin. DBC divides it
    /// like the trading fees and keeps the creator's share for them.
    pub fn claim_surplus<'info>(ctx: Context<'_, '_, '_, 'info, ClaimCurve<'info>>) -> Result<()> {
        let a = &ctx.accounts;
        dbc::cpi::partner_withdraw_surplus(
            CpiContext::new_with_signer(
                a.dbc_program.to_account_info(),
                dbc::cpi::accounts::PartnerWithdrawSurplus {
                    pool_authority: a.dbc_authority.to_account_info(),
                    config: a.config.to_account_info(),
                    virtual_pool: a.virtual_pool.to_account_info(),
                    token_quote_account: a.treasury_y.to_account_info(),
                    quote_vault: a.quote_vault.to_account_info(),
                    quote_mint: a.mint_y.to_account_info(),
                    fee_claimer: a.authority.to_account_info(),
                    token_quote_program: a.token_program.to_account_info(),
                    event_authority: a.dbc_event_authority.to_account_info(),
                    program: a.dbc_program.to_account_info(),
                },
                &[&[AUTHORITY_SEED, &[ctx.bumps.authority]]],
            )
            .with_remaining_accounts(ctx.remaining_accounts.to_vec()),
        )
    }

    /// DAMM position fees (the locked 10%, and the 90% until it moves) -> the coin's fee accounts.
    pub fn claim_pool_fees<'info>(ctx: Context<'_, '_, '_, 'info, ClaimPool<'info>>) -> Result<()> {
        let a = &ctx.accounts;
        damm::cpi::claim_position_fee(
            CpiContext::new_with_signer(
                a.damm_program.to_account_info(),
                damm::cpi::accounts::ClaimPositionFee {
                    pool_authority: a.damm_authority.to_account_info(),
                    pool: a.pool.to_account_info(),
                    position: a.position.to_account_info(),
                    token_a_account: a.dev_x.to_account_info(),
                    token_b_account: a.dev_y.to_account_info(),
                    token_a_vault: a.token_a_vault.to_account_info(),
                    token_b_vault: a.token_b_vault.to_account_info(),
                    token_a_mint: a.mint_x.to_account_info(),
                    token_b_mint: a.mint_y.to_account_info(),
                    position_nft_account: a.position_nft_account.to_account_info(),
                    signer: a.authority.to_account_info(),
                    token_a_program: a.token_program.to_account_info(),
                    token_b_program: a.token_program.to_account_info(),
                    event_authority: a.damm_event_authority.to_account_info(),
                    program: a.damm_program.to_account_info(),
                },
                &[&[AUTHORITY_SEED, &[ctx.bumps.authority]]],
            )
            .with_remaining_accounts(ctx.remaining_accounts.to_vec()),
        )
    }

    /// Pay out one of the coin's fee accounts: half to the coin's current creator (read from DBC),
    /// half to Morph. `from` belongs to the coin's `dev` (pool fees, and what anyone claims from
    /// the lock, which only ever pays `dev`), or is our own account of the coin itself (what DBC's
    /// `withdraw_leftover`, open to anyone, pays out). Neither ever holds principal.
    pub fn split_fees(ctx: Context<SplitFees>) -> Result<()> {
        let a = &ctx.accounts;
        let coin: Box<dbc::accounts::VirtualPool> = read(&a.virtual_pool, &dbc::ID)?;
        let coin = coin.pool_state;
        require_keys_eq!(a.creator_to.owner, coin.creator, GradError::WrongReceiver);
        let mint = coin.base_mint;
        let (dev, dev_bump) = Pubkey::find_program_address(&[DEV_SEED, mint.as_ref()], &crate::ID);
        let (authority, authority_bump) = Pubkey::find_program_address(&[AUTHORITY_SEED], &crate::ID);
        let dev_seeds: &[&[u8]] = &[DEV_SEED, mint.as_ref(), &[dev_bump]];
        let authority_seeds: &[&[u8]] = &[AUTHORITY_SEED, &[authority_bump]];
        let seeds = if a.from.owner == dev {
            dev_seeds
        } else {
            require!(a.from.owner == authority && a.mint.key() == mint, GradError::WrongSource);
            authority_seeds
        };
        require_keys_eq!(a.signer.key(), a.from.owner, GradError::WrongSource);
        let half = a.from.amount / 2;
        for (to, amount) in [(&a.creator_to, half), (&a.treasury_to, a.from.amount - half)] {
            token_interface::transfer_checked(
                CpiContext::new_with_signer(
                    a.token_program.to_account_info(),
                    token_interface::TransferChecked {
                        from: a.from.to_account_info(),
                        mint: a.mint.to_account_info(),
                        to: to.to_account_info(),
                        authority: a.signer.to_account_info(),
                    },
                    &[seeds],
                ),
                amount,
                a.mint.decimals,
            )?;
        }
        Ok(())
    }

    /// Rent the lock gives back to `dev` (when the keeper closes an empty position) -> Morph, who paid it.
    pub fn sweep_rent(ctx: Context<SweepRent>) -> Result<()> {
        let a = &ctx.accounts;
        system_program::transfer(
            CpiContext::new_with_signer(
                a.system_program.to_account_info(),
                system_program::Transfer { from: a.dev.to_account_info(), to: a.treasury.to_account_info() },
                &[&[DEV_SEED, a.mint.key.as_ref(), &[ctx.bumps.dev]]],
            ),
            a.dev.lamports(),
        )
    }
}

/// DAMM pays straight into the lock's vaults. Its own stack frame: with it inlined, `move_liquidity` is over Solana's 4 KB.
#[inline(never)]
fn take_from_damm<'info>(a: &MoveLiquidity<'info>, bump: u8, extra: &[AccountInfo<'info>], liquidity: u128) -> Result<()> {
    damm::cpi::remove_liquidity(
        CpiContext::new_with_signer(
            a.damm_program.to_account_info(),
            damm::cpi::accounts::RemoveLiquidity {
                pool_authority: a.damm_authority.to_account_info(),
                pool: a.pool.to_account_info(),
                position: a.position.to_account_info(),
                token_a_account: a.vault_x.to_account_info(),
                token_b_account: a.vault_y.to_account_info(),
                token_a_vault: a.token_a_vault.to_account_info(),
                token_b_vault: a.token_b_vault.to_account_info(),
                token_a_mint: a.mint_x.to_account_info(),
                token_b_mint: a.mint_y.to_account_info(),
                position_nft_account: a.position_nft_account.to_account_info(),
                signer: a.authority.to_account_info(),
                token_a_program: a.token_program.to_account_info(),
                token_b_program: a.token_program.to_account_info(),
                event_authority: a.damm_event_authority.to_account_info(),
                program: a.damm_program.to_account_info(),
            },
            &[&[AUTHORITY_SEED, &[bump]]],
        )
        .with_remaining_accounts(extra.to_vec()),
        damm::types::RemoveLiquidityParameters {
            liquidity_delta: liquidity,
            token_a_amount_threshold: 0, // the price was just checked
            token_b_amount_threshold: 0,
        },
    )
}

/// The lock's vaults -> one of its positions (own stack frame, as above).
#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn add_to_lock<'info>(
    a: &MoveLiquidity<'info>, position: &AccountInfo<'info>, dev: &[&[u8]], bins: &[AccountInfo<'info>],
    amount_x: u64, amount_y: u64, active_id: i32, min_bin_id: i32, max_bin_id: i32, strategy_type: dlmm::types::StrategyType,
) -> Result<()> {
    morph_lock::cpi::add_liquidity(
        CpiContext::new_with_signer(
            a.lock_program.to_account_info(),
            morph_lock::cpi::accounts::Liquidity {
                dev: a.dev.to_account_info(),
                lock: a.lock.to_account_info(),
                position: position.to_account_info(),
                lb_pair: a.lb_pair.to_account_info(),
                bin_array_bitmap_extension: None,
                vault_x: a.vault_x.to_account_info(),
                vault_y: a.vault_y.to_account_info(),
                reserve_x: a.reserve_x.to_account_info(),
                reserve_y: a.reserve_y.to_account_info(),
                mint_x: a.mint_x.to_account_info(),
                mint_y: a.mint_y.to_account_info(),
                token_x_program: a.token_program.to_account_info(),
                token_y_program: a.token_program.to_account_info(),
                memo_program: a.memo_program.to_account_info(),
                event_authority: a.dlmm_event_authority.to_account_info(),
                dlmm_program: a.dlmm_program.to_account_info(),
            },
            &[dev],
        )
        .with_remaining_accounts(bins.to_vec()),
        dlmm::types::LiquidityParameterByStrategy {
            amount_x,
            amount_y,
            active_id,
            max_active_bin_slippage: 0,
            strategy_parameters: dlmm::types::StrategyParameters {
                min_bin_id,
                max_bin_id,
                strategy_type,
                parameteres: [0; 64],
            },
        },
    )
}

// ---------------------------------------------------------------- launch terms

pub const SUPPLY: u64 = 1_000_000_000 * 1_000_000;
/// What creators may choose (the site reuses these numbers). Fees are in DBC's units: 1e9 = 100%.
pub const MIN_RAISE: u64 = 20_000_000_000;
pub const MAX_RAISE: u64 = 1_000_000_000_000;
pub const MIN_FEE: u64 = 5_000_000;
pub const MAX_FEE: u64 = 50_000_000;
pub const MAX_OPEN_FEE: u64 = 500_000_000;
pub const MAX_OPEN_SECS: u64 = 600;
/// sqrt(graduation cap / opening cap), in thousandths: 2x to 20x. Further, too few coins are in the pool
/// for MAX_RISE_PCT to be enough.
pub const MIN_CLIMB: u128 = 1_414;
pub const MAX_CLIMB: u128 = 4_473;

/// Anyone can make a DBC config that names us, so nothing in it is trusted. DBC never changes a config
/// once it's made. Fields left out can't hurt: README, "Launch terms".
#[inline(never)]
fn check_config(c: &dbc::accounts::PoolConfig, us: &Pubkey) -> Result<()> {
    let zero = |b: &[u8]| b.iter().all(|v| *v == 0);
    let fee = &c.pool_fees.base_fee;
    let falls = fee.third_factor.checked_mul(fee.first_factor as u64).ok_or(GradError::Math)?;
    let end_fee = fee.cliff_fee_numerator.checked_sub(falls).ok_or(GradError::Math)?;
    let used = c.swap_base_amount.checked_add(c.migration_base_threshold).ok_or(GradError::Math)?;
    let fixed = c.version <= 1
        && c.quote_mint == WSOL
        && c.fee_claimer == *us
        && c.leftover_receiver == *us
        // the coin: plain SPL, 6 decimals, 1 billion, nothing minted, vested or left over
        && c.token_type == 0
        && c.token_decimal == 6
        && c.token_update_authority == 1
        && c.transfer_fee_flag == 0
        && c.fixed_token_supply_flag == 1
        && c.pre_migration_token_supply == SUPPLY
        && c.post_migration_token_supply == SUPPLY
        && zero(bytemuck::bytes_of(&c.locked_vesting_config))
        && used <= SUPPLY
        && SUPPLY - used <= SUPPLY / 1_000_000
        // the curve: one piece, fees in SOL on a straight timed schedule, half of ours to the creator
        && c.curve[1].sqrt_price == 0
        && c.curve[1].liquidity == 0
        && c.activation_type == 1
        && c.collect_fee_mode == 0
        && fee.base_fee_mode == 0
        && c.pool_fees.dynamic_fee.initialized == 0
        && c.creator_trading_fee_percentage == 50
        && c.pool_creation_fee == 0
        // the migration: DAMM v2, 90% unlocked + 10% locked, all ours
        && c.migration_option == 1
        && c.migration_fee_option == 6
        && c.migration_fee_percentage == 0
        && c.creator_migration_fee_percentage == 0
        && c.partner_liquidity_percentage == 90
        && c.partner_permanent_locked_liquidity_percentage == 10
        && c.creator_liquidity_percentage == 0
        && c.creator_permanent_locked_liquidity_percentage == 0
        && zero(bytemuck::bytes_of(&c.partner_liquidity_vesting_info))
        && zero(bytemuck::bytes_of(&c.creator_liquidity_vesting_info))
        // its pool: a flat 1%, in SOL
        && c.migrated_pool_fee_bps == 100
        && c.migrated_collect_fee_mode == 0
        && c.migrated_dynamic_fee == 0
        && c.migrated_pool_base_fee_mode == 0
        && c.migrated_compounding_fee_bps == 0
        && zero(&c.migrated_pool_base_fee_bytes);
    let chosen = (MIN_RAISE..=MAX_RAISE).contains(&c.migration_quote_threshold)
        // the schedule's steps round down, so it can end a hair above the fee that was asked for
        && (MIN_FEE..=MAX_FEE + fee.first_factor as u64).contains(&end_fee)
        && fee.cliff_fee_numerator <= MAX_OPEN_FEE
        // it falls every second: one long step would hold the opening fee for the whole time
        && fee.second_factor == (fee.first_factor > 0) as u64
        && fee.first_factor as u64 <= MAX_OPEN_SECS
        && c.migration_sqrt_price / MIN_CLIMB >= c.sqrt_start_price / 1_000
        && c.migration_sqrt_price / MAX_CLIMB <= c.sqrt_start_price / 1_000;
    require!(fixed && chosen, GradError::BadTerms);
    Ok(())
}

// ---------------------------------------------------------------- prices and bins

/// Read a Meteora account after checking owner and type.
fn read<T: Discriminator + bytemuck::AnyBitPattern>(info: &AccountInfo, owner: &Pubkey) -> Result<Box<T>> {
    require_keys_eq!(*info.owner, *owner, GradError::BadAccounts);
    let data = info.try_borrow_data()?;
    let end = 8 + std::mem::size_of::<T>();
    require!(data.len() >= end && data[..8] == *T::DISCRIMINATOR, GradError::BadAccounts);
    Ok(Box::new(bytemuck::pod_read_unaligned(&data[8..end])))
}

/// The pool's price, SOL units per coin unit, Q64.64.
fn damm_price(pool: &AccountInfo) -> Result<u128> {
    let pool: Box<damm::accounts::Pool> = read(pool, &damm::ID)?;
    price(pool.sqrt_price)
}
fn price(sqrt: u128) -> Result<u128> {
    Ok((sqrt >> 32).checked_mul(sqrt >> 32).ok_or(GradError::Math)?)
}

/// (1 + bin_step / 10000) ^ bin, Q64.64.
pub fn bin_price(bin: i32, bin_step: u16) -> Result<u128> {
    let mul = |a: u128, b: u128| (a >> 32).checked_mul(b >> 32).ok_or(error!(GradError::Math));
    let mut base = (1u128 << 64) + (bin_step as u128) * (1u128 << 64) / 10_000;
    let mut p = 1u128 << 64;
    let mut n = bin.unsigned_abs();
    while n > 0 {
        if n & 1 == 1 {
            p = mul(p, base)?;
        }
        n >>= 1;
        if n > 0 {
            base = mul(base, base)?;
        }
    }
    Ok(if bin < 0 { u128::MAX / p } else { p })
}

/// The coin/SOL pool of our preset. Its address proves the preset, so nobody picked its terms. SOL/coin
/// would have the same address, so the coin/SOL pool must be made at launch, before anyone else can.
fn check_pair(lb_pair: &AccountInfo, mint: &Pubkey) -> Result<dlmm::accounts::LbPair> {
    let (hi, lo) = ((*mint).max(WSOL), (*mint).min(WSOL));
    let (key, _) = Pubkey::find_program_address(&[PRESET.as_ref(), lo.as_ref(), hi.as_ref()], &dlmm::ID);
    require_keys_eq!(key, lb_pair.key(), GradError::WrongPool);
    let pair = morph_lock::read_pair(lb_pair)?;
    require!(pair.token_x_mint == *mint && pair.token_y_mint == WSOL, GradError::WrongPool);
    Ok(pair)
}

/// The highest bin SOL may go in and the lowest the coin may: under the lowest and over the highest
/// of the readings and the current price, and off the active bin.
fn edges(g: &Grad, pool: &AccountInfo, pair: &dlmm::accounts::LbPair) -> Result<(i32, i32)> {
    let now = Clock::get()?.unix_timestamp;
    require!(g.count as usize == READINGS && now - g.last_at <= MAX_GAP, GradError::NotReady);
    let price = damm_price(pool)?;
    let lo = *g.prices.iter().min().unwrap();
    let hi = *g.prices.iter().max().unwrap();
    require!(hi / 2 <= lo, GradError::PriceMoving);
    require!(lo / MAX_RISE_PCT <= g.start_price / 100, GradError::PriceTooHigh);
    // now: at most 5% outside the readings, and within 5% (or a bin) of DLMM's price
    require!(price >= lo - lo / 20 && price <= hi + hi / 20, GradError::PriceMoving);
    let active = bin_price(pair.active_id, pair.bin_step)?;
    let band = price / 10_000 * (pair.bin_step as u128).max(500);
    require!(active.abs_diff(price) <= band, GradError::PoolsDisagree);

    let (lo, hi) = (lo.min(price), hi.max(price));
    let step = 10_000 + pair.bin_step as u128;
    let (mut top, mut p) = (pair.active_id, active);
    loop {
        top -= 1;
        p = p / step * 10_000;
        if p <= lo {
            break;
        }
    }
    let (mut bottom, mut p) = (pair.active_id, active);
    loop {
        bottom += 1;
        p = p / 10_000 * step;
        if p >= hi {
            break;
        }
    }
    Ok((top, bottom))
}

// ---------------------------------------------------------------- state

#[account]
#[derive(InitSpace)]
pub struct Grad {
    pub pool: Pubkey,
    pub position: Pubkey,
    pub mint: Pubkey,
    /// the DAMM pool's first price
    pub start_price: u128,
    /// newest first
    pub prices: [u128; READINGS],
    pub last_at: i64,
    pub count: u8,
    /// the lock being filled, and when it was made
    pub lock: Pubkey,
    pub opened_at: i64,
    pub sol_top: i32,
    pub coin_bottom: i32,
    pub bump: u8,
}

// ---------------------------------------------------------------- accounts

#[derive(Accounts)]
pub struct Register<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init, payer = payer, space = 8 + Grad::INIT_SPACE, seeds = [GRAD_SEED, position.key().as_ref()], bump)]
    pub grad: Box<Account<'info, Grad>>,
    /// CHECK: read(); config and state checked
    pub virtual_pool: UncheckedAccount<'info>,
    /// CHECK: read(); equals the coin's config, check_config
    pub config: UncheckedAccount<'info>,
    /// CHECK: read(); creator authority checked
    pub damm_config: UncheckedAccount<'info>,
    /// CHECK: read(); address checked
    pub pool: UncheckedAccount<'info>,
    /// CHECK: read(); pool, size and NFT checked
    pub position: UncheckedAccount<'info>,
    pub position_nft_account: Box<InterfaceAccount<'info, token_interface::TokenAccount>>,
    /// CHECK: this program's address, the config's fee claimer
    #[account(seeds = [AUTHORITY_SEED], bump)]
    pub authority: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Observe<'info> {
    #[account(address = KEEPER @ GradError::NotKeeper)]
    pub keeper: Signer<'info>,
    #[account(mut, has_one = pool)]
    pub grad: Box<Account<'info, Grad>>,
    /// CHECK: equals grad.pool
    pub pool: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct OpenLock<'info> {
    #[account(mut, address = KEEPER @ GradError::NotKeeper)]
    pub keeper: Signer<'info>,
    #[account(mut, has_one = pool)]
    pub grad: Box<Account<'info, Grad>>,
    /// CHECK: equals grad.pool
    pub pool: UncheckedAccount<'info>,
    /// CHECK: check_pair
    pub lb_pair: UncheckedAccount<'info>,
    /// CHECK: the lock's dev: an address with no data, so it can pay rent
    #[account(mut, seeds = [DEV_SEED, grad.mint.as_ref()], bump)]
    pub dev: UncheckedAccount<'info>,
    /// CHECK: made by the lock program at an address only it can use
    #[account(mut)]
    pub lock: UncheckedAccount<'info>,
    #[account(address = grad.mint)]
    pub mint_x: Box<Account<'info, Mint>>,
    #[account(address = WSOL)]
    pub mint_y: Box<Account<'info, Mint>>,
    /// CHECK: made by the lock program
    #[account(mut)]
    pub vault_x: UncheckedAccount<'info>,
    /// CHECK: made by the lock program
    #[account(mut)]
    pub vault_y: UncheckedAccount<'info>,
    /// CHECK: checked by the lock program: dev's own
    #[account(mut)]
    pub dev_x: UncheckedAccount<'info>,
    /// CHECK: checked by the lock program: dev's own
    #[account(mut)]
    pub dev_y: UncheckedAccount<'info>,
    /// CHECK: made by DLMM
    #[account(mut, seeds = [SOL_SEED, lock.key().as_ref()], bump)]
    pub sol_position: UncheckedAccount<'info>,
    /// CHECK: made by DLMM
    #[account(mut, seeds = [COIN_SEED, lock.key().as_ref()], bump)]
    pub coin_position: UncheckedAccount<'info>,
    /// CHECK: checked by DLMM
    pub dlmm_event_authority: UncheckedAccount<'info>,
    pub dlmm_program: Program<'info, dlmm::program::LbClmm>,
    /// CHECK: the Evolving Lock
    #[account(address = LOCK_PROGRAM)]
    pub lock_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct MoveLiquidity<'info> {
    #[account(address = KEEPER @ GradError::NotKeeper)]
    pub keeper: Signer<'info>,
    #[account(has_one = pool, has_one = position, has_one = lock)]
    pub grad: Box<Account<'info, Grad>>,
    /// CHECK: this program's address, owns the DAMM position
    #[account(seeds = [AUTHORITY_SEED], bump)]
    pub authority: UncheckedAccount<'info>,
    /// CHECK: equals grad.pool
    #[account(mut)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: equals grad.position
    #[account(mut)]
    pub position: UncheckedAccount<'info>,
    /// CHECK: checked by DAMM
    pub position_nft_account: UncheckedAccount<'info>,
    /// CHECK: checked by DAMM
    #[account(mut)]
    pub token_a_vault: UncheckedAccount<'info>,
    /// CHECK: checked by DAMM
    #[account(mut)]
    pub token_b_vault: UncheckedAccount<'info>,
    /// CHECK: checked by DAMM
    pub damm_authority: UncheckedAccount<'info>,
    /// CHECK: checked by DAMM
    pub damm_event_authority: UncheckedAccount<'info>,
    pub damm_program: Program<'info, damm::program::CpAmm>,

    /// CHECK: check_pair
    #[account(mut)]
    pub lb_pair: UncheckedAccount<'info>,
    /// CHECK: checked by DLMM
    #[account(mut)]
    pub reserve_x: UncheckedAccount<'info>,
    /// CHECK: checked by DLMM
    #[account(mut)]
    pub reserve_y: UncheckedAccount<'info>,
    /// CHECK: checked by DLMM
    pub dlmm_event_authority: UncheckedAccount<'info>,
    pub dlmm_program: Program<'info, dlmm::program::LbClmm>,

    /// CHECK: the lock's dev
    #[account(seeds = [DEV_SEED, grad.mint.as_ref()], bump)]
    pub dev: UncheckedAccount<'info>,
    /// CHECK: equals grad.lock
    #[account(mut)]
    pub lock: UncheckedAccount<'info>,
    /// the lock's vault: the principal goes straight here
    #[account(mut, seeds = [morph_lock::VAULT_SEED, lock.key().as_ref(), mint_x.key().as_ref()], bump, seeds::program = LOCK_PROGRAM)]
    pub vault_x: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [morph_lock::VAULT_SEED, lock.key().as_ref(), mint_y.key().as_ref()], bump, seeds::program = LOCK_PROGRAM)]
    pub vault_y: Box<Account<'info, TokenAccount>>,
    /// CHECK: made by open_lock for this lock
    #[account(mut, seeds = [SOL_SEED, lock.key().as_ref()], bump)]
    pub sol_position: UncheckedAccount<'info>,
    /// CHECK: made by open_lock for this lock
    #[account(mut, seeds = [COIN_SEED, lock.key().as_ref()], bump)]
    pub coin_position: UncheckedAccount<'info>,
    #[account(address = grad.mint)]
    pub mint_x: Box<Account<'info, Mint>>,
    #[account(address = WSOL)]
    pub mint_y: Box<Account<'info, Mint>>,
    /// CHECK: the Evolving Lock
    #[account(address = LOCK_PROGRAM)]
    pub lock_program: UncheckedAccount<'info>,
    /// CHECK: SPL memo program, checked by the lock
    pub memo_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct LockInPlace<'info> {
    /// CHECK: this position's record, if it was registered
    #[account(seeds = [GRAD_SEED, position.key().as_ref()], bump)]
    pub grad: UncheckedAccount<'info>,
    /// CHECK: this program's address, owns the DAMM position
    #[account(seeds = [AUTHORITY_SEED], bump)]
    pub authority: UncheckedAccount<'info>,
    /// CHECK: read(); DAMM checks it is the position's pool
    #[account(mut)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: read()
    #[account(mut)]
    pub position: UncheckedAccount<'info>,
    /// CHECK: checked by DAMM
    pub position_nft_account: UncheckedAccount<'info>,
    /// CHECK: checked by DAMM
    pub damm_event_authority: UncheckedAccount<'info>,
    pub damm_program: Program<'info, damm::program::CpAmm>,
}

#[derive(Accounts)]
pub struct SetKeeper<'info> {
    #[account(address = OWNER @ GradError::NotOwner)]
    pub owner: Signer<'info>,
    /// CHECK: only picks the dev address
    pub mint: UncheckedAccount<'info>,
    /// CHECK: the lock's dev
    #[account(seeds = [DEV_SEED, mint.key().as_ref()], bump)]
    pub dev: UncheckedAccount<'info>,
    /// CHECK: the lock program checks that dev is its dev
    #[account(mut)]
    pub lock: UncheckedAccount<'info>,
    /// CHECK: the Evolving Lock
    #[account(address = LOCK_PROGRAM)]
    pub lock_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct ClaimCurve<'info> {
    /// CHECK: this program's address, the config's fee claimer
    #[account(seeds = [AUTHORITY_SEED], bump)]
    pub authority: UncheckedAccount<'info>,
    #[account(mut, token::mint = mint_x, token::authority = TREASURY)]
    pub treasury_x: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = mint_y, token::authority = TREASURY)]
    pub treasury_y: Box<Account<'info, TokenAccount>>,
    pub mint_x: Box<Account<'info, Mint>>,
    pub mint_y: Box<Account<'info, Mint>>,
    /// CHECK: DBC checks that it is the coin's and pays us
    pub config: UncheckedAccount<'info>,
    /// CHECK: checked by DBC
    #[account(mut)]
    pub virtual_pool: UncheckedAccount<'info>,
    /// CHECK: checked by DBC
    #[account(mut)]
    pub base_vault: UncheckedAccount<'info>,
    /// CHECK: checked by DBC
    #[account(mut)]
    pub quote_vault: UncheckedAccount<'info>,
    /// CHECK: checked by DBC
    pub dbc_authority: UncheckedAccount<'info>,
    /// CHECK: checked by DBC
    pub dbc_event_authority: UncheckedAccount<'info>,
    pub dbc_program: Program<'info, dbc::program::DynamicBondingCurve>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct ClaimPool<'info> {
    /// CHECK: this program's address, owns the DAMM position
    #[account(seeds = [AUTHORITY_SEED], bump)]
    pub authority: UncheckedAccount<'info>,
    /// CHECK: the coin's fee address
    #[account(seeds = [DEV_SEED, mint_x.key().as_ref()], bump)]
    pub dev: UncheckedAccount<'info>,
    #[account(mut, token::mint = mint_x, token::authority = dev)]
    pub dev_x: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = mint_y, token::authority = dev)]
    pub dev_y: Box<Account<'info, TokenAccount>>,
    /// DAMM checks that this is the pool's token A
    pub mint_x: Box<Account<'info, Mint>>,
    pub mint_y: Box<Account<'info, Mint>>,
    /// CHECK: checked by DAMM
    #[account(mut)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: checked by DAMM
    #[account(mut)]
    pub position: UncheckedAccount<'info>,
    /// CHECK: checked by DAMM
    pub position_nft_account: UncheckedAccount<'info>,
    /// CHECK: checked by DAMM
    #[account(mut)]
    pub token_a_vault: UncheckedAccount<'info>,
    /// CHECK: checked by DAMM
    #[account(mut)]
    pub token_b_vault: UncheckedAccount<'info>,
    /// CHECK: checked by DAMM
    pub damm_authority: UncheckedAccount<'info>,
    /// CHECK: checked by DAMM
    pub damm_event_authority: UncheckedAccount<'info>,
    pub damm_program: Program<'info, damm::program::CpAmm>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct SplitFees<'info> {
    /// CHECK: read(); says which coin, and who its creator is
    pub virtual_pool: UncheckedAccount<'info>,
    #[account(mint::token_program = token_program)]
    pub mint: Box<InterfaceAccount<'info, token_interface::Mint>>,
    #[account(mut, token::mint = mint, token::token_program = token_program)]
    pub from: Box<InterfaceAccount<'info, token_interface::TokenAccount>>,
    /// CHECK: from's owner: the coin's dev, or our own address for leftover coins
    pub signer: UncheckedAccount<'info>,
    #[account(mut, token::mint = mint)]
    pub creator_to: Box<InterfaceAccount<'info, token_interface::TokenAccount>>,
    #[account(mut, token::mint = mint, token::authority = TREASURY)]
    pub treasury_to: Box<InterfaceAccount<'info, token_interface::TokenAccount>>,
    pub token_program: Interface<'info, token_interface::TokenInterface>,
}

#[derive(Accounts)]
pub struct SweepRent<'info> {
    /// CHECK: only picks the dev address
    pub mint: UncheckedAccount<'info>,
    /// CHECK: the coin's fee address
    #[account(mut, seeds = [DEV_SEED, mint.key().as_ref()], bump)]
    pub dev: UncheckedAccount<'info>,
    /// CHECK: Morph's wallet
    #[account(mut, address = TREASURY)]
    pub treasury: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

// ---------------------------------------------------------------- events & errors

#[event]
pub struct Moved {
    pub position: Pubkey,
    pub lock: Pubkey,
    pub liquidity: u128,
    pub left: u128,
}

#[error_code]
pub enum GradError {
    #[msg("Not a migrated coin of Morph's launch config")]
    NotOurCoin, // 6000
    #[msg("Not the pool this coin must use")]
    WrongPool, // 6001
    #[msg("Not the position the coin's migration made")]
    WrongPosition, // 6002
    #[msg("Only Morph's keeper can do this")]
    NotKeeper, // 6003
    #[msg("Only the owner wallet can do this")]
    NotOwner, // 6004
    #[msg("Too soon after the last price reading")]
    TooSoon, // 6005
    #[msg("Not enough recent price readings yet")]
    NotReady, // 6006
    #[msg("The price is moving too much")]
    PriceMoving, // 6007
    #[msg("The two pools' prices don't agree")]
    PoolsDisagree, // 6008
    #[msg("The price left the open positions' range; open a new lock")]
    PriceLeft, // 6009
    #[msg("Tokens would be left idle in the lock")]
    LeftIdle, // 6010
    #[msg("Can only be locked in place 7 days after the migration")]
    TooEarly, // 6011
    #[msg("A lock is open for placing; wait for its hour to pass")]
    StillPlacing, // 6012
    #[msg("Not a fee account of this coin")]
    WrongSource, // 6013
    #[msg("Not the creator's token account")]
    WrongReceiver, // 6014
    #[msg("Wrong account")]
    BadAccounts, // 6015
    #[msg("Math overflow")]
    Math, // 6016
    #[msg("The coin's launch config isn't on Morph's terms")]
    BadTerms, // 6017
    #[msg("The price is too far above the graduation price")]
    PriceTooHigh, // 6018
}
