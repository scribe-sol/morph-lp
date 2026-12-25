//! Morph Evolving Lock
//!
//! The bond (simple lock) with one addition: after the shape is sealed, a
//! keeper may still reshape the locked liquidity, but only in directions that
//! make every quote the same or better for the vault ("ratchet"):
//!
//! * SOL (Y) may only move to the same or LOWER prices: the vault's bids only
//!   get cheaper.
//! * The coin (X) may only move to the same or HIGHER prices: the vault's asks
//!   only get dearer.
//! * Never into the active bin, and only one side per add.
//!
//! No trade can then go worse for the vault than it would have without the
//! reshape, so pumping or dumping the pool before a reshape gains nothing.
//! The check needs no price reference: `reshape` measures what each remove
//! returned to the vault and what each add took from it, and places those
//! amounts at the worst-case bin of their range (removed SOL at the bottom of
//! the removed range, added SOL at the top of the added range; the reverse for
//! the coin). It reads no bin or share data, so it can't be fooled by bin
//! contents, limit orders or rounding.
//!
//! Life of a lock:
//! 1. `create_lock`: the dev moves coin and SOL into the vault, picks the lock
//!    length (1 to 3,650 days, or 0 = permanent) and a keeper (or none).
//! 2. `open_position` / `add_liquidity`: the dev places the vault, under the
//!    bond's placement rules (one hour window, price near the pool's reference,
//!    one side per add, off the active bin).
//! 3. `seal` (or the window closing) fixes the placement.
//! 4. Until unlock: `reshape` (keeper or dev) under the ratchet; `claim_fees`
//!    pays the dev only; nothing leaves the pool or the vault.
//! 5. After unlock (never if permanent): the dev removes, closes and withdraws.
//!
//! AI-reviewed. Not reviewed by a human audit firm.

use anchor_lang::prelude::*;
use anchor_spl::token_interface::{
    transfer_checked, Mint, TokenAccount, TokenInterface, TransferChecked,
};

declare_id!("G7KseUgHNWS49LvsJfhQbKsS3tLaNLUbQwsqCSUiUBkH"); // live on mainnet (lock-mainnet.json)

declare_program!(dlmm_lock);
pub use dlmm_lock as dlmm;

pub const LOCK_SEED: &[u8] = b"lock";
pub const VAULT_SEED: &[u8] = b"vault";
pub const DAY: i64 = 86_400;
pub const MAX_LOCK_DAYS: u16 = 3_650;
/// `lock_days` value meaning "never unlocks".
pub const PERMANENT: u16 = 0;
pub const PLACE_WINDOW_SECS: i64 = 3_600;
pub const PRICE_BAND_BPS: u64 = 300;
pub const MIN_FILTER_PERIOD: u16 = 60;
/// Reshaped liquidity must stay within 4x of the price either way (griefing
/// limit only: pushing liquidity far away is safe for the vault but useless).
/// ln(4) in units of 1e-4.
pub const DEPTH_BAND_LN: u64 = 13_863;
/// Removed tokens a reshape may leave idle in the vault: DLMM rounds down at most once
/// per bin an add spreads over, plus this. Absolute, so repeated reshapes can't grind
/// liquidity out of the pool into the vault (review B1).
pub const DUST_UNITS: u64 = 16;
pub const MEMO_ID: Pubkey = pubkey!("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
pub const STABLE_MINTS: [Pubkey; 2] = [
    pubkey!("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"), // USDC
    pubkey!("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"), // USDT
];

#[program]
pub mod morph_lock {
    use super::*;

    /// Lock `amount_x` + `amount_y` for `lock_days` (1..=MAX_LOCK_DAYS, or 0 = permanent).
    pub fn create_lock(
        ctx: Context<CreateLock>,
        id: u64,
        lock_days: u16,
        keeper: Pubkey,
        amount_x: u64,
        amount_y: u64,
    ) -> Result<()> {
        let pair = read_pair(&ctx.accounts.lb_pair)?;
        check_pool(&pair)?;
        refuse_risky_mint(&ctx.accounts.mint_x, false)?;
        refuse_risky_mint(&ctx.accounts.mint_y, true)?;
        require_keys_eq!(pair.token_x_mint, ctx.accounts.mint_x.key(), LockError::WrongMint);
        require_keys_eq!(pair.token_y_mint, ctx.accounts.mint_y.key(), LockError::WrongMint);

        let now = Clock::get()?.unix_timestamp;
        let lock = &mut ctx.accounts.lock;
        lock.dev = ctx.accounts.dev.key();
        lock.keeper = keeper;
        lock.lb_pair = ctx.accounts.lb_pair.key();
        lock.mint_x = ctx.accounts.mint_x.key();
        lock.mint_y = ctx.accounts.mint_y.key();
        lock.vault_x = ctx.accounts.vault_x.key();
        lock.vault_y = ctx.accounts.vault_y.key();
        lock.id = id;
        lock.created_at = now;
        lock.unlock_at = unlock_time(now, lock_days)?;
        lock.sealed = false;
        lock.deposited_x = amount_x;
        lock.deposited_y = amount_y;
        lock.bump = ctx.bumps.lock;
        lock.anchor_bin = pair.active_id;

        let a = &ctx.accounts;
        deposit(&a.dev, &a.dev_x, &a.vault_x, &a.mint_x, &a.token_x_program, amount_x)?;
        deposit(&a.dev, &a.dev_y, &a.vault_y, &a.mint_y, &a.token_y_program, amount_y)?;

        emit!(LockCreated {
            lock: a.lock.key(),
            dev: a.lock.dev,
            keeper,
            lb_pair: a.lock.lb_pair,
            unlock_at: a.lock.unlock_at,
            amount_x,
            amount_y,
        });
        Ok(())
    }

    /// Move the unlock later (`lock_days` from now), or make it permanent (0).
    pub fn extend_lock(ctx: Context<DevOnly>, lock_days: u16) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let lock = &mut ctx.accounts.lock;
        let new_unlock = unlock_time(now, lock_days)?;
        require!(new_unlock > lock.unlock_at, LockError::CannotShorten);
        lock.unlock_at = new_unlock;
        emit!(LockExtended { lock: lock.key(), unlock_at: new_unlock });
        Ok(())
    }

    /// Fix the placement. Reshaping (under the ratchet) starts after this.
    pub fn seal(ctx: Context<DevOnly>) -> Result<()> {
        let lock = &mut ctx.accounts.lock;
        require!(!lock.sealed, LockError::Sealed);
        lock.sealed = true;
        emit!(LockSealed { lock: lock.key() });
        Ok(())
    }

    /// Hand the reshaping role to another keeper, or to nobody (default key).
    pub fn set_keeper(ctx: Context<DevOnly>, keeper: Pubkey) -> Result<()> {
        ctx.accounts.lock.keeper = keeper;
        emit!(KeeperSet { lock: ctx.accounts.lock.key(), keeper });
        Ok(())
    }

    /// Open a lock-owned position on the lock's pair; the signer pays the rent.
    /// The dev may always; the keeper only after placement. A new position is
    /// empty: liquidity only reaches it through `add_liquidity` (placement) or
    /// `reshape` (ratchet).
    pub fn open_position(ctx: Context<OpenPosition>, lower_bin_id: i32, width: i32) -> Result<()> {
        let lock = &ctx.accounts.lock;
        let who = ctx.accounts.payer.key();
        require!(
            who == lock.dev || (who == lock.keeper && !placing(lock)?),
            LockError::NotOperator
        );
        let seeds = lock_seeds!(lock);
        dlmm::cpi::initialize_position(
            CpiContext::new_with_signer(
                ctx.accounts.dlmm_program.to_account_info(),
                dlmm::cpi::accounts::InitializePosition {
                    payer: ctx.accounts.payer.to_account_info(),
                    position: ctx.accounts.position.to_account_info(),
                    lb_pair: ctx.accounts.lb_pair.to_account_info(),
                    owner: ctx.accounts.lock.to_account_info(),
                    system_program: ctx.accounts.system_program.to_account_info(),
                    rent: ctx.accounts.rent.to_account_info(),
                    event_authority: ctx.accounts.event_authority.to_account_info(),
                    program: ctx.accounts.dlmm_program.to_account_info(),
                },
                &[&seeds[..]],
            ),
            lower_bin_id,
            width,
        )
    }

    /// Placement: dev only, before seal and inside the window, with the bond's rules.
    pub fn add_liquidity<'info>(
        ctx: Context<'_, '_, 'info, 'info, Liquidity<'info>>,
        params: dlmm::types::LiquidityParameterByStrategy,
    ) -> Result<()> {
        require!(placing(&ctx.accounts.lock)?, LockError::Sealed);
        let pair = read_pair(&ctx.accounts.lb_pair)?;
        check_position_strict(&ctx.accounts.position, &ctx.accounts.lock.key(), &ctx.accounts.lb_pair.key())?;
        check_pool(&pair)?;
        check_price(pair.active_id, pair.v_parameters.index_reference, pair.bin_step)?;
        check_side(&params, pair.active_id)?;
        ctx.accounts.lock.anchor_bin = pair.active_id;
        let a = &ctx.accounts;
        cpi_add(
            &a.cpi(),
            a.position.to_account_info(),
            ctx.remaining_accounts.to_vec(),
            params,
        )
    }

    /// Reshape under the ratchet. Keeper or dev, after placement.
    ///
    /// `remaining_accounts` = the `n_positions` lock-owned positions, then bin
    /// arrays; each op names its position by index and its bin arrays by a
    /// slice of the bin-array part. All removes run first, then all adds.
    pub fn reshape<'info>(
        ctx: Context<'_, '_, 'info, 'info, Reshape<'info>>,
        n_positions: u8,
        removes: Vec<RemoveOp>,
        adds: Vec<AddOp>,
    ) -> Result<()> {
        {
            let lock = &ctx.accounts.lock;
            let who = ctx.accounts.operator.key();
            require!(who == lock.dev || who == lock.keeper, LockError::NotOperator);
            require!(!placing(lock)?, LockError::NotSealed);
            require!(Clock::get()?.unix_timestamp < lock.unlock_at, LockError::Unlocked);
        }
        let pair = read_pair(&ctx.accounts.lb_pair)?;
        let n = n_positions as usize;
        require!(n <= ctx.remaining_accounts.len(), LockError::BadOp);
        let (positions, bins) = ctx.remaining_accounts.split_at(n);
        let lock_key = ctx.accounts.lock.key();
        for p in positions {
            require!(p.is_writable, LockError::NotLockPosition);
            check_position_strict(p, &lock_key, &ctx.accounts.lb_pair.key())?;
        }
        let slice = |s: &BinSlice| -> Result<Vec<AccountInfo<'info>>> {
            let (a, b) = (s.start as usize, s.start as usize + s.len as usize);
            require!(b <= bins.len(), LockError::BadOp);
            Ok(bins[a..b].to_vec())
        };
        let pos = |i: u8| -> Result<AccountInfo<'info>> {
            positions.get(i as usize).cloned().ok_or(error!(LockError::BadOp))
        };

        let mut book = Book::default();
        for r in &removes {
            require!(r.from_bin_id <= r.to_bin_id, LockError::BadOp);
            let (x0, y0) = ctx.accounts.vault_amounts()?;
            let a = &ctx.accounts;
            let seeds = lock_seeds!(a.lock);
            dlmm::cpi::remove_liquidity_by_range2(
                CpiContext::new_with_signer(
                    a.dlmm_program.to_account_info(),
                    dlmm::cpi::accounts::RemoveLiquidityByRange2 {
                        position: pos(r.pos)?,
                        lb_pair: a.lb_pair.to_account_info(),
                        bin_array_bitmap_extension: a.bitmap_extension(),
                        user_token_x: a.vault_x.to_account_info(),
                        user_token_y: a.vault_y.to_account_info(),
                        reserve_x: a.reserve_x.to_account_info(),
                        reserve_y: a.reserve_y.to_account_info(),
                        token_x_mint: a.mint_x.to_account_info(),
                        token_y_mint: a.mint_y.to_account_info(),
                        sender: a.lock.to_account_info(),
                        token_x_program: a.token_x_program.to_account_info(),
                        token_y_program: a.token_y_program.to_account_info(),
                        memo_program: a.memo_program.to_account_info(),
                        event_authority: a.event_authority.to_account_info(),
                        program: a.dlmm_program.to_account_info(),
                    },
                    &[&seeds[..]],
                )
                .with_remaining_accounts(slice(&r.bins)?),
                r.from_bin_id,
                r.to_bin_id,
                r.bps_to_remove,
                no_hooks(),
            )?;
            let (x1, y1) = ctx.accounts.vault_amounts()?;
            let dx = x1.checked_sub(x0).ok_or(LockError::Math)?;
            let dy = y1.checked_sub(y0).ok_or(LockError::Math)?;
            // worst case for the ratchet: removed SOL sat at the bottom of the
            // range, removed coin at the top
            book.removed_y.push((r.from_bin_id, dy));
            book.removed_x.push((r.to_bin_id, dx));
        }

        let band = depth_band_bins(pair.bin_step);
        let anchor = ctx.accounts.lock.anchor_bin.max(pair.active_id);
        for op in &adds {
            check_side(&op.params, pair.active_id)?;
            let s = &op.params.strategy_parameters;
            // SOL: within the band under the highest price seen (a dump first can't lower the floor).
            // Coin: within the band over the current price (lifting it further only keeps it unsold).
            require!(
                (s.min_bin_id as i64) >= anchor as i64 - band
                    && (s.max_bin_id as i64) <= pair.active_id as i64 + band,
                LockError::TooFar
            );
            // an add can only spend what this reshape removed and hasn't put back yet
            let mut params = op.params.clone();
            params.amount_x = params.amount_x.min(book.unspent_x());
            params.amount_y = params.amount_y.min(book.unspent_y());
            require!(params.amount_x > 0 || params.amount_y > 0, LockError::BadOp);
            // refuse early with the requested amounts; the measured ones are checked at the end
            book.added_y.push((s.max_bin_id, params.amount_y));
            book.added_x.push((s.min_bin_id, params.amount_x));
            book.check_direction()?;
            book.added_y.pop();
            book.added_x.pop();
            let (x0, y0) = ctx.accounts.vault_amounts()?;
            let a = &ctx.accounts;
            cpi_add(&a.cpi(), pos(op.pos)?, slice(&op.bins)?, params)?;
            let (x1, y1) = ctx.accounts.vault_amounts()?;
            let dx = x0.checked_sub(x1).ok_or(LockError::Math)?;
            let dy = y0.checked_sub(y1).ok_or(LockError::Math)?;
            // worst case: added SOL sits at the top of its range, coin at the bottom
            book.added_y.push((s.max_bin_id, dy));
            book.added_x.push((s.min_bin_id, dx));
            book.add_bins += (s.max_bin_id as i64 - s.min_bin_id as i64 + 1) as u64;
        }

        book.check()?;
        ctx.accounts.lock.anchor_bin = anchor;
        emit!(Reshaped {
            lock: lock_key,
            active_id: pair.active_id,
            removed_x: book.total(&book.removed_x),
            removed_y: book.total(&book.removed_y),
            added_x: book.total(&book.added_x),
            added_y: book.total(&book.added_y),
        });
        Ok(())
    }

    /// After unlock: pull liquidity from a lock-owned position back into the vault.
    pub fn remove_liquidity<'info>(
        ctx: Context<'_, '_, 'info, 'info, Liquidity<'info>>,
        from_bin_id: i32,
        to_bin_id: i32,
        bps_to_remove: u16,
    ) -> Result<()> {
        require!(Clock::get()?.unix_timestamp >= ctx.accounts.lock.unlock_at, LockError::StillLocked);
        let a = &ctx.accounts;
        check_position(&a.position, &a.lock.key(), &a.lb_pair.key())?;
        let seeds = lock_seeds!(a.lock);
        dlmm::cpi::remove_liquidity_by_range2(
            CpiContext::new_with_signer(
                a.dlmm_program.to_account_info(),
                dlmm::cpi::accounts::RemoveLiquidityByRange2 {
                    position: a.position.to_account_info(),
                    lb_pair: a.lb_pair.to_account_info(),
                    bin_array_bitmap_extension: a.bitmap_extension(),
                    user_token_x: a.vault_x.to_account_info(),
                    user_token_y: a.vault_y.to_account_info(),
                    reserve_x: a.reserve_x.to_account_info(),
                    reserve_y: a.reserve_y.to_account_info(),
                    token_x_mint: a.mint_x.to_account_info(),
                    token_y_mint: a.mint_y.to_account_info(),
                    sender: a.lock.to_account_info(),
                    token_x_program: a.token_x_program.to_account_info(),
                    token_y_program: a.token_y_program.to_account_info(),
                    memo_program: a.memo_program.to_account_info(),
                    event_authority: a.event_authority.to_account_info(),
                    program: a.dlmm_program.to_account_info(),
                },
                &[&seeds[..]],
            )
            .with_remaining_accounts(ctx.remaining_accounts.to_vec()),
            from_bin_id,
            to_bin_id,
            bps_to_remove,
            no_hooks(),
        )
    }

    /// Claim swap fees from a lock-owned position. Anyone may call it; the fees
    /// only ever go to the dev's own token accounts.
    pub fn claim_fees<'info>(
        ctx: Context<'_, '_, 'info, 'info, ClaimFees<'info>>,
        min_bin_id: i32,
        max_bin_id: i32,
    ) -> Result<()> {
        let a = &ctx.accounts;
        check_position(&a.position, &a.lock.key(), &a.lb_pair.key())?;
        let seeds = lock_seeds!(a.lock);
        dlmm::cpi::claim_fee2(
            CpiContext::new_with_signer(
                a.dlmm_program.to_account_info(),
                dlmm::cpi::accounts::ClaimFee2 {
                    lb_pair: a.lb_pair.to_account_info(),
                    position: a.position.to_account_info(),
                    sender: a.lock.to_account_info(),
                    reserve_x: a.reserve_x.to_account_info(),
                    reserve_y: a.reserve_y.to_account_info(),
                    user_token_x: a.dev_x.to_account_info(),
                    user_token_y: a.dev_y.to_account_info(),
                    token_x_mint: a.mint_x.to_account_info(),
                    token_y_mint: a.mint_y.to_account_info(),
                    token_program_x: a.token_x_program.to_account_info(),
                    token_program_y: a.token_y_program.to_account_info(),
                    memo_program: a.memo_program.to_account_info(),
                    event_authority: a.event_authority.to_account_info(),
                    program: a.dlmm_program.to_account_info(),
                },
                &[&seeds[..]],
            )
            .with_remaining_accounts(ctx.remaining_accounts.to_vec()),
            min_bin_id,
            max_bin_id,
            no_hooks(),
        )
    }

    /// Claim farm rewards (if Meteora ever funds the pair) from a lock-owned position. Anyone
    /// may call it; the rewards only ever go to the dev's own token account (review L-1).
    pub fn claim_rewards<'info>(
        ctx: Context<'_, '_, 'info, 'info, ClaimRewards<'info>>,
        reward_index: u64,
        min_bin_id: i32,
        max_bin_id: i32,
    ) -> Result<()> {
        let a = &ctx.accounts;
        check_position(&a.position, &a.lock.key(), &a.lb_pair.key())?;
        let seeds = lock_seeds!(a.lock);
        dlmm::cpi::claim_reward2(
            CpiContext::new_with_signer(
                a.dlmm_program.to_account_info(),
                dlmm::cpi::accounts::ClaimReward2 {
                    lb_pair: a.lb_pair.to_account_info(),
                    position: a.position.to_account_info(),
                    sender: a.lock.to_account_info(),
                    reward_vault: a.reward_vault.to_account_info(),
                    reward_mint: a.reward_mint.to_account_info(),
                    user_token_account: a.dev_reward.to_account_info(),
                    token_program: a.token_program.to_account_info(),
                    memo_program: a.memo_program.to_account_info(),
                    event_authority: a.event_authority.to_account_info(),
                    program: a.dlmm_program.to_account_info(),
                },
                &[&seeds[..]],
            )
            .with_remaining_accounts(ctx.remaining_accounts.to_vec()),
            reward_index,
            min_bin_id,
            max_bin_id,
            no_hooks(),
        )
    }

    /// Close an empty lock-owned position (DLMM refuses non-empty ones).
    /// Keeper or dev; the rent always goes to the dev.
    pub fn close_position(ctx: Context<ClosePosition>) -> Result<()> {
        let a = &ctx.accounts;
        let who = a.operator.key();
        require!(who == a.lock.dev || who == a.lock.keeper, LockError::NotOperator);
        check_position(&a.position, &a.lock.key(), &a.lock.lb_pair)?;
        let seeds = lock_seeds!(a.lock);
        dlmm::cpi::close_position2(CpiContext::new_with_signer(
            a.dlmm_program.to_account_info(),
            dlmm::cpi::accounts::ClosePosition2 {
                position: a.position.to_account_info(),
                sender: a.lock.to_account_info(),
                rent_receiver: a.dev.to_account_info(),
                event_authority: a.event_authority.to_account_info(),
                program: a.dlmm_program.to_account_info(),
            },
            &[&seeds[..]],
        ))
    }

    /// After unlock, the dev takes the vault tokens back. Never if permanent.
    pub fn withdraw(ctx: Context<Withdraw>, amount_x: u64, amount_y: u64) -> Result<()> {
        require!(Clock::get()?.unix_timestamp >= ctx.accounts.lock.unlock_at, LockError::StillLocked);
        let a = &ctx.accounts;
        let seeds = lock_seeds!(a.lock);
        for (amount, from, to, mint, prog) in [
            (amount_x, &a.vault_x, &a.dev_x, &a.mint_x, &a.token_x_program),
            (amount_y, &a.vault_y, &a.dev_y, &a.mint_y, &a.token_y_program),
        ] {
            if amount == 0 {
                continue;
            }
            transfer_checked(
                CpiContext::new_with_signer(
                    prog.to_account_info(),
                    TransferChecked {
                        from: from.to_account_info(),
                        mint: mint.to_account_info(),
                        to: to.to_account_info(),
                        authority: a.lock.to_account_info(),
                    },
                    &[&seeds[..]],
                ),
                amount,
                mint.decimals,
            )?;
        }
        emit!(LockWithdrawn { lock: a.lock.key(), amount_x, amount_y });
        Ok(())
    }
}

// ---------------------------------------------------------------- ratchet

/// Token flows of one reshape, each placed at its worst-case bin.
#[derive(Default)]
pub struct Book {
    pub removed_x: Vec<(i32, u64)>,
    pub removed_y: Vec<(i32, u64)>,
    pub added_x: Vec<(i32, u64)>,
    pub added_y: Vec<(i32, u64)>,
    /// bins the adds spread over (rounding allowance)
    pub add_bins: u64,
}

impl Book {
    pub fn total(&self, v: &[(i32, u64)]) -> u64 {
        v.iter().fold(0u64, |s, (_, a)| s.saturating_add(*a))
    }

    pub fn unspent_x(&self) -> u64 {
        self.total(&self.removed_x).saturating_sub(self.total(&self.added_x))
    }

    pub fn unspent_y(&self) -> u64 {
        self.total(&self.removed_y).saturating_sub(self.total(&self.added_y))
    }

    /// For every price b:
    ///   SOL added at bins >= b  <=  SOL removed from bins >= b   (bids only move down)
    ///   coin added at bins <= b <=  coin removed from bins <= b  (asks only move up)
    /// and everything removed goes back into the pool (bar rounding).
    pub fn check(&self) -> Result<()> {
        self.check_direction()?;
        for (added, removed) in [(&self.added_x, &self.removed_x), (&self.added_y, &self.removed_y)] {
            let (a, r) = (self.total(added), self.total(removed));
            let dust = self.add_bins.saturating_add(DUST_UNITS);
            require!(a.saturating_add(dust) >= r, LockError::LeftIdle);
        }
        Ok(())
    }

    /// The two price rules alone.
    pub fn check_direction(&self) -> Result<()> {
        let sum = |v: &[(i32, u64)], f: &dyn Fn(i32) -> bool| -> u128 {
            v.iter().filter(|(b, _)| f(*b)).map(|(_, a)| *a as u128).sum()
        };
        for &(b, _) in &self.added_y {
            require!(
                sum(&self.added_y, &|x| x >= b) <= sum(&self.removed_y, &|x| x >= b),
                LockError::SolUp
            );
        }
        for &(b, _) in &self.added_x {
            require!(
                sum(&self.added_x, &|x| x <= b) <= sum(&self.removed_x, &|x| x <= b),
                LockError::CoinDown
            );
        }
        Ok(())
    }
}

// ---------------------------------------------------------------- helpers

#[macro_export]
macro_rules! lock_seeds {
    ($lock:expr) => {
        [
            LOCK_SEED,
            $lock.lb_pair.as_ref(),
            $lock.dev.as_ref(),
            &$lock.id.to_le_bytes(),
            &[$lock.bump],
        ]
    };
}

fn unlock_time(now: i64, lock_days: u16) -> Result<i64> {
    if lock_days == PERMANENT {
        return Ok(i64::MAX);
    }
    require!(lock_days <= MAX_LOCK_DAYS, LockError::BadLockDays);
    Ok(now.checked_add(DAY * lock_days as i64).ok_or(LockError::Math)?)
}

fn deposit<'info>(
    dev: &Signer<'info>,
    from: &InterfaceAccount<'info, TokenAccount>,
    to: &InterfaceAccount<'info, TokenAccount>,
    mint: &InterfaceAccount<'info, Mint>,
    prog: &Interface<'info, TokenInterface>,
    amount: u64,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    transfer_checked(
        CpiContext::new(
            prog.to_account_info(),
            TransferChecked {
                from: from.to_account_info(),
                mint: mint.to_account_info(),
                to: to.to_account_info(),
                authority: dev.to_account_info(),
            },
        ),
        amount,
        mint.decimals,
    )
}

/// Accounts shared by the liquidity CPIs.
pub struct Cpi<'info> {
    lock: AccountInfo<'info>,
    seeds_lock: (Pubkey, Pubkey, u64, u8),
    lb_pair: AccountInfo<'info>,
    bitmap: Option<AccountInfo<'info>>,
    vault_x: AccountInfo<'info>,
    vault_y: AccountInfo<'info>,
    reserve_x: AccountInfo<'info>,
    reserve_y: AccountInfo<'info>,
    mint_x: AccountInfo<'info>,
    mint_y: AccountInfo<'info>,
    token_x_program: AccountInfo<'info>,
    token_y_program: AccountInfo<'info>,
    event_authority: AccountInfo<'info>,
    dlmm_program: AccountInfo<'info>,
}

fn cpi_add<'info>(
    c: &Cpi<'info>,
    position: AccountInfo<'info>,
    bins: Vec<AccountInfo<'info>>,
    params: dlmm::types::LiquidityParameterByStrategy,
) -> Result<()> {
    let (lb_pair, dev, id, bump) = c.seeds_lock;
    let id = id.to_le_bytes();
    let bump = [bump];
    let seeds: [&[u8]; 5] = [LOCK_SEED, lb_pair.as_ref(), dev.as_ref(), &id, &bump];
    dlmm::cpi::add_liquidity_by_strategy2(
        CpiContext::new_with_signer(
            c.dlmm_program.clone(),
            dlmm::cpi::accounts::AddLiquidityByStrategy2 {
                position,
                lb_pair: c.lb_pair.clone(),
                bin_array_bitmap_extension: c.bitmap.clone(),
                user_token_x: c.vault_x.clone(),
                user_token_y: c.vault_y.clone(),
                reserve_x: c.reserve_x.clone(),
                reserve_y: c.reserve_y.clone(),
                token_x_mint: c.mint_x.clone(),
                token_y_mint: c.mint_y.clone(),
                sender: c.lock.clone(),
                token_x_program: c.token_x_program.clone(),
                token_y_program: c.token_y_program.clone(),
                event_authority: c.event_authority.clone(),
                program: c.dlmm_program.clone(),
            },
            &[&seeds[..]],
        )
        .with_remaining_accounts(bins),
        params,
        no_hooks(),
    )
}

/// Read the parts of a DLMM pair the lock needs, after checking it really is one.
pub fn read_pair(info: &AccountInfo) -> Result<dlmm::accounts::LbPair> {
    require_keys_eq!(*info.owner, dlmm::ID, LockError::NotDlmmPair);
    let data = info.try_borrow_data()?;
    let size = std::mem::size_of::<dlmm::accounts::LbPair>();
    require!(data.len() >= 8 + size, LockError::NotDlmmPair);
    require!(
        data[..8] == *dlmm::accounts::LbPair::DISCRIMINATOR,
        LockError::NotDlmmPair
    );
    Ok(bytemuck::pod_read_unaligned(&data[8..8 + size]))
}

/// DLMM PositionV2 owned by this lock, on this pair. Reads only bytes 0..72,
/// so a future DLMM layout change can never block the unlock path.
pub fn check_position(info: &AccountInfo, lock: &Pubkey, lb_pair: &Pubkey) -> Result<()> {
    require_keys_eq!(*info.owner, dlmm::ID, LockError::NotLockPosition);
    let data = info.try_borrow_data()?;
    require!(data.len() >= 72, LockError::NotLockPosition);
    require!(
        data[..8] == *dlmm::accounts::PositionV2::DISCRIMINATOR,
        LockError::NotLockPosition
    );
    require!(data[8..40] == lb_pair.to_bytes(), LockError::NotLockPosition);
    require!(data[40..72] == lock.to_bytes(), LockError::NotLockPosition);
    Ok(())
}

/// check_position, plus: standard size (no extended position), no operator,
/// no native lock, no separate fee owner, no permissionless operations.
/// Every lock-made position looks like this; anything else is foreign.
pub fn check_position_strict(info: &AccountInfo, lock: &Pubkey, lb_pair: &Pubkey) -> Result<()> {
    use dlmm::accounts::PositionV2 as P;
    use std::mem::{offset_of, size_of};
    check_position(info, lock, lb_pair)?;
    let data = info.try_borrow_data()?;
    require!(data.len() == 8 + size_of::<P>(), LockError::NotLockPosition);
    let zero = |off: usize, len: usize| data[8 + off..8 + off + len].iter().all(|b| *b == 0);
    require!(zero(offset_of!(P, operator), 32), LockError::NotLockPosition);
    require!(zero(offset_of!(P, lock_release_point), 8), LockError::NotLockPosition);
    require!(zero(offset_of!(P, fee_owner), 32), LockError::NotLockPosition);
    require!(zero(offset_of!(P, permissionless_operation_bits), 1), LockError::NotLockPosition);
    Ok(())
}

/// Same pool rules as the bond.
fn check_pool(pair: &dlmm::accounts::LbPair) -> Result<()> {
    require!(pair.status == 0, LockError::PoolNotOpen);
    require!(pair.creator_pool_on_off_control == 0, LockError::PoolNotOpen);
    let clock = Clock::get()?;
    let now = match pair.activation_type {
        0 => clock.slot,
        1 => clock.unix_timestamp.max(0) as u64,
        _ => return err!(LockError::PoolNotOpen),
    };
    require!(now >= pair.activation_point, LockError::PoolNotOpen);
    require!(pair.parameters.filter_period >= MIN_FILTER_PERIOD, LockError::PoolNotOpen);
    Ok(())
}

/// Placement is open: not sealed, and inside the window after creation.
fn placing(lock: &Lock) -> Result<bool> {
    let now = Clock::get()?.unix_timestamp;
    Ok(!lock.sealed && now < lock.created_at.saturating_add(PLACE_WINDOW_SECS))
}

fn bps_to_bins(bps: u64, bin_step: u16) -> i64 {
    ((bps / bin_step.max(1) as u64) as i64).max(1)
}

/// Bins in DEPTH_BAND_LN: ln(4) / ln(1 + s), with ln(1 + s) ~ s (1 - s / 2).
pub fn depth_band_bins(bin_step: u16) -> i64 {
    let s = bin_step.clamp(1, 10_000) as u64;
    ((DEPTH_BAND_LN * 20_000 / (s * (20_000 - s))) as i64).max(1)
}

pub fn check_price(active: i32, index_reference: i32, bin_step: u16) -> Result<()> {
    require!(
        (active as i64 - index_reference as i64).abs() <= bps_to_bins(PRICE_BAND_BPS, bin_step),
        LockError::PriceMoved
    );
    Ok(())
}

/// One side per add, never touching the active bin.
pub fn check_side(p: &dlmm::types::LiquidityParameterByStrategy, active: i32) -> Result<()> {
    let s = &p.strategy_parameters;
    require!(s.min_bin_id <= s.max_bin_id, LockError::WrongSide);
    match (p.amount_x > 0, p.amount_y > 0) {
        (true, false) => require!(s.min_bin_id > active, LockError::WrongSide),
        (false, true) => require!(s.max_bin_id < active, LockError::WrongSide),
        _ => return err!(LockError::WrongSide),
    }
    Ok(())
}

/// Same allow-list as the bond.
fn refuse_risky_mint(mint: &InterfaceAccount<Mint>, quote_side: bool) -> Result<()> {
    if !(quote_side && STABLE_MINTS.contains(&mint.key())) {
        require!(mint.mint_authority.is_none(), LockError::LiveMintAuthority);
        require!(mint.freeze_authority.is_none(), LockError::LiveFreezeAuthority);
    }
    let info = mint.to_account_info();
    if *info.owner != anchor_spl::token_2022::ID {
        return Ok(());
    }
    use anchor_spl::token_2022::spl_token_2022::{
        extension::{BaseStateWithExtensions, ExtensionType, StateWithExtensions},
        state::Mint as MintState,
    };
    let data = info.try_borrow_data()?;
    let state = StateWithExtensions::<MintState>::unpack(&data).map_err(|_| LockError::RiskyMint)?;
    let kinds = state.get_extension_types().map_err(|_| LockError::RiskyMint)?;
    for k in kinds {
        require!(
            matches!(
                k,
                ExtensionType::MetadataPointer
                    | ExtensionType::TokenMetadata
                    | ExtensionType::GroupPointer
                    | ExtensionType::TokenGroup
                    | ExtensionType::GroupMemberPointer
                    | ExtensionType::TokenGroupMember
                    | ExtensionType::MintCloseAuthority
            ),
            LockError::RiskyMint
        );
    }
    if let Ok(c) = state.get_extension::<anchor_spl::token_2022::spl_token_2022::extension::mint_close_authority::MintCloseAuthority>() {
        let a: Option<Pubkey> = c.close_authority.into();
        require!(a.is_none(), LockError::RiskyMint);
    }
    Ok(())
}

fn no_hooks() -> dlmm::types::RemainingAccountsInfo {
    dlmm::types::RemainingAccountsInfo { slices: vec![] }
}

// ---------------------------------------------------------------- state & args

#[account]
#[derive(InitSpace)]
pub struct Lock {
    pub dev: Pubkey,
    pub keeper: Pubkey,
    pub lb_pair: Pubkey,
    pub mint_x: Pubkey,
    pub mint_y: Pubkey,
    pub vault_x: Pubkey,
    pub vault_y: Pubkey,
    pub id: u64,
    pub created_at: i64,
    /// i64::MAX = permanent
    pub unlock_at: i64,
    pub sealed: bool,
    pub deposited_x: u64,
    pub deposited_y: u64,
    pub bump: u8,
    /// Highest price (bin) seen at placement or a reshape. Reshaped SOL stays within the depth
    /// band under it, so trading the price down first can't push the lock's bids deeper (review M-1).
    pub anchor_bin: i32,
    pub _reserved: [u8; 60],
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug)]
pub struct BinSlice {
    pub start: u8,
    pub len: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct RemoveOp {
    pub pos: u8,
    pub from_bin_id: i32,
    pub to_bin_id: i32,
    pub bps_to_remove: u16,
    pub bins: BinSlice,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct AddOp {
    pub pos: u8,
    pub params: dlmm::types::LiquidityParameterByStrategy,
    pub bins: BinSlice,
}

// ---------------------------------------------------------------- accounts

#[derive(Accounts)]
#[instruction(id: u64)]
pub struct CreateLock<'info> {
    #[account(mut)]
    pub dev: Signer<'info>,
    /// CHECK: verified in read_pair (owner = DLMM, discriminator = LbPair)
    pub lb_pair: UncheckedAccount<'info>,
    #[account(
        init,
        payer = dev,
        space = 8 + Lock::INIT_SPACE,
        seeds = [LOCK_SEED, lb_pair.key().as_ref(), dev.key().as_ref(), &id.to_le_bytes()],
        bump
    )]
    pub lock: Account<'info, Lock>,
    #[account(mint::token_program = token_x_program)]
    pub mint_x: InterfaceAccount<'info, Mint>,
    #[account(mint::token_program = token_y_program)]
    pub mint_y: InterfaceAccount<'info, Mint>,
    #[account(
        init,
        payer = dev,
        seeds = [VAULT_SEED, lock.key().as_ref(), mint_x.key().as_ref()],
        bump,
        token::mint = mint_x,
        token::authority = lock,
        token::token_program = token_x_program
    )]
    pub vault_x: InterfaceAccount<'info, TokenAccount>,
    #[account(
        init,
        payer = dev,
        seeds = [VAULT_SEED, lock.key().as_ref(), mint_y.key().as_ref()],
        bump,
        token::mint = mint_y,
        token::authority = lock,
        token::token_program = token_y_program
    )]
    pub vault_y: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, token::mint = mint_x, token::authority = dev, token::token_program = token_x_program)]
    pub dev_x: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, token::mint = mint_y, token::authority = dev, token::token_program = token_y_program)]
    pub dev_y: InterfaceAccount<'info, TokenAccount>,
    pub token_x_program: Interface<'info, TokenInterface>,
    pub token_y_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct DevOnly<'info> {
    pub dev: Signer<'info>,
    #[account(mut, has_one = dev)]
    pub lock: Account<'info, Lock>,
}

#[derive(Accounts)]
pub struct OpenPosition<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(has_one = lb_pair)]
    pub lock: Account<'info, Lock>,
    #[account(mut)]
    pub position: Signer<'info>,
    /// CHECK: equals lock.lb_pair (has_one); DLMM checks the rest
    pub lb_pair: UncheckedAccount<'info>,
    pub dlmm_program: Program<'info, dlmm::program::LbClmm>,
    /// CHECK: DLMM event authority, checked by DLMM
    pub event_authority: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

/// add_liquidity (placement) and remove_liquidity (after unlock); dev only.
#[derive(Accounts)]
pub struct Liquidity<'info> {
    pub dev: Signer<'info>,
    #[account(
        mut,
        has_one = dev,
        has_one = lb_pair,
        has_one = vault_x,
        has_one = vault_y,
        has_one = mint_x,
        has_one = mint_y
    )]
    pub lock: Account<'info, Lock>,
    /// CHECK: check_position / check_position_strict
    #[account(mut)]
    pub position: UncheckedAccount<'info>,
    /// CHECK: equals lock.lb_pair (has_one)
    #[account(mut)]
    pub lb_pair: UncheckedAccount<'info>,
    /// CHECK: optional DLMM bitmap extension, checked by DLMM
    #[account(mut)]
    pub bin_array_bitmap_extension: Option<UncheckedAccount<'info>>,
    #[account(mut)]
    pub vault_x: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub vault_y: InterfaceAccount<'info, TokenAccount>,
    /// CHECK: checked by DLMM against the pair
    #[account(mut)]
    pub reserve_x: UncheckedAccount<'info>,
    /// CHECK: checked by DLMM against the pair
    #[account(mut)]
    pub reserve_y: UncheckedAccount<'info>,
    pub mint_x: InterfaceAccount<'info, Mint>,
    pub mint_y: InterfaceAccount<'info, Mint>,
    pub token_x_program: Interface<'info, TokenInterface>,
    pub token_y_program: Interface<'info, TokenInterface>,
    /// CHECK: SPL memo program
    #[account(address = MEMO_ID)]
    pub memo_program: UncheckedAccount<'info>,
    /// CHECK: DLMM event authority, checked by DLMM
    pub event_authority: UncheckedAccount<'info>,
    pub dlmm_program: Program<'info, dlmm::program::LbClmm>,
}

/// Reshape: keeper or dev. Positions and bin arrays in remaining_accounts.
#[derive(Accounts)]
pub struct Reshape<'info> {
    pub operator: Signer<'info>,
    #[account(
        mut,
        has_one = lb_pair,
        has_one = vault_x,
        has_one = vault_y,
        has_one = mint_x,
        has_one = mint_y
    )]
    pub lock: Account<'info, Lock>,
    /// CHECK: equals lock.lb_pair (has_one)
    #[account(mut)]
    pub lb_pair: UncheckedAccount<'info>,
    /// CHECK: optional DLMM bitmap extension, checked by DLMM
    #[account(mut)]
    pub bin_array_bitmap_extension: Option<UncheckedAccount<'info>>,
    #[account(mut)]
    pub vault_x: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub vault_y: InterfaceAccount<'info, TokenAccount>,
    /// CHECK: checked by DLMM against the pair
    #[account(mut)]
    pub reserve_x: UncheckedAccount<'info>,
    /// CHECK: checked by DLMM against the pair
    #[account(mut)]
    pub reserve_y: UncheckedAccount<'info>,
    pub mint_x: InterfaceAccount<'info, Mint>,
    pub mint_y: InterfaceAccount<'info, Mint>,
    pub token_x_program: Interface<'info, TokenInterface>,
    pub token_y_program: Interface<'info, TokenInterface>,
    /// CHECK: SPL memo program
    #[account(address = MEMO_ID)]
    pub memo_program: UncheckedAccount<'info>,
    /// CHECK: DLMM event authority, checked by DLMM
    pub event_authority: UncheckedAccount<'info>,
    pub dlmm_program: Program<'info, dlmm::program::LbClmm>,
}

macro_rules! cpi_accounts {
    ($t:ty) => {
        impl<'info> $t {
            fn bitmap_extension(&self) -> Option<AccountInfo<'info>> {
                self.bin_array_bitmap_extension.as_ref().map(|a| a.to_account_info())
            }
            fn cpi(&self) -> Cpi<'info> {
                Cpi {
                    lock: self.lock.to_account_info(),
                    seeds_lock: (self.lock.lb_pair, self.lock.dev, self.lock.id, self.lock.bump),
                    lb_pair: self.lb_pair.to_account_info(),
                    bitmap: self.bitmap_extension(),
                    vault_x: self.vault_x.to_account_info(),
                    vault_y: self.vault_y.to_account_info(),
                    reserve_x: self.reserve_x.to_account_info(),
                    reserve_y: self.reserve_y.to_account_info(),
                    mint_x: self.mint_x.to_account_info(),
                    mint_y: self.mint_y.to_account_info(),
                    token_x_program: self.token_x_program.to_account_info(),
                    token_y_program: self.token_y_program.to_account_info(),
                    event_authority: self.event_authority.to_account_info(),
                    dlmm_program: self.dlmm_program.to_account_info(),
                }
            }
        }
    };
}
cpi_accounts!(Liquidity<'info>);
cpi_accounts!(Reshape<'info>);

impl<'info> Reshape<'info> {
    fn vault_amounts(&mut self) -> Result<(u64, u64)> {
        self.vault_x.reload()?;
        self.vault_y.reload()?;
        Ok((self.vault_x.amount, self.vault_y.amount))
    }
}

#[derive(Accounts)]
pub struct ClaimFees<'info> {
    #[account(has_one = lb_pair, has_one = mint_x, has_one = mint_y)]
    pub lock: Account<'info, Lock>,
    /// CHECK: check_position
    #[account(mut)]
    pub position: UncheckedAccount<'info>,
    /// CHECK: equals lock.lb_pair (has_one)
    #[account(mut)]
    pub lb_pair: UncheckedAccount<'info>,
    /// CHECK: checked by DLMM
    #[account(mut)]
    pub reserve_x: UncheckedAccount<'info>,
    /// CHECK: checked by DLMM
    #[account(mut)]
    pub reserve_y: UncheckedAccount<'info>,
    /// fees only ever go to the dev
    #[account(mut, token::mint = mint_x, token::authority = lock.dev)]
    pub dev_x: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, token::mint = mint_y, token::authority = lock.dev)]
    pub dev_y: InterfaceAccount<'info, TokenAccount>,
    pub mint_x: InterfaceAccount<'info, Mint>,
    pub mint_y: InterfaceAccount<'info, Mint>,
    pub token_x_program: Interface<'info, TokenInterface>,
    pub token_y_program: Interface<'info, TokenInterface>,
    /// CHECK: SPL memo program
    #[account(address = MEMO_ID)]
    pub memo_program: UncheckedAccount<'info>,
    /// CHECK: DLMM event authority, checked by DLMM
    pub event_authority: UncheckedAccount<'info>,
    pub dlmm_program: Program<'info, dlmm::program::LbClmm>,
}

#[derive(Accounts)]
pub struct ClaimRewards<'info> {
    #[account(has_one = lb_pair)]
    pub lock: Account<'info, Lock>,
    /// CHECK: check_position
    #[account(mut)]
    pub position: UncheckedAccount<'info>,
    /// CHECK: equals lock.lb_pair (has_one)
    #[account(mut)]
    pub lb_pair: UncheckedAccount<'info>,
    /// CHECK: checked by DLMM against the pair's reward info
    #[account(mut)]
    pub reward_vault: UncheckedAccount<'info>,
    #[account(mint::token_program = token_program)]
    pub reward_mint: InterfaceAccount<'info, Mint>,
    /// rewards only ever go to the dev
    #[account(mut, token::mint = reward_mint, token::authority = lock.dev, token::token_program = token_program)]
    pub dev_reward: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
    /// CHECK: SPL memo program
    #[account(address = MEMO_ID)]
    pub memo_program: UncheckedAccount<'info>,
    /// CHECK: DLMM event authority, checked by DLMM
    pub event_authority: UncheckedAccount<'info>,
    pub dlmm_program: Program<'info, dlmm::program::LbClmm>,
}

#[derive(Accounts)]
pub struct ClosePosition<'info> {
    pub operator: Signer<'info>,
    #[account(has_one = dev)]
    pub lock: Account<'info, Lock>,
    /// CHECK: receives the rent; equals lock.dev (has_one)
    #[account(mut)]
    pub dev: UncheckedAccount<'info>,
    /// CHECK: check_position; DLMM checks it is empty
    #[account(mut)]
    pub position: UncheckedAccount<'info>,
    /// CHECK: DLMM event authority, checked by DLMM
    pub event_authority: UncheckedAccount<'info>,
    pub dlmm_program: Program<'info, dlmm::program::LbClmm>,
}

#[derive(Accounts)]
pub struct Withdraw<'info> {
    pub dev: Signer<'info>,
    #[account(has_one = dev, has_one = vault_x, has_one = vault_y, has_one = mint_x, has_one = mint_y)]
    pub lock: Account<'info, Lock>,
    pub mint_x: InterfaceAccount<'info, Mint>,
    pub mint_y: InterfaceAccount<'info, Mint>,
    #[account(mut)]
    pub vault_x: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub vault_y: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, token::mint = mint_x, token::authority = dev, token::token_program = token_x_program)]
    pub dev_x: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, token::mint = mint_y, token::authority = dev, token::token_program = token_y_program)]
    pub dev_y: InterfaceAccount<'info, TokenAccount>,
    pub token_x_program: Interface<'info, TokenInterface>,
    pub token_y_program: Interface<'info, TokenInterface>,
}

// ---------------------------------------------------------------- events & errors

#[event]
pub struct LockCreated {
    pub lock: Pubkey,
    pub dev: Pubkey,
    pub keeper: Pubkey,
    pub lb_pair: Pubkey,
    pub unlock_at: i64,
    pub amount_x: u64,
    pub amount_y: u64,
}

#[event]
pub struct LockExtended {
    pub lock: Pubkey,
    pub unlock_at: i64,
}

#[event]
pub struct LockSealed {
    pub lock: Pubkey,
}

#[event]
pub struct KeeperSet {
    pub lock: Pubkey,
    pub keeper: Pubkey,
}

#[event]
pub struct Reshaped {
    pub lock: Pubkey,
    pub active_id: i32,
    pub removed_x: u64,
    pub removed_y: u64,
    pub added_x: u64,
    pub added_y: u64,
}

#[event]
pub struct LockWithdrawn {
    pub lock: Pubkey,
    pub amount_x: u64,
    pub amount_y: u64,
}

#[error_code]
pub enum LockError {
    #[msg("Lock must be 1 to 3650 days, or 0 for permanent")]
    BadLockDays, // 6000
    #[msg("Still locked")]
    StillLocked, // 6001
    #[msg("The unlock time can only move later")]
    CannotShorten, // 6002
    #[msg("Placement is closed (sealed or the window has passed)")]
    Sealed, // 6003
    #[msg("Not a Meteora DLMM pair")]
    NotDlmmPair, // 6004
    #[msg("Mint does not match the pair")]
    WrongMint, // 6005
    #[msg("Not a plain DLMM position owned by this lock on this pair")]
    NotLockPosition, // 6006
    #[msg("One side per add: SOL strictly below the price, the coin strictly above it")]
    WrongSide, // 6007
    #[msg("The coin still has a mint authority")]
    LiveMintAuthority, // 6008
    #[msg("The coin still has a freeze authority")]
    LiveFreezeAuthority, // 6009
    #[msg("The coin uses a Token-2022 extension the lock doesn't allow")]
    RiskyMint, // 6010
    #[msg("Math overflow")]
    Math, // 6011
    #[msg("The price is too far from where the pool's current run of trades began")]
    PriceMoved, // 6012
    #[msg("This pool can be paused by its creator, isn't open to everyone yet, or resets its price reference too quickly")]
    PoolNotOpen, // 6013
    #[msg("Only the keeper or the dev can do this")]
    NotOperator, // 6014
    #[msg("Reshaping starts after placement is sealed")]
    NotSealed, // 6015
    #[msg("The lock has ended; remove and withdraw instead")]
    Unlocked, // 6016
    #[msg("Bad reshape op (position index, bin array slice or range)")]
    BadOp, // 6017
    #[msg("Reshape would move SOL to a higher price")]
    SolUp, // 6018
    #[msg("Reshape would move the coin to a lower price")]
    CoinDown, // 6019
    #[msg("Reshape would leave removed tokens idle in the vault")]
    LeftIdle, // 6020
    #[msg("Reshaped liquidity must stay within the depth band around the price")]
    TooFar, // 6021
}
