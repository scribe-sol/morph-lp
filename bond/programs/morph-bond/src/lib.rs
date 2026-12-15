//! Morph Liquidity Bond
//!
//! A dev locks liquidity for any whole number of days from 1 to 3,650. The tokens and the Meteora DLMM
//! positions are owned by the bond account (a program address), so nobody holds
//! a key that can move them. Until the unlock time:
//!
//! * the keeper (or the dev) can reshape: open positions, add liquidity from the
//!   vault, remove liquidity back into the vault, close empty positions;
//! * swap fees can be claimed, and they go to the dev;
//! * nothing else can leave the vault. `withdraw` fails before `unlock_at`.
//!
//! Every position the bond touches must be a DLMM position owned by the bond,
//! on the bond's own pair (`check_position`). A position someone else owns can
//! never receive vault tokens, even if it names the bond as its operator.
//!
//! Adding liquidity is fenced by a slow-moving price reference, so a keeper
//! cannot push the price, park the vault's liquidity at the pushed price and
//! trade against it:
//! * the anchor follows the active bin by at most `ANCHOR_SPEED_BPS_PER_HOUR`,
//!   with no more than one hour of unused speed banked, and moves at most once
//!   every `ANCHOR_MIN_AGE` seconds;
//! * adds are checked against the reference: the anchor as it stood at least
//!   `ANCHOR_MIN_AGE` seconds ago. A same-block pump can't move it;
//! * the active bin must be within `ANCHOR_BAND_BPS` of the reference;
//! * SOL-side (Y) liquidity may only be added at or below the reference price,
//!   coin-side (X) only at or above it. A keeper can't buy high or sell low
//!   with the vault.
//!
//! Coins with a live mint or freeze authority, a permanent delegate or any
//! transfer hook are refused (well-known stablecoins excepted).
//!
//! AI-reviewed, fixes applied. Not on mainnet until an outside audit passes.

use anchor_lang::prelude::*;
use anchor_spl::token_interface::{
    transfer_checked, Mint, TokenAccount, TokenInterface, TransferChecked,
};

declare_id!("Bond111111111111111111111111111111111111111");

declare_program!(dlmm);

pub const BOND_SEED: &[u8] = b"bond";
pub const VAULT_SEED: &[u8] = b"vault";
/// How far the active bin may sit from the anchor when liquidity is added.
pub const ANCHOR_BAND_BPS: u64 = 1_500; // 15%
/// How fast the anchor may follow the price.
pub const ANCHOR_SPEED_BPS_PER_HOUR: u64 = 2_000; // 20% per hour
/// At most this much unused anchor speed can build up while nothing happens.
pub const ANCHOR_MAX_BANK_SECS: i64 = 3_600;
/// The anchor moves at most once per this many seconds, and adds are checked
/// against an anchor at least this old.
pub const ANCHOR_MIN_AGE: i64 = 300;
/// Stablecoins whose issuers keep mint/freeze authorities; allowed as the quote side.
pub const STABLE_MINTS: [Pubkey; 2] = [
    pubkey!("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"), // USDC
    pubkey!("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"), // USDT
];
pub const DAY: i64 = 86_400;
/// The dev picks the lock length: any whole number of days in this range.
pub const MIN_LOCK_DAYS: u16 = 1;
pub const MAX_LOCK_DAYS: u16 = 3_650; // 10 years
pub const MEMO_ID: Pubkey = pubkey!("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

#[program]
pub mod morph_bond {
    use super::*;

    /// Lock `amount_x` + `amount_y` for `lock_days` (1 to MAX_LOCK_DAYS).
    pub fn create_bond(
        ctx: Context<CreateBond>,
        id: u64,
        lock_days: u16,
        keeper: Pubkey,
        amount_x: u64,
        amount_y: u64,
    ) -> Result<()> {
        require!(
            (MIN_LOCK_DAYS..=MAX_LOCK_DAYS).contains(&lock_days),
            BondError::BadLockDays
        );
        let pair = read_pair(&ctx.accounts.lb_pair)?;
        refuse_risky_mint(&ctx.accounts.mint_x)?;
        refuse_risky_mint(&ctx.accounts.mint_y)?;
        require_keys_eq!(pair.token_x_mint, ctx.accounts.mint_x.key(), BondError::WrongMint);
        require_keys_eq!(pair.token_y_mint, ctx.accounts.mint_y.key(), BondError::WrongMint);

        let now = Clock::get()?.unix_timestamp;
        let bond = &mut ctx.accounts.bond;
        bond.dev = ctx.accounts.dev.key();
        bond.keeper = keeper;
        bond.lb_pair = ctx.accounts.lb_pair.key();
        bond.mint_x = ctx.accounts.mint_x.key();
        bond.mint_y = ctx.accounts.mint_y.key();
        bond.vault_x = ctx.accounts.vault_x.key();
        bond.vault_y = ctx.accounts.vault_y.key();
        bond.id = id;
        bond.lock_days = lock_days;
        bond.created_at = now;
        bond.unlock_at = now
            .checked_add(DAY * lock_days as i64)
            .ok_or(BondError::Math)?;
        bond.anchor_bin = pair.active_id;
        bond.anchor_at = now;
        bond.ref_bin = pair.active_id;
        bond.moved_at = now;
        bond.bump = ctx.bumps.bond;

        deposit(
            &ctx.accounts.dev,
            &ctx.accounts.dev_x,
            &ctx.accounts.vault_x,
            &ctx.accounts.mint_x,
            &ctx.accounts.token_x_program,
            amount_x,
        )?;
        deposit(
            &ctx.accounts.dev,
            &ctx.accounts.dev_y,
            &ctx.accounts.vault_y,
            &ctx.accounts.mint_y,
            &ctx.accounts.token_y_program,
            amount_y,
        )?;
        let bond = &mut ctx.accounts.bond;
        bond.deposited_x = amount_x;
        bond.deposited_y = amount_y;

        emit!(BondCreated {
            bond: bond.key(),
            dev: bond.dev,
            lb_pair: bond.lb_pair,
            lock_days,
            unlock_at: bond.unlock_at,
            amount_x,
            amount_y,
        });
        Ok(())
    }

    /// Add more tokens to an existing bond (same unlock time).
    pub fn top_up(ctx: Context<TopUp>, amount_x: u64, amount_y: u64) -> Result<()> {
        deposit(
            &ctx.accounts.dev,
            &ctx.accounts.dev_x,
            &ctx.accounts.vault_x,
            &ctx.accounts.mint_x,
            &ctx.accounts.token_x_program,
            amount_x,
        )?;
        deposit(
            &ctx.accounts.dev,
            &ctx.accounts.dev_y,
            &ctx.accounts.vault_y,
            &ctx.accounts.mint_y,
            &ctx.accounts.token_y_program,
            amount_y,
        )?;
        let bond = &mut ctx.accounts.bond;
        bond.deposited_x = bond.deposited_x.saturating_add(amount_x);
        bond.deposited_y = bond.deposited_y.saturating_add(amount_y);
        Ok(())
    }

    /// Set the unlock to `lock_days` from now. It can only move later, never earlier.
    pub fn extend_lock(ctx: Context<DevOnly>, lock_days: u16) -> Result<()> {
        require!(
            (MIN_LOCK_DAYS..=MAX_LOCK_DAYS).contains(&lock_days),
            BondError::BadLockDays
        );
        let now = Clock::get()?.unix_timestamp;
        let bond = &mut ctx.accounts.bond;
        let new_unlock = now
            .checked_add(DAY * lock_days as i64)
            .ok_or(BondError::Math)?;
        require!(new_unlock > bond.unlock_at, BondError::CannotShorten);
        bond.unlock_at = new_unlock;
        // lock_days always reads as the full span, creation to unlock
        bond.lock_days = ((new_unlock - bond.created_at + DAY - 1) / DAY).min(u16::MAX as i64) as u16;
        emit!(BondExtended { bond: bond.key(), unlock_at: new_unlock });
        Ok(())
    }

    /// Hand the reshaping role to another keeper. The keeper can never withdraw.
    pub fn set_keeper(ctx: Context<DevOnly>, keeper: Pubkey) -> Result<()> {
        ctx.accounts.bond.keeper = keeper;
        Ok(())
    }

    /// Let the anchor follow the price without adding liquidity (same speed
    /// limits as an add). Keeper or dev only.
    pub fn poke_anchor(ctx: Context<Poke>) -> Result<()> {
        let pair = read_pair(&ctx.accounts.lb_pair)?;
        let now = Clock::get()?.unix_timestamp;
        ctx.accounts.bond.follow(pair.active_id, pair.bin_step, now);
        Ok(())
    }

    /// Open a DLMM position owned by the bond. The caller pays the rent.
    pub fn open_position(ctx: Context<OpenPosition>, lower_bin_id: i32, width: i32) -> Result<()> {
        let bond = &ctx.accounts.bond;
        let seeds = bond_seeds!(bond);
        dlmm::cpi::initialize_position(
            CpiContext::new_with_signer(
                ctx.accounts.dlmm_program.to_account_info(),
                dlmm::cpi::accounts::InitializePosition {
                    payer: ctx.accounts.operator.to_account_info(),
                    position: ctx.accounts.position.to_account_info(),
                    lb_pair: ctx.accounts.lb_pair.to_account_info(),
                    owner: ctx.accounts.bond.to_account_info(),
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

    /// Move vault tokens into a bond-owned position.
    /// Bin arrays covering the position go in `remaining_accounts`.
    pub fn add_liquidity<'info>(
        ctx: Context<'_, '_, 'info, 'info, Liquidity<'info>>,
        params: dlmm::types::LiquidityParameterByStrategy,
    ) -> Result<()> {
        let pair = read_pair(&ctx.accounts.lb_pair)?;
        let now = Clock::get()?.unix_timestamp;
        check_position(&ctx.accounts.position, &ctx.accounts.bond.key(), &ctx.accounts.lb_pair.key())?;
        {
            let bond = &mut ctx.accounts.bond;
            bond.follow(pair.active_id, pair.bin_step, now);
            let reference = bond.reference(now);
            require!(
                within_band(reference, pair.active_id, pair.bin_step),
                BondError::PriceMovedTooFast
            );
            // SOL buys coin only at or below the reference; coin sells only at or above it
            require!(
                params.amount_y == 0 || pair.active_id <= reference,
                BondError::WrongSide
            );
            require!(
                params.amount_x == 0 || pair.active_id >= reference,
                BondError::WrongSide
            );
        }
        let a = &ctx.accounts;
        let seeds = bond_seeds!(a.bond);
        dlmm::cpi::add_liquidity_by_strategy2(
            CpiContext::new_with_signer(
                a.dlmm_program.to_account_info(),
                dlmm::cpi::accounts::AddLiquidityByStrategy2 {
                    position: a.position.to_account_info(),
                    lb_pair: a.lb_pair.to_account_info(),
                    bin_array_bitmap_extension: a.bitmap_extension_or_program(),
                    user_token_x: a.vault_x.to_account_info(),
                    user_token_y: a.vault_y.to_account_info(),
                    reserve_x: a.reserve_x.to_account_info(),
                    reserve_y: a.reserve_y.to_account_info(),
                    token_x_mint: a.mint_x.to_account_info(),
                    token_y_mint: a.mint_y.to_account_info(),
                    sender: a.bond.to_account_info(),
                    token_x_program: a.token_x_program.to_account_info(),
                    token_y_program: a.token_y_program.to_account_info(),
                    event_authority: a.event_authority.to_account_info(),
                    program: a.dlmm_program.to_account_info(),
                },
                &[&seeds[..]],
            )
            .with_remaining_accounts(ctx.remaining_accounts.to_vec()),
            params,
            no_hooks(),
        )
    }

    /// Pull liquidity from a bond-owned position back into the vault.
    /// Bin arrays covering the range go in `remaining_accounts`.
    pub fn remove_liquidity<'info>(
        ctx: Context<'_, '_, 'info, 'info, Liquidity<'info>>,
        from_bin_id: i32,
        to_bin_id: i32,
        bps_to_remove: u16,
    ) -> Result<()> {
        let a = &ctx.accounts;
        check_position(&a.position, &a.bond.key(), &a.lb_pair.key())?;
        let seeds = bond_seeds!(a.bond);
        dlmm::cpi::remove_liquidity_by_range2(
            CpiContext::new_with_signer(
                a.dlmm_program.to_account_info(),
                dlmm::cpi::accounts::RemoveLiquidityByRange2 {
                    position: a.position.to_account_info(),
                    lb_pair: a.lb_pair.to_account_info(),
                    bin_array_bitmap_extension: a.bitmap_extension_or_program(),
                    user_token_x: a.vault_x.to_account_info(),
                    user_token_y: a.vault_y.to_account_info(),
                    reserve_x: a.reserve_x.to_account_info(),
                    reserve_y: a.reserve_y.to_account_info(),
                    token_x_mint: a.mint_x.to_account_info(),
                    token_y_mint: a.mint_y.to_account_info(),
                    sender: a.bond.to_account_info(),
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

    /// Claim swap fees from a bond-owned position. Fees go to the dev's own
    /// token accounts; the locked liquidity stays where it is.
    /// Bin arrays covering the range go in `remaining_accounts`.
    pub fn claim_fees<'info>(
        ctx: Context<'_, '_, 'info, 'info, ClaimFees<'info>>,
        min_bin_id: i32,
        max_bin_id: i32,
    ) -> Result<()> {
        let a = &ctx.accounts;
        check_position(&a.position, &a.bond.key(), &a.lb_pair.key())?;
        let seeds = bond_seeds!(a.bond);
        dlmm::cpi::claim_fee2(
            CpiContext::new_with_signer(
                a.dlmm_program.to_account_info(),
                dlmm::cpi::accounts::ClaimFee2 {
                    lb_pair: a.lb_pair.to_account_info(),
                    position: a.position.to_account_info(),
                    sender: a.bond.to_account_info(),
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

    /// Close an empty bond-owned position. Rent goes back to the caller.
    pub fn close_position(ctx: Context<ClosePosition>) -> Result<()> {
        let a = &ctx.accounts;
        check_position(&a.position, &a.bond.key(), &a.bond.lb_pair)?;
        let seeds = bond_seeds!(a.bond);
        dlmm::cpi::close_position2(CpiContext::new_with_signer(
            a.dlmm_program.to_account_info(),
            dlmm::cpi::accounts::ClosePosition2 {
                position: a.position.to_account_info(),
                sender: a.bond.to_account_info(),
                rent_receiver: a.operator.to_account_info(),
                event_authority: a.event_authority.to_account_info(),
                program: a.dlmm_program.to_account_info(),
            },
            &[&seeds[..]],
        ))
    }

    /// After unlock, the dev takes the vault tokens back.
    pub fn withdraw(ctx: Context<Withdraw>, amount_x: u64, amount_y: u64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(now >= ctx.accounts.bond.unlock_at, BondError::StillLocked);
        let a = &ctx.accounts;
        let seeds = bond_seeds!(a.bond);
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
                        authority: a.bond.to_account_info(),
                    },
                    &[&seeds[..]],
                ),
                amount,
                mint.decimals,
            )?;
        }
        emit!(BondWithdrawn { bond: a.bond.key(), amount_x, amount_y });
        Ok(())
    }
}

// ---------------------------------------------------------------- helpers

#[macro_export]
macro_rules! bond_seeds {
    ($bond:expr) => {
        [
            BOND_SEED,
            $bond.lb_pair.as_ref(),
            $bond.dev.as_ref(),
            &$bond.id.to_le_bytes(),
            &[$bond.bump],
        ]
    };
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

/// Read the parts of a DLMM pair the bond needs, after checking it really is one.
pub fn read_pair(info: &AccountInfo) -> Result<dlmm::accounts::LbPair> {
    require_keys_eq!(*info.owner, dlmm::ID, BondError::NotDlmmPair);
    let data = info.try_borrow_data()?;
    let size = std::mem::size_of::<dlmm::accounts::LbPair>();
    require!(data.len() >= 8 + size, BondError::NotDlmmPair);
    require!(
        data[..8] == *dlmm::accounts::LbPair::DISCRIMINATOR,
        BondError::NotDlmmPair
    );
    Ok(bytemuck::pod_read_unaligned(&data[8..8 + size]))
}

/// The position must be a DLMM PositionV2 owned by this bond, on this bond's pair.
/// Without this, anyone could name the bond as the DLMM operator of their own
/// position and have the bond deposit the vault into it.
pub fn check_position(info: &AccountInfo, bond: &Pubkey, lb_pair: &Pubkey) -> Result<()> {
    require_keys_eq!(*info.owner, dlmm::ID, BondError::NotBondPosition);
    let data = info.try_borrow_data()?;
    require!(data.len() >= 72, BondError::NotBondPosition);
    require!(
        data[..8] == *dlmm::accounts::PositionV2::DISCRIMINATOR,
        BondError::NotBondPosition
    );
    require!(data[8..40] == lb_pair.to_bytes(), BondError::NotBondPosition);
    require!(data[40..72] == bond.to_bytes(), BondError::NotBondPosition);
    Ok(())
}

/// Refuse coins that someone could still mint, freeze, pull from the vault, or
/// run outside code on: a live mint or freeze authority (stablecoins excepted),
/// a Token-2022 permanent delegate, or any transfer hook (even one switched off,
/// because its authority could switch it back on).
fn refuse_risky_mint(mint: &InterfaceAccount<Mint>) -> Result<()> {
    if !STABLE_MINTS.contains(&mint.key()) {
        require!(mint.mint_authority.is_none(), BondError::LiveMintAuthority);
        require!(mint.freeze_authority.is_none(), BondError::LiveFreezeAuthority);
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
    let state = StateWithExtensions::<MintState>::unpack(&data)?;
    let kinds = state.get_extension_types()?;
    require!(!kinds.contains(&ExtensionType::TransferHook), BondError::TransferHook);
    require!(
        !kinds.contains(&ExtensionType::PermanentDelegate),
        BondError::PermanentDelegate
    );
    Ok(())
}

/// No transfer-hook accounts: hooked tokens are refused when the bond is made.
fn no_hooks() -> dlmm::types::RemainingAccountsInfo {
    dlmm::types::RemainingAccountsInfo { slices: vec![] }
}

fn bps_to_bins(bps: u64, bin_step: u16) -> i64 {
    // a bin is `bin_step` bps wide (compounding, so this slightly over-counts:
    // the band is a bit tighter than the bps figure, never looser)
    (bps / (bin_step.max(1) as u64)) as i64
}

/// The anchor follows the active bin, no faster than ANCHOR_SPEED_BPS_PER_HOUR,
/// with at most ANCHOR_MAX_BANK_SECS of unused speed. Returns the new anchor and
/// the new speed clock: when the anchor falls short of the price, the clock only
/// advances by the time actually spent, so rounding never freezes it.
pub fn next_anchor(anchor: i32, anchor_at: i64, active: i32, bin_step: u16, now: i64) -> (i32, i64) {
    let start = anchor_at.max(now - ANCHOR_MAX_BANK_SECS);
    let elapsed = (now - start).max(0) as u64;
    let step_bins = bps_to_bins(
        ANCHOR_SPEED_BPS_PER_HOUR.saturating_mul(elapsed) / 3_600,
        bin_step,
    );
    let gap = active as i64 - anchor as i64;
    if gap.abs() <= step_bins {
        return (active, now);
    }
    let moved = gap.clamp(-step_bins, step_bins);
    // seconds that `moved` bins cost, rounded up
    let per_hour = ANCHOR_SPEED_BPS_PER_HOUR;
    let cost = (moved.unsigned_abs() * bin_step.max(1) as u64 * 3_600 + per_hour - 1) / per_hour;
    ((anchor as i64 + moved) as i32, (start + cost as i64).min(now))
}

pub fn within_band(anchor: i32, active: i32, bin_step: u16) -> bool {
    let band = bps_to_bins(ANCHOR_BAND_BPS, bin_step).max(1);
    (active as i64 - anchor as i64).abs() <= band
}

// ---------------------------------------------------------------- state

#[account]
#[derive(InitSpace)]
pub struct Bond {
    pub dev: Pubkey,
    pub keeper: Pubkey,
    pub lb_pair: Pubkey,
    pub mint_x: Pubkey,
    pub mint_y: Pubkey,
    pub vault_x: Pubkey,
    pub vault_y: Pubkey,
    pub id: u64,
    pub lock_days: u16,
    pub created_at: i64,
    pub unlock_at: i64,
    pub anchor_bin: i32,
    pub anchor_at: i64,
    pub deposited_x: u64,
    pub deposited_y: u64,
    pub bump: u8,
    /// The anchor before its last move (what adds are checked against for
    /// ANCHOR_MIN_AGE seconds after a move).
    pub ref_bin: i32,
    /// When the anchor last moved.
    pub moved_at: i64,
    pub _reserved: [u8; 52],
}

impl Bond {
    /// Move the anchor toward the active bin, if it hasn't moved in the last
    /// ANCHOR_MIN_AGE seconds.
    pub fn follow(&mut self, active: i32, bin_step: u16, now: i64) {
        if now - self.moved_at < ANCHOR_MIN_AGE {
            return;
        }
        let (anchor, at) = next_anchor(self.anchor_bin, self.anchor_at, active, bin_step, now);
        if anchor != self.anchor_bin {
            self.ref_bin = self.anchor_bin;
            self.anchor_bin = anchor;
            self.moved_at = now;
        }
        self.anchor_at = at;
    }

    /// The anchor as it stood at least ANCHOR_MIN_AGE seconds ago.
    pub fn reference(&self, now: i64) -> i32 {
        if now - self.moved_at >= ANCHOR_MIN_AGE {
            self.anchor_bin
        } else {
            self.ref_bin
        }
    }
}

// ---------------------------------------------------------------- accounts

#[derive(Accounts)]
#[instruction(id: u64)]
pub struct CreateBond<'info> {
    #[account(mut)]
    pub dev: Signer<'info>,
    /// CHECK: verified in read_pair (owner = DLMM, discriminator = LbPair)
    pub lb_pair: UncheckedAccount<'info>,
    #[account(
        init,
        payer = dev,
        space = 8 + Bond::INIT_SPACE,
        seeds = [BOND_SEED, lb_pair.key().as_ref(), dev.key().as_ref(), &id.to_le_bytes()],
        bump
    )]
    pub bond: Account<'info, Bond>,
    #[account(mint::token_program = token_x_program)]
    pub mint_x: InterfaceAccount<'info, Mint>,
    #[account(mint::token_program = token_y_program)]
    pub mint_y: InterfaceAccount<'info, Mint>,
    #[account(
        init,
        payer = dev,
        seeds = [VAULT_SEED, bond.key().as_ref(), mint_x.key().as_ref()],
        bump,
        token::mint = mint_x,
        token::authority = bond,
        token::token_program = token_x_program
    )]
    pub vault_x: InterfaceAccount<'info, TokenAccount>,
    #[account(
        init,
        payer = dev,
        seeds = [VAULT_SEED, bond.key().as_ref(), mint_y.key().as_ref()],
        bump,
        token::mint = mint_y,
        token::authority = bond,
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
pub struct TopUp<'info> {
    pub dev: Signer<'info>,
    #[account(mut, has_one = dev, has_one = vault_x, has_one = vault_y, has_one = mint_x, has_one = mint_y)]
    pub bond: Account<'info, Bond>,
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

#[derive(Accounts)]
pub struct DevOnly<'info> {
    pub dev: Signer<'info>,
    #[account(mut, has_one = dev)]
    pub bond: Account<'info, Bond>,
}

fn is_operator(bond: &Bond, who: &Pubkey) -> bool {
    *who == bond.keeper || *who == bond.dev
}

#[derive(Accounts)]
pub struct Poke<'info> {
    #[account(constraint = is_operator(&bond, &operator.key()) @ BondError::NotOperator)]
    pub operator: Signer<'info>,
    #[account(mut, has_one = lb_pair)]
    pub bond: Account<'info, Bond>,
    /// CHECK: equals bond.lb_pair (has_one); read by read_pair
    pub lb_pair: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct OpenPosition<'info> {
    #[account(mut, constraint = is_operator(&bond, &operator.key()) @ BondError::NotOperator)]
    pub operator: Signer<'info>,
    #[account(has_one = lb_pair)]
    pub bond: Account<'info, Bond>,
    /// CHECK: new position account, created by DLMM
    #[account(mut)]
    pub position: Signer<'info>,
    /// CHECK: equals bond.lb_pair (has_one); DLMM checks the rest
    pub lb_pair: UncheckedAccount<'info>,
    pub dlmm_program: Program<'info, dlmm::program::LbClmm>,
    /// CHECK: DLMM event authority, checked by DLMM
    pub event_authority: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct Liquidity<'info> {
    #[account(constraint = is_operator(&bond, &operator.key()) @ BondError::NotOperator)]
    pub operator: Signer<'info>,
    #[account(
        mut,
        has_one = lb_pair,
        has_one = vault_x,
        has_one = vault_y,
        has_one = mint_x,
        has_one = mint_y
    )]
    pub bond: Account<'info, Bond>,
    /// CHECK: check_position (DLMM PositionV2, owner = bond, pair = bond.lb_pair)
    #[account(mut)]
    pub position: UncheckedAccount<'info>,
    /// CHECK: equals bond.lb_pair (has_one)
    #[account(mut)]
    pub lb_pair: UncheckedAccount<'info>,
    /// CHECK: optional DLMM bitmap extension; pass the DLMM program id for none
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

impl<'info> Liquidity<'info> {
    /// The extension if the pair has one; anchor encodes `None` as the DLMM
    /// program id, read-only, which is how DLMM expects "no extension".
    fn bitmap_extension_or_program(&self) -> Option<AccountInfo<'info>> {
        self.bin_array_bitmap_extension
            .as_ref()
            .map(|a| a.to_account_info())
    }
}

#[derive(Accounts)]
pub struct ClaimFees<'info> {
    #[account(constraint = is_operator(&bond, &operator.key()) @ BondError::NotOperator)]
    pub operator: Signer<'info>,
    #[account(has_one = lb_pair, has_one = mint_x, has_one = mint_y)]
    pub bond: Account<'info, Bond>,
    /// CHECK: check_position (DLMM PositionV2, owner = bond, pair = bond.lb_pair)
    #[account(mut)]
    pub position: UncheckedAccount<'info>,
    /// CHECK: equals bond.lb_pair (has_one)
    #[account(mut)]
    pub lb_pair: UncheckedAccount<'info>,
    /// CHECK: checked by DLMM
    #[account(mut)]
    pub reserve_x: UncheckedAccount<'info>,
    /// CHECK: checked by DLMM
    #[account(mut)]
    pub reserve_y: UncheckedAccount<'info>,
    /// fees only ever go to the dev
    #[account(mut, token::mint = mint_x, token::authority = bond.dev)]
    pub dev_x: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, token::mint = mint_y, token::authority = bond.dev)]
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
pub struct ClosePosition<'info> {
    #[account(mut, constraint = is_operator(&bond, &operator.key()) @ BondError::NotOperator)]
    pub operator: Signer<'info>,
    pub bond: Account<'info, Bond>,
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
    pub bond: Account<'info, Bond>,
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
pub struct BondCreated {
    pub bond: Pubkey,
    pub dev: Pubkey,
    pub lb_pair: Pubkey,
    pub lock_days: u16,
    pub unlock_at: i64,
    pub amount_x: u64,
    pub amount_y: u64,
}

#[event]
pub struct BondExtended {
    pub bond: Pubkey,
    pub unlock_at: i64,
}

#[event]
pub struct BondWithdrawn {
    pub bond: Pubkey,
    pub amount_x: u64,
    pub amount_y: u64,
}

#[error_code]
pub enum BondError {
    #[msg("Lock must be 1 to 3650 days")]
    BadLockDays,
    #[msg("Still locked")]
    StillLocked,
    #[msg("The unlock time can only move later")]
    CannotShorten,
    #[msg("Only the keeper or the dev can reshape")]
    NotOperator,
    #[msg("Not a Meteora DLMM pair")]
    NotDlmmPair,
    #[msg("Mint does not match the pair")]
    WrongMint,
    #[msg("Price moved too fast since the last reshape; wait and try again")]
    PriceMovedTooFast,
    #[msg("Coins with a transfer hook can't be bonded")]
    TransferHook,
    #[msg("Math overflow")]
    Math,
    #[msg("Not a DLMM position owned by this bond on this pair")]
    NotBondPosition,
    #[msg("SOL can only be added at or below the reference price, the coin only at or above it")]
    WrongSide,
    #[msg("The coin still has a mint authority")]
    LiveMintAuthority,
    #[msg("The coin still has a freeze authority")]
    LiveFreezeAuthority,
    #[msg("Coins with a permanent delegate can't be bonded")]
    PermanentDelegate,
}
