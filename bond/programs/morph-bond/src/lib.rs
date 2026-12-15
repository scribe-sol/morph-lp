//! Morph Liquidity Bond (simple lock)
//!
//! A dev locks liquidity in a Meteora DLMM pool for any whole number of days
//! from 1 to 3,650. The tokens and the DLMM positions are owned by the bond
//! account (a program address), so nobody holds a key that can move them.
//!
//! Life of a bond:
//! 1. `create_bond`: the dev moves coin and SOL into the bond's vault.
//! 2. `open_position` / `add_liquidity`: the dev places the vault into
//!    bond-owned positions. SOL only in bins strictly below the price, the coin
//!    only strictly above it, so no add ever touches the active bin.
//!    This is only possible for PLACE_WINDOW_SECS after creation, and each add
//!    must happen while the pool's price is within PRICE_BAND_BPS of the price
//!    Meteora recorded when the current run of swaps began (`index_reference`),
//!    so a pump in the same transaction or block can't be used to place the
//!    vault's SOL high and sell into it. Only pools that are enabled, open to
//!    everyone, can't be paused by their creator, and need at least
//!    MIN_FILTER_PERIOD quiet seconds to move that reference can be bonded.
//! 3. `seal`: after this nothing can be opened or added. The shape is fixed.
//!    The placement window closing has the same effect.
//! 4. Until `unlock_at`: liquidity can't be removed and nothing leaves the
//!    vault. `claim_fees` sends swap fees to the dev, and only to the dev.
//! 5. After `unlock_at`: the dev removes liquidity into the vault, closes the
//!    positions and withdraws.
//!
//! There is no keeper and no reshaping. Every instruction except
//! `claim_fees` is signed by the dev, and the only ones that move tokens out of
//! the pool or the vault fail before `unlock_at`.
//!
//! Coins whose mint or freeze authority is still live, or that use any
//! Token-2022 extension outside a short allow-list (metadata, groups, mint-close),
//! are refused. On the quote side only, USDC and USDT are allowed even though
//! their issuers keep a freeze authority.
//!
//! AI-reviewed. Not reviewed by a human audit firm.

use anchor_lang::prelude::*;
use anchor_spl::token_interface::{
    transfer_checked, Mint, TokenAccount, TokenInterface, TransferChecked,
};

declare_id!("Bond111111111111111111111111111111111111111");

declare_program!(dlmm);

pub const BOND_SEED: &[u8] = b"bond";
pub const VAULT_SEED: &[u8] = b"vault";
pub const DAY: i64 = 86_400;
/// The dev picks the lock length: any whole number of days in this range.
pub const MIN_LOCK_DAYS: u16 = 1;
pub const MAX_LOCK_DAYS: u16 = 3_650; // 10 years
/// How long after creation the dev may place the vault into the pool.
pub const PLACE_WINDOW_SECS: i64 = 3_600;
/// How far the price may sit from where the current run of swaps began when liquidity is added.
pub const PRICE_BAND_BPS: u64 = 300;
/// The pool must reset its price reference only after at least this many quiet seconds.
pub const MIN_FILTER_PERIOD: u16 = 60;
pub const MEMO_ID: Pubkey = pubkey!("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
/// Quote-side stablecoins whose issuers keep mint/freeze authorities.
pub const STABLE_MINTS: [Pubkey; 2] = [
    pubkey!("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"), // USDC
    pubkey!("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"), // USDT
];

#[program]
pub mod morph_bond {
    use super::*;

    /// Lock `amount_x` + `amount_y` for `lock_days` (1 to MAX_LOCK_DAYS).
    pub fn create_bond(
        ctx: Context<CreateBond>,
        id: u64,
        lock_days: u16,
        amount_x: u64,
        amount_y: u64,
    ) -> Result<()> {
        require!(
            (MIN_LOCK_DAYS..=MAX_LOCK_DAYS).contains(&lock_days),
            BondError::BadLockDays
        );
        let pair = read_pair(&ctx.accounts.lb_pair)?;
        check_pool(&pair)?;
        refuse_risky_mint(&ctx.accounts.mint_x, false)?;
        refuse_risky_mint(&ctx.accounts.mint_y, true)?;
        require_keys_eq!(pair.token_x_mint, ctx.accounts.mint_x.key(), BondError::WrongMint);
        require_keys_eq!(pair.token_y_mint, ctx.accounts.mint_y.key(), BondError::WrongMint);

        let now = Clock::get()?.unix_timestamp;
        let bond = &mut ctx.accounts.bond;
        bond.dev = ctx.accounts.dev.key();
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
        bond.sealed = false;
        bond.deposited_x = amount_x;
        bond.deposited_y = amount_y;
        bond.bump = ctx.bumps.bond;

        let a = &ctx.accounts;
        deposit(&a.dev, &a.dev_x, &a.vault_x, &a.mint_x, &a.token_x_program, amount_x)?;
        deposit(&a.dev, &a.dev_y, &a.vault_y, &a.mint_y, &a.token_y_program, amount_y)?;

        emit!(BondCreated {
            bond: a.bond.key(),
            dev: a.bond.dev,
            lb_pair: a.bond.lb_pair,
            lock_days,
            unlock_at: a.bond.unlock_at,
            amount_x,
            amount_y,
        });
        Ok(())
    }

    /// Set the unlock to `lock_days` from now. It can only move later.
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

    /// Fix the shape: no more positions, no more adds.
    pub fn seal(ctx: Context<DevOnly>) -> Result<()> {
        let bond = &mut ctx.accounts.bond;
        require!(!bond.sealed, BondError::Sealed);
        bond.sealed = true;
        emit!(BondSealed { bond: bond.key() });
        Ok(())
    }

    /// Open a DLMM position owned by the bond, in the bond's pool. Dev only,
    /// before sealing. The dev pays the rent.
    pub fn open_position(ctx: Context<OpenPosition>, lower_bin_id: i32, width: i32) -> Result<()> {
        placing(&ctx.accounts.bond)?;
        let bond = &ctx.accounts.bond;
        let seeds = bond_seeds!(bond);
        dlmm::cpi::initialize_position(
            CpiContext::new_with_signer(
                ctx.accounts.dlmm_program.to_account_info(),
                dlmm::cpi::accounts::InitializePosition {
                    payer: ctx.accounts.dev.to_account_info(),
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

    /// Move vault tokens into a bond-owned position. Dev only, before sealing.
    /// One side per add: SOL (Y) only in bins strictly below the active bin,
    /// the coin (X) only strictly above it, so no add pays or earns DLMM's
    /// composition fee. Bin arrays covering the range go in `remaining_accounts`.
    pub fn add_liquidity<'info>(
        ctx: Context<'_, '_, 'info, 'info, Liquidity<'info>>,
        params: dlmm::types::LiquidityParameterByStrategy,
    ) -> Result<()> {
        placing(&ctx.accounts.bond)?;
        let pair = read_pair(&ctx.accounts.lb_pair)?;
        check_position(&ctx.accounts.position, &ctx.accounts.bond.key(), &ctx.accounts.lb_pair.key())?;
        check_pool(&pair)?;
        check_price(pair.active_id, pair.v_parameters.index_reference, pair.bin_step)?;
        check_side(&params, pair.active_id)?;
        let a = &ctx.accounts;
        let seeds = bond_seeds!(a.bond);
        dlmm::cpi::add_liquidity_by_strategy2(
            CpiContext::new_with_signer(
                a.dlmm_program.to_account_info(),
                dlmm::cpi::accounts::AddLiquidityByStrategy2 {
                    position: a.position.to_account_info(),
                    lb_pair: a.lb_pair.to_account_info(),
                    bin_array_bitmap_extension: a.bitmap_extension(),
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

    /// After unlock: pull liquidity from a bond-owned position back into the vault.
    pub fn remove_liquidity<'info>(
        ctx: Context<'_, '_, 'info, 'info, Liquidity<'info>>,
        from_bin_id: i32,
        to_bin_id: i32,
        bps_to_remove: u16,
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(now >= ctx.accounts.bond.unlock_at, BondError::StillLocked);
        let a = &ctx.accounts;
        check_position(&a.position, &a.bond.key(), &a.lb_pair.key())?;
        let seeds = bond_seeds!(a.bond);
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

    /// Claim swap fees from a bond-owned position. Anyone may call it; the fees
    /// only ever go to the dev's own token accounts. The liquidity stays put.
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

    /// Close an empty bond-owned position; its rent goes to the dev. Before
    /// unlock this only works on a position that never held liquidity.
    pub fn close_position(ctx: Context<ClosePosition>) -> Result<()> {
        let a = &ctx.accounts;
        check_position(&a.position, &a.bond.key(), &a.bond.lb_pair)?;
        let seeds = bond_seeds!(a.bond);
        dlmm::cpi::close_position2(CpiContext::new_with_signer(
            a.dlmm_program.to_account_info(),
            dlmm::cpi::accounts::ClosePosition2 {
                position: a.position.to_account_info(),
                sender: a.bond.to_account_info(),
                rent_receiver: a.dev.to_account_info(),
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

/// Only pools nobody can pause, already open to everyone, with a price reference that needs
/// at least MIN_FILTER_PERIOD quiet seconds to move. A creator who could switch a pool off, or
/// a pool only one address can trade yet, would let a pumped price be held with no one able
/// to sell into it.
fn check_pool(pair: &dlmm::accounts::LbPair) -> Result<()> {
    require!(pair.status == 0, BondError::PoolNotOpen); // PairStatus::Enabled
    require!(pair.creator_pool_on_off_control == 0, BondError::PoolNotOpen);
    let clock = Clock::get()?;
    let now = match pair.activation_type {
        0 => clock.slot,
        1 => clock.unix_timestamp.max(0) as u64,
        _ => return err!(BondError::PoolNotOpen),
    };
    require!(now >= pair.activation_point, BondError::PoolNotOpen);
    require!(pair.parameters.filter_period >= MIN_FILTER_PERIOD, BondError::PoolNotOpen);
    Ok(())
}

/// Placement is open: not sealed, and inside the window after creation.
fn placing(bond: &Bond) -> Result<()> {
    require!(!bond.sealed, BondError::Sealed);
    let now = Clock::get()?.unix_timestamp;
    require!(now < bond.created_at.saturating_add(PLACE_WINDOW_SECS), BondError::Sealed);
    Ok(())
}

/// The price must sit within PRICE_BAND_BPS of where Meteora's current swap sequence began.
/// DLMM only moves `index_reference` when a swap comes after a quiet `filter_period`, so a pump
/// earlier in the same transaction or block leaves the active bin far from it.
pub fn check_price(active: i32, index_reference: i32, bin_step: u16) -> Result<()> {
    let band = ((PRICE_BAND_BPS / bin_step.max(1) as u64) as i64).max(1);
    require!(
        (active as i64 - index_reference as i64).abs() <= band,
        BondError::PriceMoved
    );
    Ok(())
}

/// One side per add, never touching the active bin.
pub fn check_side(p: &dlmm::types::LiquidityParameterByStrategy, active: i32) -> Result<()> {
    let s = &p.strategy_parameters;
    require!(s.min_bin_id <= s.max_bin_id, BondError::WrongSide);
    match (p.amount_x > 0, p.amount_y > 0) {
        (true, false) => require!(s.min_bin_id > active, BondError::WrongSide),
        (false, true) => require!(s.max_bin_id < active, BondError::WrongSide),
        _ => return err!(BondError::WrongSide),
    }
    Ok(())
}

/// Refuse coins that someone could still mint, freeze, tax, pause or run code
/// on. Token-2022 mints may only use extensions on a short allow-list; anything
/// else (or anything this program can't parse) is refused.
fn refuse_risky_mint(mint: &InterfaceAccount<Mint>, quote_side: bool) -> Result<()> {
    if !(quote_side && STABLE_MINTS.contains(&mint.key())) {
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
    let state = StateWithExtensions::<MintState>::unpack(&data).map_err(|_| BondError::RiskyMint)?;
    let kinds = state.get_extension_types().map_err(|_| BondError::RiskyMint)?;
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
            BondError::RiskyMint
        );
    }
    // a live close authority could close a zero-supply mint and re-create it with a mint authority
    if let Ok(c) = state.get_extension::<anchor_spl::token_2022::spl_token_2022::extension::mint_close_authority::MintCloseAuthority>() {
        let a: Option<Pubkey> = c.close_authority.into();
        require!(a.is_none(), BondError::RiskyMint);
    }
    Ok(())
}

/// No transfer-hook accounts: hooked tokens are refused when the bond is made.
fn no_hooks() -> dlmm::types::RemainingAccountsInfo {
    dlmm::types::RemainingAccountsInfo { slices: vec![] }
}

// ---------------------------------------------------------------- state

#[account]
#[derive(InitSpace)]
pub struct Bond {
    pub dev: Pubkey,
    pub lb_pair: Pubkey,
    pub mint_x: Pubkey,
    pub mint_y: Pubkey,
    pub vault_x: Pubkey,
    pub vault_y: Pubkey,
    pub id: u64,
    pub lock_days: u16,
    pub created_at: i64,
    pub unlock_at: i64,
    pub sealed: bool,
    pub deposited_x: u64,
    pub deposited_y: u64,
    pub bump: u8,
    pub _reserved: [u8; 64],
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
pub struct DevOnly<'info> {
    pub dev: Signer<'info>,
    #[account(mut, has_one = dev)]
    pub bond: Account<'info, Bond>,
}

#[derive(Accounts)]
pub struct OpenPosition<'info> {
    #[account(mut)]
    pub dev: Signer<'info>,
    #[account(has_one = dev, has_one = lb_pair)]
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

/// add_liquidity (before seal) and remove_liquidity (after unlock); dev only.
#[derive(Accounts)]
pub struct Liquidity<'info> {
    pub dev: Signer<'info>,
    #[account(
        has_one = dev,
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
    /// CHECK: optional DLMM bitmap extension, checked by DLMM. To pass "none",
    /// pass this program's id (Anchor's encoding of a missing optional account).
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
    fn bitmap_extension(&self) -> Option<AccountInfo<'info>> {
        self.bin_array_bitmap_extension
            .as_ref()
            .map(|a| a.to_account_info())
    }
}

#[derive(Accounts)]
pub struct ClaimFees<'info> {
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
    #[account(mut)]
    pub dev: Signer<'info>,
    #[account(has_one = dev)]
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

// ---------------------------------------------------------------- events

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
pub struct BondSealed {
    pub bond: Pubkey,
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
    #[msg("The bond is sealed (or its placement window has closed): its shape can't change")]
    Sealed,
    #[msg("Not a Meteora DLMM pair")]
    NotDlmmPair,
    #[msg("Mint does not match the pair")]
    WrongMint,
    #[msg("Not a DLMM position owned by this bond on this pair")]
    NotBondPosition,
    #[msg("One side per add: SOL strictly below the price, the coin strictly above it")]
    WrongSide,
    #[msg("The coin still has a mint authority")]
    LiveMintAuthority,
    #[msg("The coin still has a freeze authority")]
    LiveFreezeAuthority,
    #[msg("The coin uses a Token-2022 extension the bond doesn't allow")]
    RiskyMint,
    #[msg("Math overflow")]
    Math,
    #[msg("The price is too far from where the pool's current run of trades began; wait for a quiet stretch (no trade crossing a price step for the pool's filter period), then try again")]
    PriceMoved,
    #[msg("This pool can be paused by its creator, isn't open to everyone yet, or resets its price reference too quickly")]
    PoolNotOpen,
}
