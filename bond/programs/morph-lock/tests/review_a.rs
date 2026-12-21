#![allow(dead_code)]
//! Evolving Lock tests against the real Meteora DLMM program (mainnet build)
//! and a real pump-coin/SOL pool snapshot, run in solana-program-test.

use anchor_lang::{InstructionData, ToAccountMetas};
use anchor_spl::token::spl_token;
anchor_lang::declare_program!(dlmm); // the full DLMM interface (the program itself builds from a cut-down one)
use solana_program_test::*;
use solana_sdk::{
    account::Account,
    clock::Clock,
    instruction::Instruction,
    native_token::LAMPORTS_PER_SOL,
    program_pack::Pack,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    system_instruction,
    transaction::Transaction,
};

const LB_PAIR: Pubkey = Pubkey::from_str_const("EtAdVRLFH22rjWh3mcUasKFF27WtHhsaCvK27tPFFWig");
const RESERVE_X: Pubkey = Pubkey::from_str_const("BmW4cCRpJwwL8maFB1AoAuEQf96t64Eq5gUvXikZardM");
const RESERVE_Y: Pubkey = Pubkey::from_str_const("FDZDrPtCjmSHeq14goCxp5pCJSRekSXY3XSgGz5Rvass");
const MINT_X: Pubkey = Pubkey::from_str_const("Df6yfrKC8kZE3KNkrHERKzAetSxbrWeniQfyJY4Jpump");
const ORACLE: Pubkey = Pubkey::from_str_const("Fnkg415DEx72GSPooKUWTbPS9wzKucQe4qnvFrrvcZK2");
const BIN_ARRAY_0: Pubkey = Pubkey::from_str_const("5Sm2ecMeqohRkNpFJPWSqHL1BkA7AEW4ck8TmdF1gD4t");
const BIN_ARRAY_M1: Pubkey = Pubkey::from_str_const("E6gur9Jw8675DCR7GpJVhoSrkruRgt8EdEVqLAc5RLUt");
const DAY: i64 = 86_400;

fn mint_y() -> Pubkey {
    spl_token::native_mint::id()
}

fn fixture(name: &str) -> Vec<u8> {
    std::fs::read(format!(
        "{}/tests/fixtures/pool/{}",
        env!("CARGO_MANIFEST_DIR"),
        name
    ))
    .unwrap()
}

fn add(test: &mut ProgramTest, key: Pubkey, owner: Pubkey, data: Vec<u8>) {
    test.add_account(
        key,
        Account {
            lamports: 10 * LAMPORTS_PER_SOL,
            data,
            owner,
            executable: false,
            rent_epoch: 0,
        },
    );
}

// anchor's entry has a lifetime that program-test's processor! can't express
fn entry(
    program_id: &Pubkey,
    accounts: &[anchor_lang::prelude::AccountInfo],
    data: &[u8],
) -> anchor_lang::solana_program::entrypoint::ProgramResult {
    let accounts = Box::leak(Box::new(accounts.to_vec()));
    morph_lock::entry(program_id, accounts, data)
}

struct Env {
    ctx: ProgramTestContext,
    dev: Keypair,
    keeper: Keypair,
    dev_x: Pubkey,
    dev_y: Pubkey,
}

async fn setup() -> Env {
    std::env::set_var(
        "BPF_OUT_DIR",
        format!("{}/tests/fixtures", env!("CARGO_MANIFEST_DIR")),
    );
    let mut test = ProgramTest::default();
    test.prefer_bpf(true);
    test.add_program("lb_clmm_prod", dlmm::ID, None);
    // LOCK_SBF=1: run the real compiled program (tests/fixtures/morph_lock.so, metered) instead of native
    let sbf = std::env::var("LOCK_SBF").is_ok();
    test.prefer_bpf(sbf);
    test.add_program("morph_lock", morph_lock::ID, if sbf { None } else { processor!(entry) });

    let mint_auth = Keypair::from_bytes(&[7u8; 64]).ok().unwrap_or_else(Keypair::new);
    let mut mint = fixture("token_x_mint.bin");
    // give the snapshot mint an authority we control, so the test can mint coins
    mint[0..4].copy_from_slice(&1u32.to_le_bytes());
    mint[4..36].copy_from_slice(mint_auth.pubkey().as_ref());

    add(&mut test, LB_PAIR, dlmm::ID, fixture("lb_pair.bin"));
    add(&mut test, ORACLE, dlmm::ID, fixture("oracle.bin"));
    add(&mut test, BIN_ARRAY_0, dlmm::ID, fixture("bin_array_1.bin"));
    add(&mut test, BIN_ARRAY_M1, dlmm::ID, fixture("bin_array_2.bin"));
    add(&mut test, MINT_X, spl_token::id(), mint);
    add(&mut test, RESERVE_X, spl_token::id(), fixture("reserve_x.bin"));
    add(&mut test, RESERVE_Y, spl_token::id(), fixture("reserve_y.bin"));

    let dev = Keypair::new();
    let keeper = Keypair::new();
    for k in [&dev, &keeper, &mint_auth] {
        test.add_account(
            k.pubkey(),
            Account::new(100 * LAMPORTS_PER_SOL, 0, &solana_sdk::system_program::id()),
        );
    }

    let mut ctx = test.start_with_context().await;

    let dev_x = ata(&dev.pubkey(), &MINT_X);
    let dev_y = ata(&dev.pubkey(), &mint_y());
    let ixs = vec![
        spl_associated_token_account::instruction::create_associated_token_account(
            &dev.pubkey(),
            &dev.pubkey(),
            &MINT_X,
            &spl_token::id(),
        ),
        spl_associated_token_account::instruction::create_associated_token_account(
            &dev.pubkey(),
            &dev.pubkey(),
            &mint_y(),
            &spl_token::id(),
        ),
        spl_token::instruction::mint_to(
            &spl_token::id(),
            &MINT_X,
            &dev_x,
            &mint_auth.pubkey(),
            &[],
            1_000_000_000_000,
        )
        .unwrap(),
        // a real launch revokes the mint authority; the lock refuses coins that keep one
        spl_token::instruction::set_authority(
            &spl_token::id(),
            &MINT_X,
            None,
            spl_token::instruction::AuthorityType::MintTokens,
            &mint_auth.pubkey(),
            &[],
        )
        .unwrap(),
        system_instruction::transfer(&dev.pubkey(), &dev_y, 20 * LAMPORTS_PER_SOL),
        spl_token::instruction::sync_native(&spl_token::id(), &dev_y).unwrap(),
    ];
    send(&mut ctx, &ixs, &dev, &[&mint_auth]).await.unwrap();
    Env {
        ctx,
        dev,
        keeper,
        dev_x,
        dev_y,
    }
}

fn ata(owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    spl_associated_token_account::get_associated_token_address_with_program_id(
        owner,
        mint,
        &spl_token::id(),
    )
}

async fn send(
    ctx: &mut ProgramTestContext,
    ixs: &[Instruction],
    payer: &Keypair,
    extra: &[&Keypair],
) -> Result<(), BanksClientError> {
    let bh = ctx.banks_client.get_latest_blockhash().await.unwrap();
    let mut signers: Vec<&Keypair> = vec![payer];
    signers.extend_from_slice(extra);
    let mut all = vec![solana_sdk::compute_budget::ComputeBudgetInstruction::set_compute_unit_limit(1_400_000)];
    all.extend_from_slice(ixs);
    let tx = Transaction::new_signed_with_payer(&all, Some(&payer.pubkey()), &signers, bh);
    let r = ctx.banks_client.process_transaction(tx).await;
    // fresh blockhash between txs so identical retries are not deduplicated
    let slot = ctx.banks_client.get_root_slot().await.unwrap();
    ctx.warp_to_slot(slot + 2).ok();
    r
}

fn err_has(r: Result<(), BanksClientError>, code: u32) {
    let e = r.expect_err("should have failed");
    let s = format!("{e:?}");
    assert!(
        s.contains(&format!("Custom({code})")),
        "expected custom error {code}, got {s}"
    );
}
fn event_authority() -> Pubkey {
    Pubkey::find_program_address(&[b"__event_authority"], &dlmm::ID).0
}

fn bin_arrays() -> Vec<anchor_lang::prelude::AccountMeta> {
    vec![
        anchor_lang::prelude::AccountMeta::new(BIN_ARRAY_M1, false),
        anchor_lang::prelude::AccountMeta::new(BIN_ARRAY_0, false),
    ]
}

/// The same parameters as the full DLMM interface's type (identical bytes), for calling DLMM directly.
fn full(p: morph_lock::dlmm::types::LiquidityParameterByStrategy) -> dlmm::types::LiquidityParameterByStrategy {
    anchor_lang::AnchorDeserialize::try_from_slice(&anchor_lang::AnchorSerialize::try_to_vec(&p).unwrap()).unwrap()
}
fn params(x: u64, y: u64, active: i32, lo: i32, hi: i32) -> morph_lock::dlmm::types::LiquidityParameterByStrategy {
    morph_lock::dlmm::types::LiquidityParameterByStrategy {
        amount_x: x,
        amount_y: y,
        active_id: active,
        max_active_bin_slippage: 3,
        strategy_parameters: morph_lock::dlmm::types::StrategyParameters {
            min_bin_id: lo,
            max_bin_id: hi,
            strategy_type: morph_lock::dlmm::types::StrategyType::SpotImBalanced,
            parameteres: [0u8; 64],
        },
    }
}
fn dlmm_swap(user: &Pubkey, tin: Pubkey, tout: Pubkey, amount_in: u64) -> Instruction {
    let mut metas = dlmm::client::accounts::Swap2 {
        lb_pair: LB_PAIR,
        bin_array_bitmap_extension: None,
        reserve_x: RESERVE_X,
        reserve_y: RESERVE_Y,
        user_token_in: tin,
        user_token_out: tout,
        token_x_mint: MINT_X,
        token_y_mint: mint_y(),
        oracle: ORACLE,
        host_fee_in: None,
        user: *user,
        token_x_program: spl_token::id(),
        token_y_program: spl_token::id(),
        memo_program: morph_lock::MEMO_ID,
        event_authority: event_authority(),
        program: dlmm::ID,
    }
    .to_account_metas(None);
    metas.extend(bin_arrays());
    Instruction {
        program_id: dlmm::ID,
        accounts: metas,
        data: dlmm::client::args::Swap2 {
            amount_in,
            min_amount_out: 0,
            remaining_accounts_info: dlmm::types::RemainingAccountsInfo { slices: vec![] },
        }
        .data(),
    }
}

async fn balance(ctx: &mut ProgramTestContext, key: Pubkey) -> u64 {
    let a = ctx.banks_client.get_account(key).await.unwrap().unwrap();
    spl_token::state::Account::unpack(&a.data).unwrap().amount
}

async fn lock_state(ctx: &mut ProgramTestContext, key: Pubkey) -> morph_lock::Lock {
    use anchor_lang::AccountDeserialize;
    let a = ctx.banks_client.get_account(key).await.unwrap().unwrap();
    morph_lock::Lock::try_deserialize(&mut a.data.as_slice()).unwrap()
}

async fn active_id(ctx: &mut ProgramTestContext) -> i32 {
    let a = ctx.banks_client.get_account(LB_PAIR).await.unwrap().unwrap();
    morph_lock::read_pair(&anchor_lang::prelude::AccountInfo::new(
        &LB_PAIR,
        false,
        false,
        &mut a.lamports.clone(),
        &mut a.data.clone(),
        &a.owner,
        false,
        0,
    ))
    .unwrap()
    .active_id
}

async fn set_time(ctx: &mut ProgramTestContext, t: i64) {
    let mut clock: Clock = ctx.banks_client.get_sysvar().await.unwrap();
    clock.unix_timestamp = t;
    ctx.set_sysvar(&clock);
}

async fn now(ctx: &mut ProgramTestContext) -> i64 {
    let clock: Clock = ctx.banks_client.get_sysvar().await.unwrap();
    clock.unix_timestamp
}



// ---------------------------------------------------------------- lock instructions

use morph_lock::{AddOp, BinSlice, RemoveOp};

const X: u64 = 500_000_000_000; // 500k coins (6 decimals)
const Y: u64 = 5 * LAMPORTS_PER_SOL;
const ALL: BinSlice = BinSlice { start: 0, len: 2 };

const STILL_LOCKED: u32 = 6001;
const CANNOT_SHORTEN: u32 = 6002;
const SEALED: u32 = 6003;
const NOT_LOCK_POSITION: u32 = 6006;
const WRONG_SIDE: u32 = 6007;
const NOT_OPERATOR: u32 = 6014;
const NOT_SEALED: u32 = 6015;
const UNLOCKED: u32 = 6016;
const BAD_OP: u32 = 6017;
const SOL_UP: u32 = 6018;
const COIN_DOWN: u32 = 6019;
const LEFT_IDLE: u32 = 6020;
const TOO_FAR: u32 = 6021;
const HAS_ONE: u32 = 2001;

fn lock_pda(dev: &Pubkey, id: u64) -> Pubkey {
    Pubkey::find_program_address(
        &[morph_lock::LOCK_SEED, LB_PAIR.as_ref(), dev.as_ref(), &id.to_le_bytes()],
        &morph_lock::ID,
    )
    .0
}

fn vault(lock: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[morph_lock::VAULT_SEED, lock.as_ref(), mint.as_ref()], &morph_lock::ID).0
}

fn create_ix(env: &Env, id: u64, days: u16, keeper: Pubkey, x: u64, y: u64) -> Instruction {
    let lock = lock_pda(&env.dev.pubkey(), id);
    Instruction {
        program_id: morph_lock::ID,
        accounts: morph_lock::accounts::CreateLock {
            dev: env.dev.pubkey(),
            lb_pair: LB_PAIR,
            lock,
            mint_x: MINT_X,
            mint_y: mint_y(),
            vault_x: vault(&lock, &MINT_X),
            vault_y: vault(&lock, &mint_y()),
            dev_x: env.dev_x,
            dev_y: env.dev_y,
            token_x_program: spl_token::id(),
            token_y_program: spl_token::id(),
            system_program: solana_sdk::system_program::id(),
        }
        .to_account_metas(None),
        data: morph_lock::instruction::CreateLock { id, lock_days: days, keeper, amount_x: x, amount_y: y }.data(),
    }
}

fn dev_only(signer: &Pubkey, lock: Pubkey, data: Vec<u8>) -> Instruction {
    Instruction {
        program_id: morph_lock::ID,
        accounts: morph_lock::accounts::DevOnly { dev: *signer, lock }.to_account_metas(None),
        data,
    }
}
fn seal_ix(s: &Pubkey, lock: Pubkey) -> Instruction {
    dev_only(s, lock, morph_lock::instruction::Seal {}.data())
}
fn extend_ix(s: &Pubkey, lock: Pubkey, days: u16) -> Instruction {
    dev_only(s, lock, morph_lock::instruction::ExtendLock { lock_days: days }.data())
}
fn keeper_ix(s: &Pubkey, lock: Pubkey, keeper: Pubkey) -> Instruction {
    dev_only(s, lock, morph_lock::instruction::SetKeeper { keeper }.data())
}

fn open_ix(payer: &Pubkey, lock: Pubkey, position: Pubkey, lower: i32, width: i32) -> Instruction {
    Instruction {
        program_id: morph_lock::ID,
        accounts: morph_lock::accounts::OpenPosition {
            payer: *payer,
            lock,
            position,
            lb_pair: LB_PAIR,
            dlmm_program: dlmm::ID,
            event_authority: event_authority(),
            system_program: solana_sdk::system_program::id(),
            rent: solana_sdk::sysvar::rent::id(),
        }
        .to_account_metas(None),
        data: morph_lock::instruction::OpenPosition { lower_bin_id: lower, width }.data(),
    }
}

fn liq_accounts(dev: &Pubkey, lock: Pubkey, position: Pubkey) -> Vec<anchor_lang::prelude::AccountMeta> {
    morph_lock::accounts::Liquidity {
        dev: *dev,
        lock,
        position,
        lb_pair: LB_PAIR,
        bin_array_bitmap_extension: None,
        vault_x: vault(&lock, &MINT_X),
        vault_y: vault(&lock, &mint_y()),
        reserve_x: RESERVE_X,
        reserve_y: RESERVE_Y,
        mint_x: MINT_X,
        mint_y: mint_y(),
        token_x_program: spl_token::id(),
        token_y_program: spl_token::id(),
        memo_program: morph_lock::MEMO_ID,
        event_authority: event_authority(),
        dlmm_program: dlmm::ID,
    }
    .to_account_metas(None)
    .into_iter()
    .chain(bin_arrays())
    .collect()
}

fn add_ix(dev: &Pubkey, lock: Pubkey, position: Pubkey, x: u64, y: u64, active: i32, lo: i32, hi: i32) -> Instruction {
    Instruction {
        program_id: morph_lock::ID,
        accounts: liq_accounts(dev, lock, position),
        data: morph_lock::instruction::AddLiquidity { params: params(x, y, active, lo, hi) }.data(),
    }
}

fn remove_ix(dev: &Pubkey, lock: Pubkey, position: Pubkey, lo: i32, hi: i32) -> Instruction {
    Instruction {
        program_id: morph_lock::ID,
        accounts: liq_accounts(dev, lock, position),
        data: morph_lock::instruction::RemoveLiquidity { from_bin_id: lo, to_bin_id: hi, bps_to_remove: 10_000 }.data(),
    }
}

fn rm(pos: u8, lo: i32, hi: i32, bps: u16) -> RemoveOp {
    RemoveOp { pos, from_bin_id: lo, to_bin_id: hi, bps_to_remove: bps, bins: ALL }
}
fn ad(pos: u8, x: u64, y: u64, active: i32, lo: i32, hi: i32) -> AddOp {
    AddOp { pos, params: params(x, y, active, lo, hi), bins: ALL }
}

fn reshape_ix(op: &Pubkey, lock: Pubkey, positions: &[Pubkey], removes: Vec<RemoveOp>, adds: Vec<AddOp>) -> Instruction {
    let mut accounts = morph_lock::accounts::Reshape {
        operator: *op,
        lock,
        lb_pair: LB_PAIR,
        bin_array_bitmap_extension: None,
        vault_x: vault(&lock, &MINT_X),
        vault_y: vault(&lock, &mint_y()),
        reserve_x: RESERVE_X,
        reserve_y: RESERVE_Y,
        mint_x: MINT_X,
        mint_y: mint_y(),
        token_x_program: spl_token::id(),
        token_y_program: spl_token::id(),
        memo_program: morph_lock::MEMO_ID,
        event_authority: event_authority(),
        dlmm_program: dlmm::ID,
    }
    .to_account_metas(None);
    accounts.extend(positions.iter().map(|p| anchor_lang::prelude::AccountMeta::new(*p, false)));
    accounts.extend(bin_arrays());
    Instruction {
        program_id: morph_lock::ID,
        accounts,
        data: morph_lock::instruction::Reshape { n_positions: positions.len() as u8, removes, adds }.data(),
    }
}

fn claim_ix(lock: Pubkey, position: Pubkey, to_x: Pubkey, to_y: Pubkey, lo: i32, hi: i32) -> Instruction {
    Instruction {
        program_id: morph_lock::ID,
        accounts: morph_lock::accounts::ClaimFees {
            lock,
            position,
            lb_pair: LB_PAIR,
            reserve_x: RESERVE_X,
            reserve_y: RESERVE_Y,
            dev_x: to_x,
            dev_y: to_y,
            mint_x: MINT_X,
            mint_y: mint_y(),
            token_x_program: spl_token::id(),
            token_y_program: spl_token::id(),
            memo_program: morph_lock::MEMO_ID,
            event_authority: event_authority(),
            dlmm_program: dlmm::ID,
        }
        .to_account_metas(None)
        .into_iter()
        .chain(arrays_for(lo, hi))
        .collect(),
        data: morph_lock::instruction::ClaimFees { min_bin_id: lo, max_bin_id: hi }.data(),
    }
}

/// DLMM's claim wants exactly the bin arrays covering the range (array -1: bins -70..-1, 0: 0..69)
fn arrays_for(lo: i32, hi: i32) -> Vec<anchor_lang::prelude::AccountMeta> {
    let mut v = vec![];
    if lo < 0 { v.push(anchor_lang::prelude::AccountMeta::new(BIN_ARRAY_M1, false)); }
    if hi >= 0 { v.push(anchor_lang::prelude::AccountMeta::new(BIN_ARRAY_0, false)); }
    v
}

fn close_ix(op: &Pubkey, lock: Pubkey, dev: Pubkey, position: Pubkey) -> Instruction {
    Instruction {
        program_id: morph_lock::ID,
        accounts: morph_lock::accounts::ClosePosition {
            operator: *op,
            lock,
            dev,
            position,
            event_authority: event_authority(),
            dlmm_program: dlmm::ID,
        }
        .to_account_metas(None),
        data: morph_lock::instruction::ClosePosition {}.data(),
    }
}

fn withdraw_ix(signer: &Pubkey, dev_xy: (Pubkey, Pubkey), lock: Pubkey, x: u64, y: u64) -> Instruction {
    Instruction {
        program_id: morph_lock::ID,
        accounts: morph_lock::accounts::Withdraw {
            dev: *signer,
            lock,
            mint_x: MINT_X,
            mint_y: mint_y(),
            vault_x: vault(&lock, &MINT_X),
            vault_y: vault(&lock, &mint_y()),
            dev_x: dev_xy.0,
            dev_y: dev_xy.1,
            token_x_program: spl_token::id(),
            token_y_program: spl_token::id(),
        }
        .to_account_metas(None),
        data: morph_lock::instruction::Withdraw { amount_x: x, amount_y: y }.data(),
    }
}

async fn vaults(ctx: &mut ProgramTestContext, lock: Pubkey) -> (u64, u64) {
    (balance(ctx, vault(&lock, &MINT_X)).await, balance(ctx, vault(&lock, &mint_y())).await)
}

/// Create a lock with `keeper`, place SOL in the 30 bins under the price (position pb)
/// and coin in the 30 bins over it (position pa), seal.
async fn locked(env: &mut Env, id: u64, days: u16) -> (Pubkey, Pubkey, Pubkey, i32) {
    let dev = env.dev.insecure_clone();
    let keeper = env.keeper.pubkey();
    let ix = create_ix(env, id, days, keeper, X, Y);
    send(&mut env.ctx, &[ix], &dev, &[]).await.unwrap();
    let lock = lock_pda(&dev.pubkey(), id);
    let a = active_id(&mut env.ctx).await;
    let (pb, pa) = (Keypair::new(), Keypair::new());
    send(&mut env.ctx, &[open_ix(&dev.pubkey(), lock, pb.pubkey(), a - 30, 30)], &dev, &[&pb]).await.unwrap();
    send(&mut env.ctx, &[open_ix(&dev.pubkey(), lock, pa.pubkey(), a + 1, 30)], &dev, &[&pa]).await.unwrap();
    send(&mut env.ctx, &[add_ix(&dev.pubkey(), lock, pb.pubkey(), 0, Y, a, a - 30, a - 1)], &dev, &[]).await.unwrap();
    send(&mut env.ctx, &[add_ix(&dev.pubkey(), lock, pa.pubkey(), X, 0, a, a + 1, a + 30)], &dev, &[]).await.unwrap();
    send(&mut env.ctx, &[seal_ix(&dev.pubkey(), lock)], &dev, &[]).await.unwrap();
    (lock, pb.pubkey(), pa.pubkey(), a)
}

// =============================================================== reviewer A attack tests
//
// NOTE: run with `--features custom-panic` (a no-op off-chain) so these tests link a
// morph-lock built from THIS copy: the shared target dir otherwise reuses whichever
// workspace copy compiled morph-lock last (cargo hashes workspace members by relative path).

/// Guard: this file tests the fixed version (absolute dust: bins added + DUST_UNITS).
#[test]
fn a0_reviewed_version() {
    assert_eq!(morph_lock::DUST_UNITS, 16);
}

const ARRAYS: [(i64, Pubkey); 2] = [(-1, BIN_ARRAY_M1), (0, BIN_ARRAY_0)];

fn pod<T: bytemuck::Pod>(data: &[u8]) -> T {
    bytemuck::pod_read_unaligned(&data[8..8 + std::mem::size_of::<T>()])
}

async fn position(ctx: &mut ProgramTestContext, key: Pubkey) -> dlmm::accounts::PositionV2 {
    let a = ctx.banks_client.get_account(key).await.unwrap().unwrap();
    pod(&a.data)
}

async fn bin(ctx: &mut ProgramTestContext, id: i32) -> dlmm::types::Bin {
    let idx = (id as i64).div_euclid(70);
    let key = ARRAYS.iter().find(|(i, _)| *i == idx).expect("bin outside fixture arrays").1;
    let a = ctx.banks_client.get_account(key).await.unwrap().unwrap();
    let arr: dlmm::accounts::BinArray = pod(&a.data);
    arr.bins[(id as i64 - idx * 70) as usize]
}

/// floor(a * s / d) without overflow (a < 2^64, s, d < 2^128)
fn mul_div(a: u64, s: u128, d: u128) -> u128 {
    // 192-bit product as (hi, lo)
    let (a, s_lo, s_hi) = (a as u128, s & u64::MAX as u128, s >> 64);
    let p0 = a * s_lo;
    let p1 = a * s_hi + (p0 >> 64);
    let (hi, lo) = (p1 >> 64, (p1 << 64) | (p0 & u64::MAX as u128));
    // long division
    let (mut q, mut r) = (0u128, 0u128);
    for i in (0..192).rev() {
        let bit = if i >= 128 { (hi >> (i - 128)) & 1 } else { (lo >> i) & 1 };
        let carry = r >> 127;
        r = (r << 1) | bit;
        if carry == 1 || r >= d { r = r.wrapping_sub(d); if i < 128 { q |= 1 << i; } }
    }
    q
}

/// swap2 wants bin arrays in swap direction: for a sell (price down) array 0 then -1.
fn dlmm_sell(user: &Pubkey, tin: Pubkey, tout: Pubkey, amount_in: u64) -> Instruction {
    let mut ix = dlmm_swap(user, tin, tout, amount_in);
    let n = ix.accounts.len();
    ix.accounts.swap(n - 1, n - 2);
    ix
}

/// The snapshot carries a phantom bid limit-order book in the active bin (open_order_amount
/// ~264 SOL that the reserve can't back). Clear it so sells reach the MM bins.
async fn clear_snapshot_limit_orders(ctx: &mut ProgramTestContext) {
    use std::mem::{offset_of, size_of};
    use dlmm::types::Bin;
    for (_, key) in ARRAYS {
        let mut acct = ctx.banks_client.get_account(key).await.unwrap().unwrap();
        let base = 8 + offset_of!(dlmm::accounts::BinArray, bins);
        for k in 0..70 {
            let o = base + k * size_of::<Bin>();
            for f in [offset_of!(Bin, open_order_amount), offset_of!(Bin, total_processing_order_amount), offset_of!(Bin, processed_order_remaining_amount)] {
                acct.data[o + f..o + f + 8].fill(0);
            }
        }
        ctx.set_account(&key, &acct.into());
    }
}

/// Token amounts a position can withdraw right now (share of each bin, rounded down).
async fn pos_amounts(ctx: &mut ProgramTestContext, key: Pubkey) -> (u128, u128) {
    let p = position(ctx, key).await;
    let (mut x, mut y) = (0u128, 0u128);
    for i in 0..70usize {
        let id = p.lower_bin_id + i as i32;
        if id > p.upper_bin_id { break; }
        let s = p.liquidity_shares[i];
        if s == 0 { continue; }
        let b = bin(ctx, id).await;
        x += mul_div(b.amount_x, s, b.liquidity_supply);
        y += mul_div(b.amount_y, s, b.liquidity_supply);
    }
    (x, y)
}

/// H-1: per-reshape dust tolerance has no cumulative bound. Each reshape may leave
/// 0.1% + 1000 units of what it removed idle in the vault, and idle vault tokens can
/// never be put back before unlock (adds only spend this reshape's removals). A keeper
/// grinds the locked liquidity out of the pool. On a permanent lock it never comes back.
#[tokio::test]
async fn a1_dust_grind_pulls_liquidity_out_of_the_pool() {
    let mut env = setup().await;
    let keeper = env.keeper.insecure_clone();
    let (lock, pb, pa, a) = locked(&mut env, 11, morph_lock::PERMANENT).await;
    // the worst-case placement refuses re-adding into the same multi-bin range (removed SOL
    // counts at the range bottom, added at the top), so first fold each wall into its far bin
    // (allowed: SOL down, coin up), then grind bin by bin
    send(&mut env.ctx, &[reshape_ix(&keeper.pubkey(), lock, &[pb, pa],
        vec![rm(0, a - 30, a - 1, 10_000), rm(1, a + 1, a + 30, 10_000)],
        vec![ad(0, 0, Y, a, a - 30, a - 30), ad(1, X, 0, a, a + 30, a + 30)])], &keeper, &[]).await.unwrap();
    let (vx0, vy0) = vaults(&mut env.ctx, lock).await;
    let (px0, py0) = (pos_amounts(&mut env.ctx, pa).await.0, pos_amounts(&mut env.ctx, pb).await.1);
    println!("start: in pool {px0} coin / {py0} lamports, idle {vx0} / {vy0}");
    let per_tx = std::env::var("PER_TX").ok().and_then(|v| v.parse().ok()).unwrap_or(3);
    let txs = 90 / per_tx;
    for _ in 0..txs {
        let mut ry = pos_amounts(&mut env.ctx, pb).await.1 as u64;
        let mut rx = pos_amounts(&mut env.ctx, pa).await.0 as u64;
        let mut ixs = vec![];
        for _ in 0..per_tx {
            // put back just under what was removed: the shortfall stays idle, within DUST
            let ay = ry - (ry / 10_000 * 9 + 2_000);
            let ax = rx - (rx / 10_000 * 9 + 2_000);
            ixs.push(reshape_ix(&keeper.pubkey(), lock, &[pb, pa],
                vec![rm(0, a - 30, a - 30, 10_000), rm(1, a + 30, a + 30, 10_000)],
                vec![ad(0, 0, ay, a, a - 30, a - 30), ad(1, ax, 0, a, a + 30, a + 30)]));
            ry = ay;
            rx = ax;
        }
        let r = send(&mut env.ctx, &ixs, &keeper, &[]).await;
        // fixed (absolute dust): the very first grinding transaction is refused
        assert!(format!("{r:?}").contains("Custom(6020)"), "grind must be refused with LeftIdle: {r:?}");
        let _ = (ry, rx);
        return;
    }
    let (vx1, vy1) = vaults(&mut env.ctx, lock).await;
    let (px1, py1) = (pos_amounts(&mut env.ctx, pa).await.0, pos_amounts(&mut env.ctx, pb).await.1);
    let n = per_tx * txs;
    println!("after {n} reshapes in {txs} txs: in pool {px1} coin / {py1} lamports, idle {vx1} / {vy1}");
    println!("pulled out of the pool: {:.2}% of the SOL side, {:.2}% of the coin side",
        100.0 * (py0 - py1) as f64 / py0 as f64, 100.0 * (px0 - px1) as f64 / px0 as f64);
    let per = 1.0 - (py1 as f64 / py0 as f64).powf(1.0 / n as f64);
    println!("per reshape {:.4}%; 90% gone after ~{:.0} reshapes (~{:.0} txs)",
        per * 100.0, (0.1f64).ln() / (1.0 - per).ln(), (0.1f64).ln() / (1.0 - per).ln() / per_tx as f64);
    assert!(py1 < py0 * 93 / 100 && px1 < px0 * 93 / 100, "more than 7% of both sides left the pool");
    // and the idle tokens can't be put back while locked (a permanent lock: never)
    err_has(send(&mut env.ctx, &[reshape_ix(&keeper.pubkey(), lock, &[pb, pa], vec![],
        vec![ad(0, 0, vy1, a, a - 30, a - 1)])], &keeper, &[]).await, BAD_OP);
}

/// remove_liquidity_by_range2 does not pay pending swap fees into the vault:
/// the position's claimed-fee counters don't move and the fees stay claimable.
#[tokio::test]
async fn a2_reshape_remove_does_not_sweep_fees() {
    let mut env = setup().await;
    let dev = env.dev.insecure_clone();
    let keeper = env.keeper.insecure_clone();
    let (lock, pb, pa, a) = locked(&mut env, 12, 30).await;
    send(&mut env.ctx, &[spl_token::instruction::transfer(&spl_token::id(), &env.dev_y, &RESERVE_Y, &dev.pubkey(), &[], 4 * LAMPORTS_PER_SOL).unwrap()], &dev, &[]).await.unwrap();
    send(&mut env.ctx, &[dlmm_swap(&dev.pubkey(), env.dev_y, env.dev_x, 6 * LAMPORTS_PER_SOL)], &dev, &[]).await.unwrap();
    let a1 = active_id(&mut env.ctx).await;
    println!("buy moved {a} -> {a1}");
    assert!(a1 > a);
    let p0 = position(&mut env.ctx, pa).await;
    let (vx0, vy0) = vaults(&mut env.ctx, lock).await;
    // the buyer stopped inside the lock's coin bin a1 (SOL + coin + fees): split it
    send(&mut env.ctx, &[reshape_ix(&keeper.pubkey(), lock, &[pb, pa],
        vec![rm(1, a + 1, a1, 10_000)],
        vec![ad(0, 0, 100 * LAMPORTS_PER_SOL, a1, a - 10, a - 1), ad(1, 10 * X, 0, a1, a1 + 1, a + 30)])], &keeper, &[]).await.unwrap();
    let p1 = position(&mut env.ctx, pa).await;
    let (vx1, vy1) = vaults(&mut env.ctx, lock).await;
    let pend: u64 = p1.fee_infos.iter().map(|f| f.fee_y_pending).sum();
    println!("claimed y {} -> {}, pending y after reshape {pend}, vault idle {vx0}/{vy0} -> {vx1}/{vy1}",
        p0.total_claimed_fee_y_amount, p1.total_claimed_fee_y_amount);
    assert_eq!(p0.total_claimed_fee_y_amount, p1.total_claimed_fee_y_amount);
    assert_eq!(p0.total_claimed_fee_x_amount, p1.total_claimed_fee_x_amount);
    assert!(pend > 0, "fees still pending in the position");
    let fy = balance(&mut env.ctx, env.dev_y).await;
    send(&mut env.ctx, &[claim_ix(lock, pa, env.dev_x, env.dev_y, a + 1, a + 30)], &keeper, &[]).await.unwrap();
    let got = balance(&mut env.ctx, env.dev_y).await - fy;
    println!("dev claimed {got} lamports of fees after the reshape (pending was {pend})");
    assert!(got >= pend);
}

/// Pending farm rewards make a lock position un-closable (DLMM's is_empty counts them,
/// and the lock has no claim_reward path). Simulated by setting reward_pendings, as
/// a funded farm would. Tokens still come back; only the position rent is stuck.
#[tokio::test]
async fn a3_pending_rewards_block_close() {
    let mut env = setup().await;
    let dev = env.dev.insecure_clone();
    let keeper = env.keeper.insecure_clone();
    let pair = env.ctx.banks_client.get_account(LB_PAIR).await.unwrap().unwrap();
    let lp: dlmm::accounts::LbPair = pod(&pair.data);
    for (i, r) in lp.reward_infos.iter().enumerate() {
        println!("pool reward {i}: mint {} funder {} rate {}", r.mint, r.funder, r.reward_rate);
    }
    let (lock, _pb, pa, a) = locked(&mut env, 13, 1).await;
    let unlock = lock_state(&mut env.ctx, lock).await.unlock_at;
    set_time(&mut env.ctx, unlock).await;
    send(&mut env.ctx, &[remove_ix(&dev.pubkey(), lock, pa, a + 1, a + 30)], &dev, &[]).await.unwrap();
    let mut acct = env.ctx.banks_client.get_account(pa).await.unwrap().unwrap();
    use std::mem::offset_of;
    use dlmm::accounts::PositionV2 as P;
    let off = 8 + offset_of!(P, reward_infos) + offset_of!(dlmm::types::UserRewardInfo, reward_pendings);
    acct.data[off..off + 8].copy_from_slice(&1u64.to_le_bytes());
    env.ctx.set_account(&pa, &acct.into());
    let r = send(&mut env.ctx, &[close_ix(&keeper.pubkey(), lock, dev.pubkey(), pa)], &keeper, &[]).await;
    println!("close with 1 unit of pending reward: {r:?}");
    assert!(r.is_err());
}

/// A stranger's DLMM limit orders inside the lock's bins (bids in the SOL wall, asks in
/// the coin wall) don't block reshape, claim, unlock-remove or close.
#[tokio::test]
async fn a4_limit_orders_in_lock_bins() {
    let mut env = setup().await;
    let dev = env.dev.insecure_clone(); // the stranger is the dev's own wallet (it has tokens)
    let keeper = env.keeper.insecure_clone();
    let (lock, pb, pa, a) = locked(&mut env, 14, 1).await;
    let lo = |is_ask: bool, bins: Vec<(i32, u64)>, order: Pubkey| -> Instruction {
        let (reserve, mint, user) = if is_ask { (RESERVE_X, MINT_X, env.dev_x) } else { (RESERVE_Y, mint_y(), env.dev_y) };
        let mut metas = dlmm::client::accounts::PlaceLimitOrder {
            lb_pair: LB_PAIR,
            bin_array_bitmap_extension: None,
            reserve,
            token_mint: mint,
            limit_order: order,
            payer: dev.pubkey(),
            owner: dev.pubkey(),
            user_token: user,
            sender: dev.pubkey(),
            token_program: spl_token::id(),
            system_program: solana_sdk::system_program::id(),
            event_authority: event_authority(),
            program: dlmm::ID,
        }
        .to_account_metas(None);
        metas.extend(bin_arrays());
        Instruction {
            program_id: dlmm::ID,
            accounts: metas,
            data: dlmm::client::args::PlaceLimitOrder {
                params: dlmm::types::PlaceLimitOrderParams {
                    is_ask_side: is_ask,
                    padding: [0u8; 16],
                    relative_bin: None,
                    bins: bins.into_iter().map(|(id, amount)| dlmm::types::BinLimitOrderAmount { id, amount }).collect(),
                },
                remaining_accounts_info: dlmm::types::RemainingAccountsInfo { slices: vec![] },
            }
            .data(),
        }
    };
    let (o1, o2, o3) = (Keypair::new(), Keypair::new(), Keypair::new());
    // which parameter shapes does this DLMM build accept at all?
    for (i, (ask, bins)) in [(false, vec![(a - 5, 1_000_000u64)]), (false, vec![(a - 1, 1_000_000)]), (true, vec![(a + 1, 1_000_000)]),
        (true, vec![(a + 5, 1_000_000)]), (false, vec![(a, 1_000_000)]), (true, vec![(a, 1_000_000)])].into_iter().enumerate() {
        let o = Keypair::new();
        let r = send(&mut env.ctx, &[lo(ask, bins.clone(), o.pubkey())], &dev, &[&o]).await;
        println!("LO probe {i} ask={ask} bins={bins:?}: {r:?}");
    }
    let r1 = send(&mut env.ctx, &[lo(false, vec![(a - 20, LAMPORTS_PER_SOL / 10), (a - 5, LAMPORTS_PER_SOL / 10)], o1.pubkey())], &dev, &[&o1]).await;
    let r2 = send(&mut env.ctx, &[lo(true, vec![(a + 5, 1_000_000_000), (a + 20, 1_000_000_000)], o2.pubkey())], &dev, &[&o2]).await;
    // wrong-side order: an ask below the price
    let r3 = send(&mut env.ctx, &[lo(true, vec![(a - 3, 1_000_000_000)], o3.pubkey())], &dev, &[&o3]).await;
    println!("bid LO in SOL wall: {r1:?}\nask LO in coin wall: {r2:?}\nask LO below price: {r3:?}");
    // reshapes through the LO bins
    send(&mut env.ctx, &[reshape_ix(&keeper.pubkey(), lock, &[pb, pa],
        vec![rm(0, a - 10, a - 1, 10_000)], vec![ad(0, 0, Y, a, a - 30, a - 11)])], &keeper, &[]).await.unwrap();
    send(&mut env.ctx, &[reshape_ix(&keeper.pubkey(), lock, &[pb, pa],
        vec![rm(1, a + 1, a + 10, 10_000)], vec![ad(1, X, 0, a, a + 11, a + 30)])], &keeper, &[]).await.unwrap();
    // trade through them both ways
    send(&mut env.ctx, &[spl_token::instruction::transfer(&spl_token::id(), &env.dev_y, &RESERVE_Y, &dev.pubkey(), &[], 5 * LAMPORTS_PER_SOL).unwrap()], &dev, &[]).await.unwrap();
    send(&mut env.ctx, &[dlmm_swap(&dev.pubkey(), env.dev_y, env.dev_x, 3 * LAMPORTS_PER_SOL)], &dev, &[]).await.unwrap();
    let a1 = active_id(&mut env.ctx).await;
    let mut sum_y = 0u128;
    for id in -70..70 { sum_y += bin(&mut env.ctx, id).await.amount_y as u128; }
    println!("reserve_y {} vs bins' y {sum_y}", balance(&mut env.ctx, RESERVE_Y).await);
    send(&mut env.ctx, &[system_instruction::transfer(&dev.pubkey(), &env.dev_y, 30 * LAMPORTS_PER_SOL),
        spl_token::instruction::sync_native(&spl_token::id(), &env.dev_y).unwrap(),
        spl_token::instruction::transfer(&spl_token::id(), &env.dev_y, &RESERVE_Y, &dev.pubkey(), &[], 30 * LAMPORTS_PER_SOL).unwrap()], &dev, &[]).await.unwrap();
    let rs = send(&mut env.ctx, &[dlmm_swap(&dev.pubkey(), env.dev_x, env.dev_y, 2_000_000_000)], &dev, &[]).await;
    println!("sell back: {rs:?}");
    rs.unwrap();
    let a2 = active_id(&mut env.ctx).await;
    println!("price {a} -> {a1} -> {a2}");
    // unlock: everything comes back, positions close
    let unlock = lock_state(&mut env.ctx, lock).await.unlock_at;
    set_time(&mut env.ctx, unlock).await;
    for (p, lo_, hi) in [(pb, a - 30, a - 1), (pa, a + 1, a + 30)] {
        send(&mut env.ctx, &[remove_ix(&dev.pubkey(), lock, p, lo_, hi)], &dev, &[]).await.unwrap();
        send(&mut env.ctx, &[claim_ix(lock, p, env.dev_x, env.dev_y, lo_, hi)], &dev, &[]).await.unwrap();
        send(&mut env.ctx, &[close_ix(&keeper.pubkey(), lock, dev.pubkey(), p)], &keeper, &[]).await.unwrap();
    }
}

/// Same position twice, overlapping removes, partial bps removes, a remove range far
/// wider than the position: flows are measured, so nothing is double counted and the
/// worst-case placement only gets stricter.
#[tokio::test]
async fn a5_duplicate_and_overlapping_removes() {
    let mut env = setup().await;
    let keeper = env.keeper.insecure_clone();
    let (lock, pb, pa, a) = locked(&mut env, 15, 30).await;
    let k = keeper.pubkey();
    // pb passed twice; the second remove of the same range returns ~nothing
    let r = send(&mut env.ctx, &[reshape_ix(&k, lock, &[pb, pb, pa],
        vec![rm(0, a - 10, a - 1, 10_000), rm(1, a - 10, a - 1, 10_000)],
        vec![ad(0, 0, 2 * Y, a, a - 30, a - 11)])], &keeper, &[]).await;
    println!("same position twice: {r:?}");
    r.unwrap();
    // double-count attempt: if both removes were credited, 2x SOL could be re-added higher
    err_has(send(&mut env.ctx, &[reshape_ix(&k, lock, &[pb, pb, pa],
        vec![rm(0, a - 30, a - 11, 5_000), rm(1, a - 30, a - 11, 5_000)],
        vec![ad(0, 0, Y, a, a - 30, a - 21), ad(0, 0, Y, a, a - 10, a - 1)])], &keeper, &[]).await, SOL_UP);
    // remove range wider than the position: credited at the far end, so the SOL can't be
    // re-added inside the position anymore (stricter, never looser)
    let r = send(&mut env.ctx, &[reshape_ix(&k, lock, &[pb, pa],
        vec![rm(0, a - 60, a + 60, 10_000)], vec![ad(0, 0, 2 * Y, a, a - 30, a - 1)])], &keeper, &[]).await;
    println!("wide remove, re-add inside: {r:?}");
    assert!(r.is_err());
}

/// Rounding: many partial (1 bps) removes + re-adds. Measures what the vault loses to
/// DLMM rounding per reshape (idle + withdrawable amounts, no trades in between).
#[tokio::test]
async fn a6_partial_remove_rounding_grind() {
    let mut env = setup().await;
    let keeper = env.keeper.insecure_clone();
    let (lock, pb, pa, a) = locked(&mut env, 16, 30).await;
    let total = |v: (u64, u64), px: (u128, u128), py: (u128, u128)| (v.0 as u128 + px.0 + py.0, v.1 as u128 + px.1 + py.1);
    let t0 = total(vaults(&mut env.ctx, lock).await, pos_amounts(&mut env.ctx, pa).await, pos_amounts(&mut env.ctx, pb).await);
    let rounds = 40;
    let per_tx = 2;
    for _ in 0..rounds {
        let mut ixs = vec![];
        for _ in 0..per_tx {
            ixs.push(reshape_ix(&keeper.pubkey(), lock, &[pb, pa],
                vec![rm(0, a - 30, a - 1, 1), rm(1, a + 1, a + 30, 1)],
                vec![ad(0, 0, u64::MAX / 4, a, a - 30, a - 30), ad(1, u64::MAX / 4, 0, a, a + 30, a + 30)]));
        }
        send(&mut env.ctx, &ixs, &keeper, &[]).await.unwrap();
    }
    let t1 = total(vaults(&mut env.ctx, lock).await, pos_amounts(&mut env.ctx, pa).await, pos_amounts(&mut env.ctx, pb).await);
    let n = (rounds * per_tx) as u128;
    println!("vault value (idle + withdrawable) {t0:?} -> {t1:?}: lost {} coin units, {} lamports over {n} reshapes",
        t0.0 - t1.0, t0.1 - t1.1);
    let (vx, vy) = vaults(&mut env.ctx, lock).await;
    println!("idle now {vx} / {vy}");
}

/// Can a stranger inflate a bin's value per share (the classic first-depositor/donation
/// attack) so that a reshape add into that bin mints too few shares? Measures whether a
/// lopsided add into the active bin (composition fee) compounds into the bin.
#[tokio::test]
async fn a7_composition_fee_compounding_probe() {
    let mut env = setup().await;
    let dev = env.dev.insecure_clone();
    let a = active_id(&mut env.ctx).await;
    let b0 = bin(&mut env.ctx, a).await;
    let p = Keypair::new();
    let init = Instruction {
        program_id: dlmm::ID,
        accounts: dlmm::client::accounts::InitializePosition {
            payer: dev.pubkey(), position: p.pubkey(), lb_pair: LB_PAIR, owner: dev.pubkey(),
            system_program: solana_sdk::system_program::id(), rent: solana_sdk::sysvar::rent::id(),
            event_authority: event_authority(), program: dlmm::ID,
        }.to_account_metas(None),
        data: dlmm::client::args::InitializePosition { lower_bin_id: a, width: 1 }.data(),
    };
    let mut metas = dlmm::client::accounts::AddLiquidityByStrategy2 {
        position: p.pubkey(), lb_pair: LB_PAIR, bin_array_bitmap_extension: None,
        user_token_x: env.dev_x, user_token_y: env.dev_y, reserve_x: RESERVE_X, reserve_y: RESERVE_Y,
        token_x_mint: MINT_X, token_y_mint: mint_y(), sender: dev.pubkey(),
        token_x_program: spl_token::id(), token_y_program: spl_token::id(),
        event_authority: event_authority(), program: dlmm::ID,
    }.to_account_metas(None);
    metas.extend(bin_arrays());
    let addi = Instruction {
        program_id: dlmm::ID,
        accounts: metas,
        data: dlmm::client::args::AddLiquidityByStrategy2 {
            liquidity_parameter: full(params(0, LAMPORTS_PER_SOL, a, a, a)),
            remaining_accounts_info: dlmm::types::RemainingAccountsInfo { slices: vec![] },
        }.data(),
    };
    let y0 = balance(&mut env.ctx, env.dev_y).await;
    send(&mut env.ctx, &[init, addi], &dev, &[&p]).await.unwrap();
    let paid = y0 - balance(&mut env.ctx, env.dev_y).await;
    let b1 = bin(&mut env.ctx, a).await;
    let val = |b: &dlmm::types::Bin| (b.amount_x as u128) * b.price + ((b.amount_y as u128) << 64);
    let ps = |b: &dlmm::types::Bin| val(b) as f64 / b.liquidity_supply as f64;
    let pos = position(&mut env.ctx, p.pubkey()).await;
    let fee_pending: u64 = pos.fee_infos.iter().map(|f| f.fee_y_pending + f.fee_x_pending).sum();
    println!("active bin {a}: x {} y {} supply {} -> x {} y {} supply {}", b0.amount_x, b0.amount_y, b0.liquidity_supply, b1.amount_x, b1.amount_y, b1.liquidity_supply);
    println!("value per share {} -> {} (ratio {:.9}); paid {paid}; fee_per_token y {} -> {}; my pending {fee_pending}",
        ps(&b0), ps(&b1), ps(&b1) / ps(&b0), b0.fee_amount_y_per_token_stored, b1.fee_amount_y_per_token_stored);
    let mine = pos.liquidity_shares[0];
    let my_value = (val(&b1) * 0 + 0) as f64; let _ = my_value;
    println!("my shares {mine} worth {} lamports-equivalent of liquidity", (mine as f64 * ps(&b1)) / 2f64.powi(64));
}

// ---------------------------------------------------------------- C-1: bin share inflation

fn own_add(t: (Pubkey, Pubkey), owner: &Pubkey, position: Pubkey, x: u64, y: u64, active: i32, lo: i32, hi: i32) -> Instruction {
    let mut metas = dlmm::client::accounts::AddLiquidityByStrategy2 {
        position, lb_pair: LB_PAIR, bin_array_bitmap_extension: None,
        user_token_x: t.0, user_token_y: t.1, reserve_x: RESERVE_X, reserve_y: RESERVE_Y,
        token_x_mint: MINT_X, token_y_mint: mint_y(), sender: *owner,
        token_x_program: spl_token::id(), token_y_program: spl_token::id(),
        event_authority: event_authority(), program: dlmm::ID,
    }.to_account_metas(None);
    metas.extend(bin_arrays());
    Instruction {
        program_id: dlmm::ID,
        accounts: metas,
        data: dlmm::client::args::AddLiquidityByStrategy2 {
            liquidity_parameter: full(params(x, y, active, lo, hi)),
            remaining_accounts_info: dlmm::types::RemainingAccountsInfo { slices: vec![] },
        }.data(),
    }
}

fn own_remove(t: (Pubkey, Pubkey), owner: &Pubkey, position: Pubkey, lo: i32, hi: i32, bps: u16) -> Instruction {
    let mut metas = dlmm::client::accounts::RemoveLiquidityByRange2 {
        position, lb_pair: LB_PAIR, bin_array_bitmap_extension: None,
        user_token_x: t.0, user_token_y: t.1, reserve_x: RESERVE_X, reserve_y: RESERVE_Y,
        token_x_mint: MINT_X, token_y_mint: mint_y(), sender: *owner,
        token_x_program: spl_token::id(), token_y_program: spl_token::id(),
        memo_program: morph_lock::MEMO_ID, event_authority: event_authority(), program: dlmm::ID,
    }.to_account_metas(None);
    metas.extend(bin_arrays());
    Instruction {
        program_id: dlmm::ID,
        accounts: metas,
        data: dlmm::client::args::RemoveLiquidityByRange2 {
            from_bin_id: lo, to_bin_id: hi, bps_to_remove: bps,
            remaining_accounts_info: dlmm::types::RemainingAccountsInfo { slices: vec![] },
        }.data(),
    }
}

fn own_position(owner: &Pubkey, position: Pubkey, lower: i32, width: i32) -> Instruction {
    Instruction {
        program_id: dlmm::ID,
        accounts: dlmm::client::accounts::InitializePosition {
            payer: *owner, position, lb_pair: LB_PAIR, owner: *owner,
            system_program: solana_sdk::system_program::id(), rent: solana_sdk::sysvar::rent::id(),
            event_authority: event_authority(), program: dlmm::ID,
        }.to_account_metas(None),
        data: dlmm::client::args::InitializePosition { lower_bin_id: lower, width }.data(),
    }
}

/// Share-price inflation probe. The flow check counts TOKENS that leave the vault, not the
/// SHARES the vault gets back, so a bin whose value per share was inflated would make a
/// reshape add mint too few shares (the classic first-depositor attack). The keeper tries
/// it with DLMM's own rounding on an empty bin under the wall: 1-lamport deposit, then
/// zero-output partial removes to shrink the supply. DLMM's minimum bin liquidity
/// (6068 InvalidMinimumLiquidity, ~1e6 share units) stops the shrink, so one share stays
/// worth ~1e-6 lamport and the vault loses nothing measurable. Bound: loss per add per bin
/// < bin value / 1e6 (only composition-fee donations in the active bin raise value per share).
#[tokio::test]
async fn a8_share_inflation_bounded_by_dlmm_min_liquidity() {
    let mut env = setup().await;
    let dev = env.dev.insecure_clone(); // attacker: dev and keeper at once
    let t = (env.dev_x, env.dev_y);
    // more wrapped SOL for the attacker's working capital
    send(&mut env.ctx, &[system_instruction::transfer(&dev.pubkey(), &env.dev_y, 60 * LAMPORTS_PER_SOL),
        spl_token::instruction::sync_native(&spl_token::id(), &env.dev_y).unwrap()], &dev, &[]).await.unwrap();
    let ix = create_ix(&env, 21, morph_lock::PERMANENT, dev.pubkey(), X, Y);
    send(&mut env.ctx, &[ix], &dev, &[]).await.unwrap();
    let lock = lock_pda(&dev.pubkey(), 21);
    let a = active_id(&mut env.ctx).await;
    let (pb, pa) = (Keypair::new(), Keypair::new());
    send(&mut env.ctx, &[open_ix(&dev.pubkey(), lock, pb.pubkey(), a - 30, 30)], &dev, &[&pb]).await.unwrap();
    send(&mut env.ctx, &[open_ix(&dev.pubkey(), lock, pa.pubkey(), a + 1, 30)], &dev, &[&pa]).await.unwrap();
    send(&mut env.ctx, &[add_ix(&dev.pubkey(), lock, pb.pubkey(), 0, Y, a, a - 30, a - 1)], &dev, &[]).await.unwrap();
    send(&mut env.ctx, &[add_ix(&dev.pubkey(), lock, pa.pubkey(), X, 0, a, a + 1, a + 30)], &dev, &[]).await.unwrap();
    send(&mut env.ctx, &[seal_ix(&dev.pubkey(), lock)], &dev, &[]).await.unwrap();
    let (pb, pa) = (pb.pubkey(), pa.pubkey());
    let vault_y0 = pos_amounts(&mut env.ctx, pb).await.1 + vaults(&mut env.ctx, lock).await.1 as u128;

    // an empty bin under the wall, inside the depth band
    let mut b = a - 31;
    while bin(&mut env.ctx, b).await.liquidity_supply != 0 { b -= 1; }
    println!("active {a}, lock SOL wall {}..{}, target empty bin {b}", a - 30, a - 1);

    // --- inflate (attacker's own DLMM position, ordinary DLMM instructions only)
    let q = Keypair::new();
    let y_start = balance(&mut env.ctx, env.dev_y).await;
    send(&mut env.ctx, &[own_position(&dev.pubkey(), q.pubkey(), b, 1), own_add(t, &dev.pubkey(), q.pubkey(), 0, 1, a, b, b)], &dev, &[&q]).await.unwrap();
    let show = |tag: &str, bn: &dlmm::types::Bin| println!("  {tag}: y {} supply {}", bn.amount_y, bn.liquidity_supply);
    show("1 lamport in", &bin(&mut env.ctx, b).await);
    for _ in 0..8 {
        if bin(&mut env.ctx, b).await.liquidity_supply <= 1 { break; }
        let r = send(&mut env.ctx, &[own_remove(t, &dev.pubkey(), q.pubkey(), b, b, 9_999)], &dev, &[]).await;
        show(&format!("remove 99.99% ({})", if r.is_ok() { "ok" } else { "refused" }), &bin(&mut env.ctx, b).await);
        if r.is_err() { println!("{r:?}"); break; }
    }
    // bracket DLMM's minimum bin liquidity
    for bps in [9_000u16, 5_000, 2_000, 1_000, 500] {
        let before = bin(&mut env.ctx, b).await.liquidity_supply;
        let r = send(&mut env.ctx, &[own_remove(t, &dev.pubkey(), q.pubkey(), b, b, bps)], &dev, &[]).await;
        let after = bin(&mut env.ctx, b).await.liquidity_supply;
        println!("  remove {bps} bps from supply {before}: {} -> supply {after}", if r.is_ok() { "ok" } else { "refused" });
    }
    let pair = env.ctx.banks_client.get_account(LB_PAIR).await.unwrap().unwrap();
    let lp: dlmm::accounts::LbPair = pod(&pair.data);
    println!("pool: bin_step {} base_factor {} base_fee_power {} variable_fee_control {} max_vol_acc {} protocol_share {}",
        lp.bin_step, lp.parameters.base_factor, lp.parameters.base_fee_power_factor, lp.parameters.variable_fee_control,
        lp.parameters.max_volatility_accumulator, lp.parameters.protocol_share);
    let target = Y / 2; // one vault share must cost more than half the vault's SOL
    let mut rounds = 0;
    loop {
        let bn = bin(&mut env.ctx, b).await;
        if bn.liquidity_supply != 1 { show("supply not 1, stop", &bn); break; }
        if bn.amount_y as u64 > target { break; }
        let v = bn.amount_y as u64;
        send(&mut env.ctx, &[own_add(t, &dev.pubkey(), q.pubkey(), 0, 2 * v - 1, a, b, b),
            own_remove(t, &dev.pubkey(), q.pubkey(), b, b, 5_000)], &dev, &[]).await.unwrap();
        rounds += 1;
    }
    let bn = bin(&mut env.ctx, b).await;
    println!("after {rounds} x1.5 rounds: bin holds {} lamports over {} share units (DLMM refuses a smaller supply)", bn.amount_y, bn.liquidity_supply);
    // the attacker adds more shares at the inflated price (no loss to itself)
    let v = bn.amount_y as u64;
    send(&mut env.ctx, &[own_add(t, &dev.pubkey(), q.pubkey(), 0, 3 * v, a, b, b)], &dev, &[]).await.unwrap();
    show("attacker holds", &bin(&mut env.ctx, b).await);

    // --- the reshape: all the vault's SOL down into bin b (SOL only moved down: allowed)
    let pc = Keypair::new();
    send(&mut env.ctx, &[open_ix(&dev.pubkey(), lock, pc.pubkey(), b, 1)], &dev, &[&pc]).await.unwrap();
    let pc = pc.pubkey();
    send(&mut env.ctx, &[reshape_ix(&dev.pubkey(), lock, &[pb, pa, pc],
        vec![rm(0, a - 30, a - 1, 10_000)], vec![ad(2, 0, 10 * Y, a, b, b)])], &dev, &[]).await.unwrap();
    let bn = bin(&mut env.ctx, b).await;
    let vault_shares = position(&mut env.ctx, pc).await.liquidity_shares[0];
    show("after reshape", &bn);
    let vault_y1 = pos_amounts(&mut env.ctx, pc).await.1 + pos_amounts(&mut env.ctx, pb).await.1 + vaults(&mut env.ctx, lock).await.1 as u128;
    println!("vault got {vault_shares} share(s); vault SOL {vault_y0} -> {vault_y1}");

    // --- the attacker takes its shares out
    send(&mut env.ctx, &[own_remove(t, &dev.pubkey(), q.pubkey(), b, b, 10_000)], &dev, &[]).await.unwrap();
    let y_end = balance(&mut env.ctx, env.dev_y).await;
    println!("attacker SOL {y_start} -> {y_end}: profit {} lamports", y_end as i128 - y_start as i128);
    assert!(vault_y0 - vault_y1 <= 30, "the vault lost only DLMM rounding");
    assert!(y_end <= y_start, "no attacker profit");
}

/// Control for a4: the same buy then sell, with no limit orders in the pool.
#[tokio::test]
async fn a4b_sell_back_without_limit_orders() {
    let mut env = setup().await;
    let dev = env.dev.insecure_clone();
    let (_lock, _pb, _pa, a) = locked(&mut env, 24, 1).await;
    send(&mut env.ctx, &[spl_token::instruction::transfer(&spl_token::id(), &env.dev_y, &RESERVE_Y, &dev.pubkey(), &[], 5 * LAMPORTS_PER_SOL).unwrap()], &dev, &[]).await.unwrap();
    send(&mut env.ctx, &[dlmm_swap(&dev.pubkey(), env.dev_y, env.dev_x, 3 * LAMPORTS_PER_SOL)], &dev, &[]).await.unwrap();
    let a1 = active_id(&mut env.ctx).await;
    let (x0, y0) = (balance(&mut env.ctx, env.dev_x).await, balance(&mut env.ctx, env.dev_y).await);
    let rs = send(&mut env.ctx, &[dlmm_swap(&dev.pubkey(), env.dev_x, env.dev_y, 2_000_000_000)], &dev, &[]).await;
    let (x1, y1) = (balance(&mut env.ctx, env.dev_x).await, balance(&mut env.ctx, env.dev_y).await);
    println!("control: price {a} -> {a1} -> {}; sell back {rs:?}; coin {x0}->{x1} sol {y0}->{y1}", active_id(&mut env.ctx).await);
}


/// M: the depth band (the stated griefing limit) follows the active bin, which the dev
/// moves almost for free by trading through the vault's own liquidity (the swap fees on
/// the vault's positions go to the dev). Dump into the SOL wall, push the rest of the
/// wall a band lower, buy back: the vault's bids now sit beyond the band of the real price.
/// Repeat k times: 4^k lower. No value is taken from the vault (the ratchet holds), but the
/// locked liquidity stops being usable liquidity.
#[tokio::test]
async fn a9_depth_band_bypassed_by_round_trip() {
    let mut env = setup().await;
    let dev = env.dev.insecure_clone(); // dev == keeper
    send(&mut env.ctx, &[system_instruction::transfer(&dev.pubkey(), &env.dev_y, 30 * LAMPORTS_PER_SOL),
        spl_token::instruction::sync_native(&spl_token::id(), &env.dev_y).unwrap()], &dev, &[]).await.unwrap();
    clear_snapshot_limit_orders(&mut env.ctx).await;
    // the snapshot's reserve holds less SOL than its bins promise; top it up so sells settle
    send(&mut env.ctx, &[spl_token::instruction::transfer(&spl_token::id(), &env.dev_y, &RESERVE_Y, &dev.pubkey(), &[], 20 * LAMPORTS_PER_SOL).unwrap()], &dev, &[]).await.unwrap();
    let ix = create_ix(&env, 41, 30, dev.pubkey(), X, Y);
    send(&mut env.ctx, &[ix], &dev, &[]).await.unwrap();
    let lock = lock_pda(&dev.pubkey(), 41);
    let a = active_id(&mut env.ctx).await;
    let (pb, pa) = (Keypair::new(), Keypair::new());
    send(&mut env.ctx, &[open_ix(&dev.pubkey(), lock, pb.pubkey(), a - 30, 30)], &dev, &[&pb]).await.unwrap();
    send(&mut env.ctx, &[open_ix(&dev.pubkey(), lock, pa.pubkey(), a + 1, 30)], &dev, &[&pa]).await.unwrap();
    send(&mut env.ctx, &[add_ix(&dev.pubkey(), lock, pb.pubkey(), 0, Y, a, a - 30, a - 1)], &dev, &[]).await.unwrap();
    send(&mut env.ctx, &[add_ix(&dev.pubkey(), lock, pa.pubkey(), X, 0, a, a + 1, a + 30)], &dev, &[]).await.unwrap();
    send(&mut env.ctx, &[seal_ix(&dev.pubkey(), lock)], &dev, &[]).await.unwrap();
    let (pb, pa) = (pb.pubkey(), pa.pubkey());
    let step = 250u16;
    let band = morph_lock::depth_band_bins(step) as i32;
    let wealth = |x: u64, y: u64, px: f64| y as f64 + x as f64 * px;
    let px0 = 1.5e-3 * 1e9 / 1e6; // lamports per raw coin near bin a (from the control trade)
    let (dx0, dy0) = (balance(&mut env.ctx, env.dev_x).await, balance(&mut env.ctx, env.dev_y).await);
    let (vx0, vy0) = vaults(&mut env.ctx, lock).await;
    let v0 = { let (x, _) = pos_amounts(&mut env.ctx, pa).await; let (_, y) = pos_amounts(&mut env.ctx, pb).await; (x + vx0 as u128, y + vy0 as u128) };

    // 1. dump into the lock's SOL wall until the price sits half way down it
    let mut guard = 0;
    while active_id(&mut env.ctx).await > a - 16 && guard < 200 {
        let y0 = balance(&mut env.ctx, env.dev_y).await;
        send(&mut env.ctx, &[dlmm_sell(&dev.pubkey(), env.dev_x, env.dev_y, 100_000_000)], &dev, &[]).await.unwrap();
        if guard < 3 || std::env::var("DBG").is_ok() {
            let act = active_id(&mut env.ctx).await;
            let (b0, b1) = (bin(&mut env.ctx, act).await, bin(&mut env.ctx, act - 1).await);
            println!("sell: got {} lamports, active {act} (x {} y {} open LO {}), below (x {} y {})", balance(&mut env.ctx, env.dev_y).await - y0, b0.amount_x, b0.amount_y, b0.open_order_amount, b1.amount_x, b1.amount_y);
        }
        guard += 1;
    }
    let low = active_id(&mut env.ctx).await;
    // 2. push the untouched lower half of the wall a full band under the dumped price
    let pc = Keypair::new();
    let top = low - 1 - band + 10; // 10 bins whose top is still inside the band of `low`
    send(&mut env.ctx, &[open_ix(&dev.pubkey(), lock, pc.pubkey(), top - 9, 10)], &dev, &[&pc]).await.unwrap();
    let pc = pc.pubkey();
    // fixed (SOL floor anchored at the highest price seen): refused
    let r = send(&mut env.ctx, &[reshape_ix(&dev.pubkey(), lock, &[pb, pa, pc],
        vec![rm(0, a - 30, low - 1, 10_000)], vec![ad(2, 0, 10 * Y, low, top - 9, top)])], &dev, &[]).await;
    assert!(format!("{r:?}").contains("Custom(6021)"), "round-trip band bypass must be refused with TooFar: {r:?}");
    if true { return; }
    // 3. buy back to where the price started
    guard = 0;
    while active_id(&mut env.ctx).await < a && guard < 200 {
        send(&mut env.ctx, &[dlmm_swap(&dev.pubkey(), env.dev_y, env.dev_x, 100_000_000)], &dev, &[]).await.unwrap();
        guard += 1;
    }
    let back = active_id(&mut env.ctx).await;
    for (p, lo, hi) in [(pb, a - 30, a - 1), (pa, a + 1, a + 30), (pc, top - 9, top)] {
        send(&mut env.ctx, &[claim_ix(lock, p, env.dev_x, env.dev_y, lo, hi)], &dev, &[]).await.unwrap();
    }
    let (dx1, dy1) = (balance(&mut env.ctx, env.dev_x).await, balance(&mut env.ctx, env.dev_y).await);
    let (vx1, vy1) = vaults(&mut env.ctx, lock).await;
    let v1 = { let (x, _) = pos_amounts(&mut env.ctx, pa).await; let (_, y1) = pos_amounts(&mut env.ctx, pb).await; let (_, y2) = pos_amounts(&mut env.ctx, pc).await; (x + vx1 as u128, y1 + y2 + vy1 as u128) };
    let deep = pos_amounts(&mut env.ctx, pc).await.1;
    println!("price {a} -> dumped to {low} -> back to {back}; band {band} bins (4x)");
    println!("vault SOL now in bins {}..{} ({} lamports), i.e. {} bins under the price: beyond the band floor {}",
        top - 9, top, deep, back - top, back - band);
    println!("vault coin/SOL {v0:?} -> {v1:?}");
    println!("dev round trip incl. fees claimed back: {:.0} lamports-equivalent",
        wealth(dx1, dy1, px0) - wealth(dx0, dy0, px0));
    assert!(back >= a && top < back - band, "vault SOL sits beyond the depth band of the restored price");
    // the same placement straight from the restored price is refused as TooFar
    err_has(send(&mut env.ctx, &[reshape_ix(&dev.pubkey(), lock, &[pb, pa, pc],
        vec![rm(0, a - 30, a - 1, 10_000)], vec![ad(2, 0, 10 * Y, back, top - 9, top)])], &dev, &[]).await, TOO_FAR);
}

/// Can a stranger close an empty lock position (close_position_if_empty) and take the rent?
#[tokio::test]
async fn a10_stranger_close_if_empty() {
    let mut env = setup().await;
    let dev = env.dev.insecure_clone();
    let (lock, _pb, _pa, a) = locked(&mut env, 42, 30).await;
    let pe = Keypair::new();
    send(&mut env.ctx, &[open_ix(&dev.pubkey(), lock, pe.pubkey(), a - 50, 5)], &dev, &[&pe]).await.unwrap();
    let stranger = Keypair::new();
    send(&mut env.ctx, &[system_instruction::transfer(&dev.pubkey(), &stranger.pubkey(), LAMPORTS_PER_SOL)], &dev, &[]).await.unwrap();
    let ix = Instruction {
        program_id: dlmm::ID,
        accounts: dlmm::client::accounts::ClosePositionIfEmpty {
            position: pe.pubkey(), sender: stranger.pubkey(), rent_receiver: stranger.pubkey(),
            event_authority: event_authority(), program: dlmm::ID,
        }.to_account_metas(None),
        data: dlmm::client::args::ClosePositionIfEmpty {}.data(),
    };
    let r = send(&mut env.ctx, &[ix], &stranger, &[]).await;
    println!("stranger close_position_if_empty on an empty lock position: {r:?}");
    assert!(r.is_err());
}

