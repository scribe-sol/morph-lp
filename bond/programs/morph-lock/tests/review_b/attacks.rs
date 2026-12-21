//! Reviewer B: account validation, access control, CPI safety, lifecycle.
//! Included from lock.rs as a child module so it reuses the harness.

use super::*;
use anchor_lang::prelude::AccountMeta;
use dlmm::accounts::PositionV2 as P;
use std::mem::{offset_of, size_of};

// Reshape account indices (see morph_lock::accounts::Reshape)
const R_BITMAP: usize = 3;
const R_RESERVE_X: usize = 6;
const R_RESERVE_Y: usize = 7;
const R_TY_PROG: usize = 11;
const R_EVENT_AUTH: usize = 13;
const R_FIXED: usize = 15;

async fn fund(env: &mut Env, who: &Pubkey, sol: u64) {
    let dev = env.dev.insecure_clone();
    send(&mut env.ctx, &[system_instruction::transfer(&dev.pubkey(), who, sol)], &dev, &[]).await.unwrap();
}

/// WSOL token account for `owner`, funded with `lamports`.
async fn wsol_account(env: &mut Env, owner: &Keypair, lamports: u64) -> Pubkey {
    let a = ata(&owner.pubkey(), &mint_y());
    let ixs = vec![
        spl_associated_token_account::instruction::create_associated_token_account(
            &owner.pubkey(), &owner.pubkey(), &mint_y(), &spl_token::id()),
        system_instruction::transfer(&owner.pubkey(), &a, lamports),
        spl_token::instruction::sync_native(&spl_token::id(), &a).unwrap(),
    ];
    send(&mut env.ctx, &ixs, owner, &[]).await.unwrap();
    a
}

fn custom_reshape(op: &Pubkey, lock: Pubkey, positions: &[Pubkey], bins: Vec<AccountMeta>, removes: Vec<RemoveOp>, adds: Vec<AddOp>) -> Instruction {
    let mut ix = reshape_ix(op, lock, positions, removes, adds);
    ix.accounts.truncate(R_FIXED + positions.len());
    ix.accounts.extend(bins);
    ix
}

async fn position(ctx: &mut ProgramTestContext, key: Pubkey) -> P {
    let a = ctx.banks_client.get_account(key).await.unwrap().unwrap();
    bytemuck::pod_read_unaligned::<P>(&a.data[8..8 + size_of::<P>()])
}

fn assert_failed(r: Result<(), BanksClientError>, why: &str) -> String {
    let e = r.expect_err(why);
    let s = format!("{e:?}");
    println!("{why}: refused with {s}");
    s
}

// ---------------------------------------------------------------- B1: dust grind

/// Every reshape may leave DUST_BPS (0.1%) + DUST_UNITS of what it removed idle in the
/// vault, and idle vault tokens can never be placed again (adds only spend this
/// reshape's removals). A keeper (or dev) looping no-op reshapes moves the locked
/// liquidity out of the pool into the vault, 0.1% per instruction, for ~5000
/// lamports per tx. For a permanent lock it never comes back.
#[tokio::test]
async fn b1_dust_grind_pulls_liquidity_out_of_pool() {
    let mut env = setup().await;
    let keeper = env.keeper.insecure_clone();
    let (lock, pb, pa, a) = locked(&mut env, 11, morph_lock::PERMANENT).await;
    // collapse pb's SOL wall into its bottom bin (legal: SOL only moves down)
    send(&mut env.ctx, &[reshape_ix(&keeper.pubkey(), lock, &[pb, pa],
        vec![rm(0, a - 30, a - 1, 10_000)], vec![ad(0, 0, u64::MAX, a, a - 30, a - 30)])], &keeper, &[]).await.unwrap();
    let (_, vy0) = vaults(&mut env.ctx, lock).await;
    let mut in_pool = Y - vy0; // SOL now in pb's bottom bin
    let start = in_pool;
    let dust = |r: u64| r / 10_000 * 10 + 1_000; // the shipped allowance: DUST_BPS = 10, DUST_UNITS = 1000
    const ROUNDS: usize = 60;
    const PER_TX: usize = 3; // three reshape instructions per transaction, each with its own allowance
    // with the fixed allowance (bins an add spreads over + 16 units), the first grinding tx is refused
    let back = in_pool - dust(in_pool) + 40;
    err_has(send(&mut env.ctx, &[reshape_ix(&keeper.pubkey(), lock, &[pb, pa],
        vec![rm(0, a - 30, a - 30, 10_000)], vec![ad(0, 0, back, a, a - 30, a - 30)])], &keeper, &[]).await, LEFT_IDLE);
    let _ = (start, ROUNDS, PER_TX);
    let pulled = 1u64;
    // and it can never be put back: an add with no matching remove is refused
    err_has(send(&mut env.ctx, &[reshape_ix(&keeper.pubkey(), lock, &[pb, pa],
        vec![], vec![ad(0, 0, pulled, a, a - 30, a - 30)])], &keeper, &[]).await, BAD_OP);
}

/// What DLMM rounding actually leaves idle per reshape (sizes the dust allowance).
#[tokio::test]
async fn b1b_real_rounding_leftover_is_tiny() {
    let mut env = setup().await;
    let keeper = env.keeper.insecure_clone();
    let (lock, pb, pa, a) = locked(&mut env, 12, 30).await;
    let (pc, pd) = (Keypair::new(), Keypair::new());
    send(&mut env.ctx, &[open_ix(&keeper.pubkey(), lock, pc.pubkey(), a - 55, 26)], &keeper, &[&pc]).await.unwrap();
    send(&mut env.ctx, &[open_ix(&keeper.pubkey(), lock, pd.pubkey(), a + 30, 25)], &keeper, &[&pd]).await.unwrap();
    let ps = [pb, pa, pc.pubkey(), pd.pubkey()];
    let steps = vec![
        (rm(0, a - 30, a - 1, 10_000), ad(2, 0, u64::MAX, a, a - 45, a - 30)),
        (rm(2, a - 45, a - 30, 10_000), ad(2, 0, u64::MAX, a, a - 55, a - 45)),
        (rm(1, a + 1, a + 30, 10_000), ad(3, u64::MAX, 0, a, a + 30, a + 45)),
        (rm(3, a + 30, a + 45, 10_000), ad(3, u64::MAX, 0, a, a + 45, a + 54)),
    ];
    let mut worst = (0u64, 0u64);
    for (r, d) in steps {
        let (x0, y0) = vaults(&mut env.ctx, lock).await;
        send(&mut env.ctx, &[reshape_ix(&keeper.pubkey(), lock, &ps, vec![r], vec![d])], &keeper, &[]).await.unwrap();
        let (x1, y1) = vaults(&mut env.ctx, lock).await;
        println!("leftover x {} y {}", x1 - x0, y1 - y0);
        worst = (worst.0.max(x1 - x0), worst.1.max(y1 - y0));
    }
    println!("worst idle leftover per full 30-bin remove+re-add: x {} units, y {} lamports", worst.0, worst.1);
    assert!(worst.0 <= 60 && worst.1 <= 60);
}

// ---------------------------------------------------------------- B2: close with unclaimed fees

/// The keeper empties a position by reshape (allowed: coin up, SOL down), then closes it.
/// Does DLMM refuse to close a position whose fees haven't been claimed?
#[tokio::test]
async fn b2_keeper_closes_position_with_unclaimed_fees() {
    let mut env = setup().await;
    let dev = env.dev.insecure_clone();
    let keeper = env.keeper.insecure_clone();
    let (lock, pb, pa, a) = locked(&mut env, 13, 30).await;
    // a buyer trades through pa's coin, paying fees into pa's bins
    send(&mut env.ctx, &[spl_token::instruction::transfer(&spl_token::id(), &env.dev_y, &RESERVE_Y, &dev.pubkey(), &[], 4 * LAMPORTS_PER_SOL).unwrap()], &dev, &[]).await.unwrap();
    send(&mut env.ctx, &[dlmm_swap(&dev.pubkey(), env.dev_y, env.dev_x, 6 * LAMPORTS_PER_SOL)], &dev, &[]).await.unwrap();
    let a1 = active_id(&mut env.ctx).await;
    assert!(a1 >= a + 1, "buy reached pa ({a} -> {a1})");
    // keeper moves everything out of pa: SOL proceeds down into pb, coin up into a new position
    let pc = Keypair::new();
    send(&mut env.ctx, &[open_ix(&keeper.pubkey(), lock, pc.pubkey(), a + 30, 20)], &keeper, &[&pc]).await.unwrap();
    send(&mut env.ctx, &[reshape_ix(&keeper.pubkey(), lock, &[pb, pa, pc.pubkey()],
        vec![rm(1, a + 1, a + 30, 10_000)],
        vec![ad(0, 0, u64::MAX, a1, a - 30, a - 1), ad(2, u64::MAX, 0, a1, a + 30, a + 49)])], &keeper, &[]).await.unwrap();
    let p = position(&mut env.ctx, pa).await;
    let shares: u128 = p.liquidity_shares.iter().sum();
    let pend: (u64, u64) = p.fee_infos.iter().fold((0, 0), |s, f| (s.0 + f.fee_x_pending, s.1 + f.fee_y_pending));
    println!("pa after reshape: shares {shares}, pending fees x {} y {}", pend.0, pend.1);
    assert_eq!(shares, 0);
    let dev_before = (balance(&mut env.ctx, env.dev_x).await, balance(&mut env.ctx, env.dev_y).await);
    let r = send(&mut env.ctx, &[close_ix(&keeper.pubkey(), lock, dev.pubkey(), pa)], &keeper, &[]).await;
    println!("keeper close of pa with pending fees: {:?}", r.as_ref().map_err(|e| format!("{e:?}")));
    if r.is_ok() {
        // the fees are gone for good: the position no longer exists
        let gone = env.ctx.banks_client.get_account(pa).await.unwrap().is_none();
        let after = (balance(&mut env.ctx, env.dev_x).await, balance(&mut env.ctx, env.dev_y).await);
        println!("position gone {gone}; dev token balances {:?} -> {:?} (fees not paid)", dev_before, after);
        assert!(pend.0 + pend.1 > 0 && gone && after == dev_before, "keeper destroyed the dev's unclaimed fees");
    } else {
        err_has(r, 6030);
    }
}

// ---------------------------------------------------------------- B3: stranger close_position_if_empty

#[tokio::test]
async fn b3_stranger_cannot_close_empty_lock_position() {
    let mut env = setup().await;
    let keeper = env.keeper.insecure_clone();
    let (lock, _pb, _pa, a) = locked(&mut env, 14, 30).await;
    let pc = Keypair::new();
    send(&mut env.ctx, &[open_ix(&keeper.pubkey(), lock, pc.pubkey(), a - 50, 10)], &keeper, &[&pc]).await.unwrap();
    let stranger = Keypair::new();
    fund(&mut env, &stranger.pubkey(), LAMPORTS_PER_SOL).await;
    for (name, data) in [
        ("close_position_if_empty", dlmm::client::args::ClosePositionIfEmpty {}.data()),
        ("close_position2", dlmm::client::args::ClosePosition2 {}.data()),
    ] {
        let ix = Instruction {
            program_id: dlmm::ID,
            accounts: dlmm::client::accounts::ClosePositionIfEmpty {
                position: pc.pubkey(), sender: stranger.pubkey(), rent_receiver: stranger.pubkey(),
                event_authority: event_authority(), program: dlmm::ID,
            }.to_account_metas(None),
            data,
        };
        assert_failed(send(&mut env.ctx, &[ix], &stranger, &[]).await, name);
    }
    assert!(env.ctx.banks_client.get_account(pc.pubkey()).await.unwrap().is_some());
}

// ---------------------------------------------------------------- B4: account substitution in reshape

#[tokio::test]
async fn b4_reshape_account_substitution_refused() {
    let mut env = setup().await;
    let keeper = env.keeper.insecure_clone();
    let (lock, pb, pa, a) = locked(&mut env, 15, 30).await;
    let keeper_y = wsol_account(&mut env, &keeper, LAMPORTS_PER_SOL).await;
    let kk = keeper.pubkey();
    let good = || reshape_ix(&kk, lock, &[pb, pa], vec![rm(0, a - 10, a - 1, 10_000)], vec![ad(0, 0, Y, a, a - 30, a - 11)]);
    let v0 = vaults(&mut env.ctx, lock).await;
    let k0 = balance(&mut env.ctx, keeper_y).await;

    // the keeper's own WSOL account as reserve_y: the add would pay the keeper
    let mut ix = good();
    ix.accounts[R_RESERVE_Y] = AccountMeta::new(keeper_y, false);
    assert_failed(send(&mut env.ctx, &[ix], &keeper, &[]).await, "fake reserve_y");
    // reserves swapped
    let mut ix = good();
    ix.accounts[R_RESERVE_X] = AccountMeta::new(RESERVE_Y, false);
    ix.accounts[R_RESERVE_Y] = AccountMeta::new(RESERVE_X, false);
    assert_failed(send(&mut env.ctx, &[ix], &keeper, &[]).await, "reserves swapped");
    // a DLMM-owned account of the wrong type as the bitmap extension
    let mut ix = good();
    ix.accounts[R_BITMAP] = AccountMeta::new(ORACLE, false);
    assert_failed(send(&mut env.ctx, &[ix], &keeper, &[]).await, "oracle as bitmap extension");
    // Token-2022 program for an SPL-token mint
    let mut ix = good();
    ix.accounts[R_TY_PROG] = AccountMeta::new_readonly(anchor_spl::token_2022::ID, false);
    assert_failed(send(&mut env.ctx, &[ix], &keeper, &[]).await, "token-2022 program for SPL mint");
    // fake event authority
    let mut ix = good();
    ix.accounts[R_EVENT_AUTH] = AccountMeta::new_readonly(keeper.pubkey(), false);
    assert_failed(send(&mut env.ctx, &[ix], &keeper, &[]).await, "fake event authority");
    // a lock position of another lock by the same dev, same pair
    let (lock2, pb2, _, _) = locked(&mut env, 16, 30).await;
    let _ = lock2;
    err_has(send(&mut env.ctx, &[reshape_ix(&keeper.pubkey(), lock, &[pb, pb2],
        vec![rm(0, a - 10, a - 1, 10_000)], vec![ad(1, 0, Y, a, a - 30, a - 11)])], &keeper, &[]).await, NOT_LOCK_POSITION);
    // lock 2's vaults with lock 1
    let mut ix = good();
    ix.accounts[5] = AccountMeta::new(vault(&lock2, &mint_y()), false);
    err_has(send(&mut env.ctx, &[ix], &keeper, &[]).await, HAS_ONE);

    // bin-array slice games
    // (program-test can't take a brand-new account here without blowing the fd limit in its
    // hash cache, so the stand-in for "another pair's bin array" overwrites the unused oracle)
    let foreign = ORACLE;
    let mut ba = env.ctx.banks_client.get_account(BIN_ARRAY_M1).await.unwrap().unwrap();
    ba.data[24..56].copy_from_slice(Pubkey::new_unique().as_ref()); // another pair's bin array
    env.ctx.set_account(&foreign, &ba.into());
    for (why, bins) in [
        ("another pair's bin array", vec![AccountMeta::new(foreign, false), AccountMeta::new(BIN_ARRAY_0, false)]),
        ("the vault's own token account as a bin array", vec![AccountMeta::new(vault(&lock, &mint_y()), false), AccountMeta::new(BIN_ARRAY_0, false)]),
        ("a lock position as a bin array", vec![AccountMeta::new(pa, false), AccountMeta::new(BIN_ARRAY_0, false)]),
        ("the pair as a bin array", vec![AccountMeta::new(LB_PAIR, false), AccountMeta::new(BIN_ARRAY_0, false)]),
        ("arrays not covering the range", vec![AccountMeta::new(BIN_ARRAY_0, false), AccountMeta::new(BIN_ARRAY_0, false)]),
    ] {
        let ix = custom_reshape(&keeper.pubkey(), lock, &[pb, pa], bins,
            vec![rm(0, a - 10, a - 1, 10_000)], vec![ad(0, 0, Y, a, a - 30, a - 11)]);
        assert_failed(send(&mut env.ctx, &[ix], &keeper, &[]).await, why);
    }
    // the remove's slice may differ from the add's slice: point the add at a foreign array only
    let ix = custom_reshape(&keeper.pubkey(), lock, &[pb, pa],
        vec![AccountMeta::new(BIN_ARRAY_M1, false), AccountMeta::new(BIN_ARRAY_0, false), AccountMeta::new(foreign, false)],
        vec![rm(0, a - 10, a - 1, 10_000)],
        vec![AddOp { bins: BinSlice { start: 2, len: 1 }, ..ad(0, 0, Y, a, a - 30, a - 11) }]);
    assert_failed(send(&mut env.ctx, &[ix], &keeper, &[]).await, "add with a foreign array slice");

    assert_eq!(vaults(&mut env.ctx, lock).await, v0, "vault untouched");
    assert_eq!(balance(&mut env.ctx, keeper_y).await, k0, "keeper got nothing");
}

// ---------------------------------------------------------------- B5: claim / close / lifecycle access

#[tokio::test]
async fn b5_access_and_lifecycle() {
    let mut env = setup().await;
    let dev = env.dev.insecure_clone();
    let keeper = env.keeper.insecure_clone();
    let keeper_y = wsol_account(&mut env, &keeper, LAMPORTS_PER_SOL / 10).await;
    // keeper's coin account
    send(&mut env.ctx, &[spl_associated_token_account::instruction::create_associated_token_account(
        &keeper.pubkey(), &keeper.pubkey(), &MINT_X, &spl_token::id())], &keeper, &[]).await.unwrap();
    let keeper_x = ata(&keeper.pubkey(), &MINT_X);

    // during the placement window: keeper can't open, nobody can reshape
    let ix = create_ix(&env, 21, 30, keeper.pubkey(), X, Y);
    send(&mut env.ctx, &[ix], &dev, &[]).await.unwrap();
    let lock = lock_pda(&dev.pubkey(), 21);
    let a = active_id(&mut env.ctx).await;
    let p = Keypair::new();
    err_has(send(&mut env.ctx, &[open_ix(&keeper.pubkey(), lock, p.pubkey(), a - 30, 30)], &keeper, &[&p]).await, NOT_OPERATOR);
    let (pb, pa) = (Keypair::new(), Keypair::new());
    send(&mut env.ctx, &[open_ix(&dev.pubkey(), lock, pb.pubkey(), a - 30, 30)], &dev, &[&pb]).await.unwrap();
    send(&mut env.ctx, &[open_ix(&dev.pubkey(), lock, pa.pubkey(), a + 1, 30)], &dev, &[&pa]).await.unwrap();
    send(&mut env.ctx, &[add_ix(&dev.pubkey(), lock, pb.pubkey(), 0, Y, a, a - 30, a - 1)], &dev, &[]).await.unwrap();
    send(&mut env.ctx, &[add_ix(&dev.pubkey(), lock, pa.pubkey(), X, 0, a, a + 1, a + 30)], &dev, &[]).await.unwrap();
    let (pb, pa) = (pb.pubkey(), pa.pubkey());
    err_has(send(&mut env.ctx, &[reshape_ix(&dev.pubkey(), lock, &[pb, pa],
        vec![rm(0, a - 10, a - 1, 10_000)], vec![ad(0, 0, Y, a, a - 30, a - 11)])], &dev, &[]).await, NOT_SEALED);
    // the keeper can't add (placement is dev only) or seal
    let mut ix = add_ix(&keeper.pubkey(), lock, pb, 0, 1, a, a - 30, a - 1);
    ix.accounts[0].is_signer = true;
    err_has(send(&mut env.ctx, &[ix], &keeper, &[]).await, HAS_ONE);
    err_has(send(&mut env.ctx, &[seal_ix(&keeper.pubkey(), lock)], &keeper, &[]).await, HAS_ONE);

    // the window lapses without a seal: placement closes, reshape opens
    let t = now(&mut env.ctx).await;
    set_time(&mut env.ctx, t + morph_lock::PLACE_WINDOW_SECS + 1).await;
    err_has(send(&mut env.ctx, &[add_ix(&dev.pubkey(), lock, pb, 0, 1, a, a - 30, a - 1)], &dev, &[]).await, SEALED);
    send(&mut env.ctx, &[reshape_ix(&keeper.pubkey(), lock, &[pb, pa],
        vec![rm(0, a - 10, a - 1, 10_000)], vec![ad(0, 0, Y, a, a - 30, a - 11)])], &keeper, &[]).await.unwrap();

    // fees: only to the dev's own accounts, whoever calls
    err_has(send(&mut env.ctx, &[claim_ix(lock, pa, keeper_x, keeper_y, a + 1, a + 30)], &keeper, &[]).await, 2015);
    // keeper/stranger can't remove, withdraw, extend or rotate keepers
    let mut ix = remove_ix(&keeper.pubkey(), lock, pb, a - 30, a - 1);
    ix.accounts[0].is_signer = true;
    err_has(send(&mut env.ctx, &[ix], &keeper, &[]).await, HAS_ONE);
    err_has(send(&mut env.ctx, &[withdraw_ix(&keeper.pubkey(), (keeper_x, keeper_y), lock, 1, 1)], &keeper, &[]).await, HAS_ONE);
    err_has(send(&mut env.ctx, &[extend_ix(&keeper.pubkey(), lock, 0)], &keeper, &[]).await, HAS_ONE);
    // close: rent can only go to the dev, and a non-empty position stays
    err_has(send(&mut env.ctx, &[close_ix(&keeper.pubkey(), lock, keeper.pubkey(), pb)], &keeper, &[]).await, HAS_ONE);
    err_has(send(&mut env.ctx, &[close_ix(&keeper.pubkey(), lock, dev.pubkey(), pb)], &keeper, &[]).await, 6030);
    // the dev's remove/withdraw before unlock: refused
    err_has(send(&mut env.ctx, &[remove_ix(&dev.pubkey(), lock, pb, a - 30, a - 1)], &dev, &[]).await, STILL_LOCKED);

    // unlock time exactly: reshape stops, remove/withdraw open (boundary is consistent)
    let unlock = lock_state(&mut env.ctx, lock).await.unlock_at;
    set_time(&mut env.ctx, unlock - 1).await;
    err_has(send(&mut env.ctx, &[withdraw_ix(&dev.pubkey(), (env.dev_x, env.dev_y), lock, 0, 1)], &dev, &[]).await, STILL_LOCKED);
    set_time(&mut env.ctx, unlock).await;
    err_has(send(&mut env.ctx, &[reshape_ix(&keeper.pubkey(), lock, &[pb, pa],
        vec![rm(0, a - 30, a - 21, 10_000)], vec![ad(0, 0, Y, a, a - 30, a - 21)])], &keeper, &[]).await, UNLOCKED);
    // re-locking an expired lock makes reshape possible again (dev's choice; fine)
    send(&mut env.ctx, &[extend_ix(&dev.pubkey(), lock, 1)], &dev, &[]).await.unwrap();
    send(&mut env.ctx, &[reshape_ix(&keeper.pubkey(), lock, &[pb, pa],
        vec![rm(0, a - 30, a - 21, 10_000)], vec![ad(0, 0, Y, a, a - 30, a - 30)])], &keeper, &[]).await.unwrap();
}

// ---------------------------------------------------------------- B6: position layout vs real bytes

/// check_position_strict reads fields at offset_of! on the generated PositionV2. Check them
/// against bytes the real DLMM program wrote.
#[tokio::test]
async fn b6_position_offsets_match_real_dlmm_bytes() {
    let mut env = setup().await;
    let dev = env.dev.insecure_clone();
    let (lock, pb, _pa, a) = locked(&mut env, 17, 30).await;
    // a real lock position: exact size, owner at 40, zero operator/lock/fee owner/bits
    let acc = env.ctx.banks_client.get_account(pb).await.unwrap().unwrap();
    assert_eq!(acc.data.len(), 8 + size_of::<P>(), "standard PositionV2 size");
    assert_eq!(&acc.data[40..72], lock.as_ref());
    let pos = position(&mut env.ctx, pb).await;
    assert_eq!((pos.lower_bin_id, pos.upper_bin_id), (a - 30, a - 1), "lower/upper ids decode at the right offsets");
    println!(
        "offsets: operator {} lock_release_point {} fee_owner {} permissionless bits {} size {}",
        offset_of!(P, operator), offset_of!(P, lock_release_point), offset_of!(P, fee_owner),
        offset_of!(P, permissionless_operation_bits), size_of::<P>()
    );
    // IDL layout with no padding (every u128 lands 16-aligned, so x86-64 and SBF agree)
    assert_eq!(offset_of!(P, operator), 7952);
    assert_eq!(offset_of!(P, lock_release_point), 7984);
    assert_eq!(offset_of!(P, fee_owner), 7993);
    assert_eq!(offset_of!(P, permissionless_operation_bits), 8026);
    assert_eq!(size_of::<P>(), 8112);

    // a dev-owned position where DLMM itself writes the operator and permissionless bits
    let p = Keypair::new();
    let op = Pubkey::new_unique();
    let ixs = vec![
        Instruction {
            program_id: dlmm::ID,
            accounts: dlmm::client::accounts::InitializePosition {
                payer: dev.pubkey(), position: p.pubkey(), lb_pair: LB_PAIR, owner: dev.pubkey(),
                system_program: solana_sdk::system_program::id(), rent: solana_sdk::sysvar::rent::id(),
                event_authority: event_authority(), program: dlmm::ID,
            }.to_account_metas(None),
            data: dlmm::client::args::InitializePosition { lower_bin_id: a - 40, width: 20 }.data(),
        },
        Instruction {
            program_id: dlmm::ID,
            accounts: dlmm::client::accounts::UpdatePositionOperator {
                position: p.pubkey(), owner: dev.pubkey(), event_authority: event_authority(), program: dlmm::ID,
            }.to_account_metas(None),
            data: dlmm::client::args::UpdatePositionOperator { operator: op }.data(),
        },
    ];
    send(&mut env.ctx, &ixs, &dev, &[&p]).await.unwrap();
    let d = env.ctx.banks_client.get_account(p.pubkey()).await.unwrap().unwrap().data;
    assert_eq!(&d[8 + offset_of!(P, operator)..8 + offset_of!(P, operator) + 32], op.as_ref(), "operator offset = real DLMM bytes");
    let bits = Instruction {
        program_id: dlmm::ID,
        accounts: dlmm::client::accounts::SetPermissionlessOperationBits {
            position: p.pubkey(), owner: dev.pubkey(), event_authority: event_authority(), program: dlmm::ID,
        }.to_account_metas(None),
        data: dlmm::client::args::SetPermissionlessOperationBits { bits: 1 }.data(),
    };
    match send(&mut env.ctx, &[bits], &dev, &[]).await {
        Ok(()) => {
            let d = env.ctx.banks_client.get_account(p.pubkey()).await.unwrap().unwrap().data;
            let diff: Vec<usize> = (0..d.len()).filter(|i| d[*i] == 1 && *i >= 8 + 7990).collect();
            println!("set_permissionless_operation_bits(1): bytes == 1 past 7998: {diff:?}");
            assert_eq!(d[8 + offset_of!(P, permissionless_operation_bits)], 1, "bits offset = real DLMM bytes");
        }
        Err(e) => println!("set_permissionless_operation_bits not usable here: {e:?}"),
    }
    // an extended position is longer than 8 + size_of::<P>(): the strict size check refuses it
    let ext = Instruction {
        program_id: dlmm::ID,
        accounts: dlmm::client::accounts::IncreasePositionLength {
            funder: dev.pubkey(), lb_pair: LB_PAIR, position: p.pubkey(), owner: dev.pubkey(),
            system_program: solana_sdk::system_program::id(), event_authority: event_authority(), program: dlmm::ID,
        }.to_account_metas(None),
        data: dlmm::client::args::IncreasePositionLength { length_to_add: 60, side: 1 }.data(),
    };
    match send(&mut env.ctx, &[ext], &dev, &[]).await {
        Ok(()) => {
            let len = env.ctx.banks_client.get_account(p.pubkey()).await.unwrap().unwrap().data.len();
            println!("extended position length {len} vs standard {}", 8 + size_of::<P>());
            assert!(len > 8 + size_of::<P>());
        }
        Err(e) => println!("increase_position_length: {e:?}"),
    }
    // the stranger can't extend a LOCK position (owner must sign), so it can't brick reshape
    let ext = Instruction {
        program_id: dlmm::ID,
        accounts: dlmm::client::accounts::IncreasePositionLength {
            funder: dev.pubkey(), lb_pair: LB_PAIR, position: pb, owner: lock,
            system_program: solana_sdk::system_program::id(), event_authority: event_authority(), program: dlmm::ID,
        }.to_account_metas(None),
        data: dlmm::client::args::IncreasePositionLength { length_to_add: 10, side: 1 }.data(),
    };
    let mut ext = ext;
    ext.accounts[3].is_signer = false;
    assert_failed(send(&mut env.ctx, &[ext], &dev, &[]).await, "extend a lock position without its signature");
}

// ---------------------------------------------------------------- B7: tx size and compute

/// Realistic reshapes: how many ops fit one 1232-byte legacy tx, and DLMM's CU for them.
#[tokio::test]
async fn b7_tx_size_and_compute() {
    let mut env = setup().await;
    let keeper = env.keeper.insecure_clone();
    let (lock, pb, pa, a) = locked(&mut env, 18, 30).await;
    let size = |ix: &Instruction| {
        let bh = solana_sdk::hash::Hash::default();
        let all = vec![solana_sdk::compute_budget::ComputeBudgetInstruction::set_compute_unit_limit(1_400_000), ix.clone()];
        let tx = Transaction::new_signed_with_payer(&all, Some(&keeper.pubkey()), &[&keeper], bh);
        1 + 64 * tx.signatures.len() + tx.message_data().len()
    };
    // extra positions so a 4-position reshape is possible
    let (pc, pd) = (Keypair::new(), Keypair::new());
    send(&mut env.ctx, &[open_ix(&keeper.pubkey(), lock, pc.pubkey(), a - 50, 20)], &keeper, &[&pc]).await.unwrap();
    send(&mut env.ctx, &[open_ix(&keeper.pubkey(), lock, pd.pubkey(), a + 31, 20)], &keeper, &[&pd]).await.unwrap();
    let four = [pb, pa, pc.pubkey(), pd.pubkey()];
    for (nr, na) in [(1, 1), (2, 2), (2, 3), (3, 3), (4, 4)] {
        let rs = (0..nr).map(|_| rm(0, a - 10, a - 1, 10_000)).collect();
        let ads = (0..na).map(|_| ad(0, 0, Y, a, a - 30, a - 11)).collect();
        let ix = reshape_ix(&keeper.pubkey(), lock, &four, rs, ads);
        println!("4 positions, 2 bin arrays, {nr} removes + {na} adds: {} bytes (limit 1232), {} accounts, {} data bytes", size(&ix), ix.accounts.len(), ix.data.len());
    }
    // CU: a realistic two-sided reshape, measured on the real DLMM binary
    let ix = reshape_ix(&keeper.pubkey(), lock, &[pb, pa, pc.pubkey(), pd.pubkey()],
        vec![rm(0, a - 30, a - 1, 10_000), rm(1, a + 1, a + 30, 10_000)],
        vec![ad(2, 0, u64::MAX, a, a - 50, a - 31), ad(3, u64::MAX, 0, a, a + 31, a + 50)]);
    println!("2 removes (30 bins each) + 2 adds (20 bins each): {} bytes", size(&ix));
    let bh = env.ctx.banks_client.get_latest_blockhash().await.unwrap();
    let all = vec![solana_sdk::compute_budget::ComputeBudgetInstruction::set_compute_unit_limit(1_400_000), ix];
    let tx = Transaction::new_signed_with_payer(&all, Some(&keeper.pubkey()), &[&keeper], bh);
    let r = env.ctx.banks_client.process_transaction_with_metadata(tx).await.unwrap();
    let m = r.metadata.unwrap();
    println!("result {:?}; DLMM-metered CU (our native program unmetered): {}", r.result, m.compute_units_consumed);
    for l in m.log_messages.iter().filter(|l| l.contains("consumed")) { println!("  {l}"); }
}

// ---------------------------------------------------------------- B8: keeper = default key

/// `set_keeper(Pubkey::default())` means "no keeper". The all-zero key is a small-order curve
/// point, so a non-strict ed25519 verifier would accept the forged signature R = identity,
/// s = 0 for about 1 message in 4. Check the runtime refuses it: 24 tries ((3/4)^24 = 0.1%).
#[tokio::test]
async fn b8_default_keeper_signature_cannot_be_forged() {
    use solana_sdk::{message::Message, signature::Signature, compute_budget::ComputeBudgetInstruction};
    let mut env = setup().await;
    let dev = env.dev.insecure_clone();
    let (lock, pb, pa, a) = locked(&mut env, 19, 30).await;
    send(&mut env.ctx, &[keeper_ix(&dev.pubkey(), lock, Pubkey::default())], &dev, &[]).await.unwrap();
    let mut forged = [0u8; 64];
    forged[0] = 1; // R = identity (y = 1), s = 0
    let mut refused = 0;
    for i in 0..24u64 {
        let ix = reshape_ix(&Pubkey::default(), lock, &[pb, pa], vec![rm(0, a - 10, a - 1, 10_000)], vec![ad(0, 0, Y, a, a - 30, a - 30)]);
        let bh = env.ctx.banks_client.get_latest_blockhash().await.unwrap();
        let msg = Message::new_with_blockhash(&[ComputeBudgetInstruction::set_compute_unit_price(i), ix], Some(&dev.pubkey()), &bh);
        let mut tx = Transaction::new_unsigned(msg);
        let data = tx.message_data();
        let keys = &tx.message.account_keys;
        let mut sigs = vec![Signature::default(); tx.message.header.num_required_signatures as usize];
        for (j, k) in keys.iter().take(sigs.len()).enumerate() {
            sigs[j] = if *k == dev.pubkey() { dev.sign_message(&data) } else { Signature::from(forged) };
        }
        tx.signatures = sigs;
        match env.ctx.banks_client.process_transaction(tx).await {
            Ok(()) => panic!("forged default-key signature accepted (try {i})"),
            Err(e) => { if i == 0 { println!("forged default-key signer: {e:?}"); } refused += 1; }
        }
    }
    assert_eq!(refused, 24);
}
