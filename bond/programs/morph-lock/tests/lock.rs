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

// ---------------------------------------------------------------- tests

#[tokio::test]
async fn full_life_with_reshapes() {
    let mut env = setup().await;
    let dev = env.dev.insecure_clone();
    let keeper = env.keeper.insecure_clone();
    let (lock, pb, pa, a) = locked(&mut env, 1, 30).await;
    let pair = env.ctx.banks_client.get_account(LB_PAIR).await.unwrap().unwrap();
    let step = bytemuck::pod_read_unaligned::<dlmm::accounts::LbPair>(&pair.data[8..8 + std::mem::size_of::<dlmm::accounts::LbPair>()]).bin_step;
    println!("active bin {a}, bin step {step}, depth band {} bins", morph_lock::depth_band_bins(step));
    let (vx0, vy0) = vaults(&mut env.ctx, lock).await;

    // the keeper moves the top third of the SOL wall lower, inside the same position
    send(&mut env.ctx, &[reshape_ix(&keeper.pubkey(), lock, &[pb, pa],
        vec![rm(0, a - 10, a - 1, 10_000)],
        vec![ad(0, 0, Y, a, a - 30, a - 11)])], &keeper, &[]).await.unwrap();
    // and lifts the lowest third of the coin higher
    send(&mut env.ctx, &[reshape_ix(&keeper.pubkey(), lock, &[pb, pa],
        vec![rm(1, a + 1, a + 10, 10_000)],
        vec![ad(1, X, 0, a, a + 11, a + 30)])], &keeper, &[]).await.unwrap();
    let (vx1, vy1) = vaults(&mut env.ctx, lock).await;
    println!("vault idle before {vx0}/{vy0} after {vx1}/{vy1}");
    assert!(vy1 <= vy0 + 100 && vx1 <= vx0 + 100, "only rounding dust left idle");

    // the keeper opens a fresh position after placement and moves SOL into it, lower
    let pc = Keypair::new();
    send(&mut env.ctx, &[open_ix(&keeper.pubkey(), lock, pc.pubkey(), a - 40, 20)], &keeper, &[&pc]).await.unwrap();
    send(&mut env.ctx, &[reshape_ix(&keeper.pubkey(), lock, &[pb, pc.pubkey()],
        vec![rm(0, a - 30, a - 25, 10_000)],
        vec![ad(1, 0, Y, a, a - 40, a - 31)])], &keeper, &[]).await.unwrap();
    // two adds fed by one remove, both lower
    send(&mut env.ctx, &[reshape_ix(&keeper.pubkey(), lock, &[pb, pc.pubkey()],
        vec![rm(0, a - 24, a - 11, 10_000)],
        vec![ad(0, 0, Y / 20, a, a - 30, a - 25), ad(1, 0, Y, a, a - 38, a - 31)])], &keeper, &[]).await.unwrap();

    // still locked: nothing comes out
    err_has(send(&mut env.ctx, &[remove_ix(&dev.pubkey(), lock, pb, a - 40, a - 1)], &dev, &[]).await, STILL_LOCKED);
    err_has(send(&mut env.ctx, &[withdraw_ix(&dev.pubkey(), (env.dev_x, env.dev_y), lock, 1, 1)], &dev, &[]).await, STILL_LOCKED);

    // fees from trading go to the dev, and reshapes don't sweep them into the vault
    send(&mut env.ctx, &[spl_token::instruction::transfer(&spl_token::id(), &env.dev_y, &RESERVE_Y, &dev.pubkey(), &[], 4 * LAMPORTS_PER_SOL).unwrap()], &dev, &[]).await.unwrap();
    send(&mut env.ctx, &[dlmm_swap(&dev.pubkey(), env.dev_y, env.dev_x, 6 * LAMPORTS_PER_SOL)], &dev, &[]).await.unwrap();
    let a1 = active_id(&mut env.ctx).await;
    println!("buy moved {a} -> {a1}");
    assert!(a1 > a + 10, "buy ran into the lock's coin ({a} -> {a1})");
    // the buyer stopped inside the lock's coin bin at a1, which now holds SOL and coin;
    // the keeper splits it: the SOL goes down into the wall, the coin goes up
    let (_, y_before) = vaults(&mut env.ctx, lock).await;
    send(&mut env.ctx, &[reshape_ix(&keeper.pubkey(), lock, &[pb, pa],
        vec![rm(1, a1, a1, 10_000)],
        vec![ad(0, 0, 10 * LAMPORTS_PER_SOL, a1, a - 10, a - 1), ad(1, X, 0, a1, a1 + 1, a + 30)])], &keeper, &[]).await.unwrap();
    let (_, y_after) = vaults(&mut env.ctx, lock).await;
    println!("split the active bin: SOL down, coin up; vault idle y {y_before} -> {y_after}");
    // reshapes don't sweep fees into the vault: they're still there, and anyone can claim them for the dev
    let fy = balance(&mut env.ctx, env.dev_y).await;
    send(&mut env.ctx, &[claim_ix(lock, pa, env.dev_x, env.dev_y, a + 1, a + 30)], &keeper, &[]).await.unwrap();
    assert!(balance(&mut env.ctx, env.dev_y).await > fy, "fees reached the dev after the reshape");

    // unlock: reshape stops, the dev takes everything back
    let unlock = lock_state(&mut env.ctx, lock).await.unlock_at;
    set_time(&mut env.ctx, unlock).await;
    let a2 = active_id(&mut env.ctx).await;
    err_has(send(&mut env.ctx, &[reshape_ix(&keeper.pubkey(), lock, &[pb],
        vec![rm(0, a - 10, a - 1, 10_000)], vec![ad(0, 0, Y, a2, a - 30, a - 11)])], &keeper, &[]).await, UNLOCKED);
    for (p, lo, hi) in [(pb, a - 30, a - 1), (pa, a + 1, a + 30), (pc.pubkey(), a - 40, a - 21)] {
        send(&mut env.ctx, &[remove_ix(&dev.pubkey(), lock, p, lo, hi)], &dev, &[]).await.unwrap();
        send(&mut env.ctx, &[claim_ix(lock, p, env.dev_x, env.dev_y, lo, hi)], &dev, &[]).await.unwrap();
        send(&mut env.ctx, &[close_ix(&keeper.pubkey(), lock, dev.pubkey(), p)], &keeper, &[]).await.unwrap();
    }
    let (vx, vy) = vaults(&mut env.ctx, lock).await;
    send(&mut env.ctx, &[withdraw_ix(&dev.pubkey(), (env.dev_x, env.dev_y), lock, vx, vy)], &dev, &[]).await.unwrap();
    assert_eq!(vaults(&mut env.ctx, lock).await, (0, 0));
    println!("withdrew {vx} coin + {vy} lamports");
}

/// The ratchet: SOL never moves up, the coin never moves down, in any split.
#[tokio::test]
async fn refuses_every_unsafe_reshape() {
    let mut env = setup().await;
    let dev = env.dev.insecure_clone();
    let keeper = env.keeper.insecure_clone();
    // extra idle SOL that was never placed
    let ix = create_ix(&env, 2, 30, keeper.pubkey(), X, 2 * Y);
    send(&mut env.ctx, &[ix], &dev, &[]).await.unwrap();
    let lock = lock_pda(&dev.pubkey(), 2);
    let a = active_id(&mut env.ctx).await;
    let (pb, pa, pc) = (Keypair::new(), Keypair::new(), Keypair::new());
    send(&mut env.ctx, &[open_ix(&dev.pubkey(), lock, pb.pubkey(), a - 30, 30)], &dev, &[&pb]).await.unwrap();
    send(&mut env.ctx, &[open_ix(&dev.pubkey(), lock, pa.pubkey(), a + 1, 30)], &dev, &[&pa]).await.unwrap();
    send(&mut env.ctx, &[open_ix(&dev.pubkey(), lock, pc.pubkey(), a - 10, 10)], &dev, &[&pc]).await.unwrap();
    send(&mut env.ctx, &[add_ix(&dev.pubkey(), lock, pb.pubkey(), 0, Y, a, a - 30, a - 1)], &dev, &[]).await.unwrap();
    send(&mut env.ctx, &[add_ix(&dev.pubkey(), lock, pa.pubkey(), X, 0, a, a + 1, a + 30)], &dev, &[]).await.unwrap();
    let (pb, pa, pc) = (pb.pubkey(), pa.pubkey(), pc.pubkey());
    let k = keeper.pubkey();
    let ps = [pb, pa, pc];
    let r = |rs, adds| reshape_ix(&k, lock, &ps, rs, adds);

    // before seal: no reshaping
    err_has(send(&mut env.ctx, &[r(vec![rm(0, a - 10, a - 1, 10_000)], vec![ad(0, 0, Y, a, a - 30, a - 11)])], &keeper, &[]).await, NOT_SEALED);
    send(&mut env.ctx, &[seal_ix(&dev.pubkey(), lock)], &dev, &[]).await.unwrap();
    let (vx0, vy0) = vaults(&mut env.ctx, lock).await;

    let cases: Vec<(&str, Vec<RemoveOp>, Vec<AddOp>, u32)> = vec![
        ("SOL straight up", vec![rm(0, a - 30, a - 21, 10_000)], vec![ad(0, 0, Y, a, a - 10, a - 1)], SOL_UP),
        ("SOL up into another position", vec![rm(0, a - 30, a - 21, 10_000)], vec![ad(2, 0, Y, a, a - 10, a - 1)], SOL_UP),
        ("SOL up, disguised by a small remove up top", vec![rm(0, a - 5, a - 1, 100), rm(0, a - 30, a - 21, 10_000)], vec![ad(2, 0, Y, a, a - 6, a - 1)], SOL_UP),
        ("SOL up by one bin (overlap)", vec![rm(0, a - 20, a - 11, 10_000)], vec![ad(0, 0, Y, a, a - 19, a - 10)], SOL_UP),
        ("idle SOL that was never placed", vec![], vec![ad(0, 0, LAMPORTS_PER_SOL, a, a - 30, a - 25)], BAD_OP),
        ("coin straight down", vec![rm(1, a + 21, a + 30, 10_000)], vec![ad(1, X, 0, a, a + 1, a + 10)], COIN_DOWN),
        ("coin down by one bin", vec![rm(1, a + 11, a + 20, 10_000)], vec![ad(1, X, 0, a, a + 10, a + 19)], COIN_DOWN),
        ("into the active bin", vec![rm(0, a - 10, a - 1, 10_000)], vec![ad(0, 0, Y, a, a - 30, a)], WRONG_SIDE),
        ("two sides in one add", vec![rm(0, a - 10, a - 1, 10_000)], vec![ad(0, X, Y, a, a - 30, a - 11)], WRONG_SIDE),
        ("removed and left idle", vec![rm(0, a - 10, a - 1, 10_000)], vec![], LEFT_IDLE),
        ("pushed uselessly far", vec![rm(0, a - 10, a - 1, 10_000)], vec![ad(0, 0, Y, a, a - 2_000, a - 1_990)], TOO_FAR),
        ("bad position index", vec![rm(7, a - 10, a - 1, 10_000)], vec![], BAD_OP),
        ("bad bin slice", vec![RemoveOp { bins: BinSlice { start: 1, len: 5 }, ..rm(0, a - 10, a - 1, 10_000) }], vec![], BAD_OP),
    ];
    for (why, rs, adds, code) in cases {
        let res = send(&mut env.ctx, &[r(rs, adds)], &keeper, &[]).await;
        assert!(format!("{res:?}").contains(&format!("Custom({code})")), "{why}: expected {code}, got {res:?}");
    }
    assert_eq!(vaults(&mut env.ctx, lock).await, (vx0, vy0), "every refusal left the vault untouched");

    // only the keeper or the dev
    let stranger = Keypair::new();
    send(&mut env.ctx, &[system_instruction::transfer(&dev.pubkey(), &stranger.pubkey(), LAMPORTS_PER_SOL)], &dev, &[]).await.unwrap();
    let good = || (vec![rm(0, a - 10, a - 1, 10_000)], vec![ad(0, 0, Y, a, a - 30, a - 11)]);
    let (g1, g2) = good();
    err_has(send(&mut env.ctx, &[reshape_ix(&stranger.pubkey(), lock, &ps, g1, g2)], &stranger, &[]).await, NOT_OPERATOR);
    let p = Keypair::new();
    err_has(send(&mut env.ctx, &[open_ix(&stranger.pubkey(), lock, p.pubkey(), a - 40, 10)], &stranger, &[&p]).await, NOT_OPERATOR);
    // the dev can, and can remove the keeper
    let (g1, g2) = good();
    send(&mut env.ctx, &[reshape_ix(&dev.pubkey(), lock, &ps, g1, g2)], &dev, &[]).await.unwrap();
    send(&mut env.ctx, &[keeper_ix(&dev.pubkey(), lock, Pubkey::default())], &dev, &[]).await.unwrap();
    let (g1, g2) = (vec![rm(0, a - 30, a - 1, 10_000)], vec![ad(0, 0, 2 * Y, a, a - 30, a - 1)]);
    err_has(send(&mut env.ctx, &[reshape_ix(&k, lock, &ps, g1, g2)], &keeper, &[]).await, NOT_OPERATOR);
    err_has(send(&mut env.ctx, &[keeper_ix(&k, lock, k)], &keeper, &[]).await, HAS_ONE);
    // placement stays closed after seal
    err_has(send(&mut env.ctx, &[add_ix(&dev.pubkey(), lock, pb, 0, 1, a, a - 30, a - 1)], &dev, &[]).await, SEALED);
}

/// Foreign positions, or lock positions someone tampered with, never take part.
#[tokio::test]
async fn refuses_foreign_or_odd_positions() {
    let mut env = setup().await;
    let dev = env.dev.insecure_clone();
    let keeper = env.keeper.insecure_clone();
    let (lock, pb, pa, a) = locked(&mut env, 3, 30).await;
    // a position the dev owns directly, with the lock set as its operator
    let p = Keypair::new();
    let init = Instruction {
        program_id: dlmm::ID,
        accounts: dlmm::client::accounts::InitializePosition {
            payer: dev.pubkey(), position: p.pubkey(), lb_pair: LB_PAIR, owner: dev.pubkey(),
            system_program: solana_sdk::system_program::id(), rent: solana_sdk::sysvar::rent::id(),
            event_authority: event_authority(), program: dlmm::ID,
        }.to_account_metas(None),
        data: dlmm::client::args::InitializePosition { lower_bin_id: a - 40, width: 20 }.data(),
    };
    let op = Instruction {
        program_id: dlmm::ID,
        accounts: dlmm::client::accounts::UpdatePositionOperator {
            position: p.pubkey(), owner: dev.pubkey(), event_authority: event_authority(), program: dlmm::ID,
        }.to_account_metas(None),
        data: dlmm::client::args::UpdatePositionOperator { operator: lock }.data(),
    };
    send(&mut env.ctx, &[init, op], &dev, &[&p]).await.unwrap();
    err_has(send(&mut env.ctx, &[reshape_ix(&keeper.pubkey(), lock, &[pb, p.pubkey()],
        vec![rm(0, a - 10, a - 1, 10_000)], vec![ad(1, 0, Y, a, a - 40, a - 31)])], &keeper, &[]).await, NOT_LOCK_POSITION);
    err_has(send(&mut env.ctx, &[reshape_ix(&keeper.pubkey(), lock, &[LB_PAIR],
        vec![], vec![])], &keeper, &[]).await, NOT_LOCK_POSITION);

    // a lock position whose operator / native lock / fee owner bytes aren't zero
    use std::mem::offset_of;
    use dlmm::accounts::PositionV2 as P;
    let orig = env.ctx.banks_client.get_account(pa).await.unwrap().unwrap();
    for (why, off) in [("operator", offset_of!(P, operator)), ("native lock", offset_of!(P, lock_release_point)), ("fee owner", offset_of!(P, fee_owner)), ("permissionless bits", offset_of!(P, permissionless_operation_bits))] {
        let mut acct = orig.clone();
        acct.data[8 + off] = 1;
        env.ctx.set_account(&pa, &acct.into());
        let res = send(&mut env.ctx, &[reshape_ix(&keeper.pubkey(), lock, &[pb, pa],
            vec![rm(1, a + 1, a + 10, 10_000)], vec![ad(1, X, 0, a, a + 11, a + 30)])], &keeper, &[]).await;
        assert!(format!("{res:?}").contains(&format!("Custom({NOT_LOCK_POSITION})")), "{why}: {res:?}");
    }
    env.ctx.set_account(&pa, &orig.into());
    // a position passed read-only is refused too
    let mut ix = reshape_ix(&keeper.pubkey(), lock, &[pb, pa], vec![rm(1, a + 1, a + 10, 10_000)], vec![ad(1, X, 0, a, a + 11, a + 30)]);
    let n = ix.accounts.len();
    ix.accounts[n - 3].is_writable = false;
    err_has(send(&mut env.ctx, &[ix], &keeper, &[]).await, NOT_LOCK_POSITION);
}

/// Review 3's attack, replayed against reshape: pump, reshape the vault's SOL up under the
/// pumped price, sell into it. And the mirror: dump, move the coin down, buy it cheap.
#[tokio::test]
async fn pump_or_dump_then_reshape_gains_nothing() {
    let mut env = setup().await;
    let dev = env.dev.insecure_clone(); // the attacker is the dev and the keeper at once
    let ix = create_ix(&env, 4, 30, dev.pubkey(), X, Y);
    send(&mut env.ctx, &[ix], &dev, &[]).await.unwrap();
    let lock = lock_pda(&dev.pubkey(), 4);
    let a = active_id(&mut env.ctx).await;
    let (pb, pa) = (Keypair::new(), Keypair::new());
    send(&mut env.ctx, &[open_ix(&dev.pubkey(), lock, pb.pubkey(), a - 30, 30)], &dev, &[&pb]).await.unwrap();
    send(&mut env.ctx, &[open_ix(&dev.pubkey(), lock, pa.pubkey(), a + 1, 30)], &dev, &[&pa]).await.unwrap();
    send(&mut env.ctx, &[add_ix(&dev.pubkey(), lock, pb.pubkey(), 0, Y, a, a - 30, a - 1)], &dev, &[]).await.unwrap();
    send(&mut env.ctx, &[add_ix(&dev.pubkey(), lock, pa.pubkey(), X, 0, a, a + 1, a + 30)], &dev, &[]).await.unwrap();
    send(&mut env.ctx, &[seal_ix(&dev.pubkey(), lock)], &dev, &[]).await.unwrap();
    let (pb, pa) = (pb.pubkey(), pa.pubkey());
    send(&mut env.ctx, &[spl_token::instruction::transfer(&spl_token::id(), &env.dev_y, &RESERVE_Y, &dev.pubkey(), &[], 5 * LAMPORTS_PER_SOL).unwrap()], &dev, &[]).await.unwrap();

    // pump, then try to lift the lock's SOL wall to just under the new price, in one tx
    let res = send(&mut env.ctx, &[
        dlmm_swap(&dev.pubkey(), env.dev_y, env.dev_x, LAMPORTS_PER_SOL / 2),
        reshape_ix(&dev.pubkey(), lock, &[pb, pa], vec![rm(0, a - 30, a - 1, 10_000)], vec![ad(1, 0, Y, a + 5, a + 1, a + 3)]),
    ], &dev, &[]).await;
    assert!(res.is_err(), "pump + SOL-up reshape refused");
    // the same over two transactions
    send(&mut env.ctx, &[dlmm_swap(&dev.pubkey(), env.dev_y, env.dev_x, 2 * LAMPORTS_PER_SOL)], &dev, &[]).await.unwrap();
    let a1 = active_id(&mut env.ctx).await;
    assert!(a1 > a, "pumped {a} -> {a1}");
    println!("pumped {a} -> {a1}");
    err_has(send(&mut env.ctx, &[reshape_ix(&dev.pubkey(), lock, &[pb, pa],
        vec![rm(0, a - 30, a - 1, 10_000)], vec![ad(1, 0, Y, a1, a1 - 1, a1 - 1)])], &dev, &[]).await, SOL_UP);

    // the mirror: bring the coin down to just over the (moved) price, to buy it back cheap
    err_has(send(&mut env.ctx, &[reshape_ix(&dev.pubkey(), lock, &[pb, pa],
        vec![rm(1, a + 20, a + 30, 10_000)], vec![ad(1, X, 0, a1, a1 + 1, a1 + 3)])], &dev, &[]).await, COIN_DOWN);
    assert_eq!(vaults(&mut env.ctx, lock).await.1 < LAMPORTS_PER_SOL / 100, true, "the lock's SOL never left the pool");
}

#[tokio::test]
async fn permanent_and_extend() {
    let mut env = setup().await;
    let dev = env.dev.insecure_clone();
    let keeper = env.keeper.insecure_clone();
    let (lock, pb, _pa, a) = locked(&mut env, 5, morph_lock::PERMANENT).await;
    assert_eq!(lock_state(&mut env.ctx, lock).await.unlock_at, i64::MAX);
    err_has(send(&mut env.ctx, &[extend_ix(&dev.pubkey(), lock, 3650)], &dev, &[]).await, CANNOT_SHORTEN);
    let t = now(&mut env.ctx).await;
    set_time(&mut env.ctx, t + 200 * 365 * DAY).await;
    err_has(send(&mut env.ctx, &[remove_ix(&dev.pubkey(), lock, pb, a - 30, a - 1)], &dev, &[]).await, STILL_LOCKED);
    err_has(send(&mut env.ctx, &[withdraw_ix(&dev.pubkey(), (env.dev_x, env.dev_y), lock, 1, 1)], &dev, &[]).await, STILL_LOCKED);
    // a permanent lock still evolves
    let a1 = active_id(&mut env.ctx).await;
    send(&mut env.ctx, &[reshape_ix(&keeper.pubkey(), lock, &[pb],
        vec![rm(0, a - 10, a - 1, 10_000)], vec![ad(0, 0, Y, a1, a - 30, a - 11)])], &keeper, &[]).await.unwrap();

    // a timed lock can be made permanent
    let ix = create_ix(&env, 6, 30, keeper.pubkey(), 1, 1);
    send(&mut env.ctx, &[ix], &dev, &[]).await.unwrap();
    let l6 = lock_pda(&dev.pubkey(), 6);
    send(&mut env.ctx, &[extend_ix(&dev.pubkey(), l6, 0)], &dev, &[]).await.unwrap();
    assert_eq!(lock_state(&mut env.ctx, l6).await.unlock_at, i64::MAX);
    let ix = create_ix(&env, 7, 3651, keeper.pubkey(), 1, 1);
    err_has(send(&mut env.ctx, &[ix], &dev, &[]).await, 6000);
}

/// Farm rewards (review L-1): anyone can claim them, they only reach the dev, and the
/// position can then be closed.
#[tokio::test]
async fn rewards_claim_to_the_dev_only() {
    let mut env = setup().await;
    let dev = env.dev.insecure_clone();
    let keeper = env.keeper.insecure_clone();
    let (lock, _pb, pa, a) = locked(&mut env, 14, 1).await;
    // give the pool a (finished) reward 0 in wrapped SOL, paid from a vault the pair controls
    let vault_kp = Keypair::new();
    let rent = env.ctx.banks_client.get_rent().await.unwrap().minimum_balance(165);
    send(&mut env.ctx, &[
        system_instruction::create_account(&dev.pubkey(), &vault_kp.pubkey(), rent, 165, &spl_token::id()),
        spl_token::instruction::initialize_account3(&spl_token::id(), &vault_kp.pubkey(), &mint_y(), &LB_PAIR).unwrap(),
        system_instruction::transfer(&dev.pubkey(), &vault_kp.pubkey(), LAMPORTS_PER_SOL),
        spl_token::instruction::sync_native(&spl_token::id(), &vault_kp.pubkey()).unwrap(),
    ], &dev, &[&vault_kp]).await.unwrap();
    let mut pair = env.ctx.banks_client.get_account(LB_PAIR).await.unwrap().unwrap();
    let size = std::mem::size_of::<dlmm::accounts::LbPair>();
    let mut lp: dlmm::accounts::LbPair = bytemuck::pod_read_unaligned(&pair.data[8..8 + size]);
    lp.reward_infos[0].mint = mint_y();
    lp.reward_infos[0].vault = vault_kp.pubkey();
    lp.reward_infos[0].funder = dev.pubkey();
    pair.data[8..8 + size].copy_from_slice(bytemuck::bytes_of(&lp));
    env.ctx.set_account(&LB_PAIR, &pair.into());
    // 5,000 lamports of reward pending on the lock's coin position
    use std::mem::offset_of;
    use dlmm::accounts::PositionV2 as P;
    let mut acct = env.ctx.banks_client.get_account(pa).await.unwrap().unwrap();
    let off = 8 + offset_of!(P, reward_infos) + offset_of!(dlmm::types::UserRewardInfo, reward_pendings);
    acct.data[off..off + 8].copy_from_slice(&5_000u64.to_le_bytes());
    env.ctx.set_account(&pa, &acct.into());

    let claim = |to: Pubkey| Instruction {
        program_id: morph_lock::ID,
        accounts: morph_lock::accounts::ClaimRewards {
            lock, position: pa, lb_pair: LB_PAIR, reward_vault: vault_kp.pubkey(), reward_mint: mint_y(), dev_reward: to,
            token_program: spl_token::id(), memo_program: morph_lock::MEMO_ID, event_authority: event_authority(), dlmm_program: dlmm::ID,
        }.to_account_metas(None).into_iter().chain(arrays_for(a + 1, a + 30)).collect(),
        data: morph_lock::instruction::ClaimRewards { reward_index: 0, min_bin_id: a + 1, max_bin_id: a + 30 }.data(),
    };
    // not to the keeper's own account
    let ky = ata(&keeper.pubkey(), &mint_y());
    send(&mut env.ctx, &[spl_associated_token_account::instruction::create_associated_token_account(&keeper.pubkey(), &keeper.pubkey(), &mint_y(), &spl_token::id())], &keeper, &[]).await.unwrap();
    err_has(send(&mut env.ctx, &[claim(ky)], &keeper, &[]).await, 2015);
    let y0 = balance(&mut env.ctx, env.dev_y).await;
    send(&mut env.ctx, &[claim(env.dev_y)], &keeper, &[]).await.unwrap();
    let got = balance(&mut env.ctx, env.dev_y).await - y0;
    println!("reward reached the dev: {got} lamports");
    assert!(got >= 5_000, "the pending reward reached the dev");
    // after unlock the position empties and closes (no reward left blocking it)
    let unlock = lock_state(&mut env.ctx, lock).await.unlock_at;
    set_time(&mut env.ctx, unlock).await;
    send(&mut env.ctx, &[remove_ix(&dev.pubkey(), lock, pa, a + 1, a + 30)], &dev, &[]).await.unwrap();
    send(&mut env.ctx, &[claim_ix(lock, pa, env.dev_x, env.dev_y, a + 1, a + 30)], &dev, &[]).await.unwrap();
    send(&mut env.ctx, &[claim(env.dev_y)], &dev, &[]).await.unwrap();
    send(&mut env.ctx, &[close_ix(&keeper.pubkey(), lock, dev.pubkey(), pa)], &keeper, &[]).await.unwrap();
}

// ---------------------------------------------------------------- the ratchet, alone

#[test]
fn depth_band() {
    use morph_lock::depth_band_bins as d;
    // 4x either way: bin step 100 -> ~139 bins (1.01^139 = 4.0), 250 -> ~56 (1.025^56 = 4.0)
    assert_eq!(d(100), 139);
    assert_eq!(d(250), 56);
    assert!(d(10_000) >= 1 && d(1) > 10_000);
}

#[test]
fn ratchet_rule() {
    use morph_lock::Book;
    let ok = |b: Book| b.check().is_ok();
    let y = |removed: Vec<(i32, u64)>, added: Vec<(i32, u64)>| Book { removed_y: removed, added_y: added, ..Default::default() };
    let x = |removed: Vec<(i32, u64)>, added: Vec<(i32, u64)>| Book { removed_x: removed, added_x: added, ..Default::default() };
    // SOL: added top bin must sit at or under removed bottom bin, cumulatively
    assert!(ok(y(vec![(-10, 100)], vec![(-10, 100)])));
    assert!(ok(y(vec![(-10, 100)], vec![(-20, 100)])));
    assert!(!ok(y(vec![(-10, 100)], vec![(-9, 100)])));
    assert!(!ok(y(vec![(-10, 100)], vec![(-20, 101)])));
    assert!(ok(y(vec![(-5, 50), (-10, 50)], vec![(-5, 50), (-12, 50)])));
    assert!(!ok(y(vec![(-5, 50), (-10, 50)], vec![(-5, 60), (-12, 40)])));
    assert!(!ok(y(vec![], vec![(-30, 1)])));
    // coin mirrors it
    assert!(ok(x(vec![(10, 100)], vec![(10, 100)])));
    assert!(ok(x(vec![(10, 100)], vec![(25, 100)])));
    assert!(!ok(x(vec![(10, 100)], vec![(9, 100)])));
    assert!(!ok(x(vec![(5, 50), (10, 50)], vec![(5, 60), (12, 40)])));
    // nothing left idle beyond dust
    assert!(!ok(y(vec![(-10, 1_000_000)], vec![(-20, 990_000)])));
    assert!(!ok(y(vec![(-10, 1_000_000)], vec![(-20, 998_000)])));
    assert!(ok(y(vec![(-10, 16)], vec![])));
    assert!(!ok(y(vec![(-10, 17)], vec![])));
    assert!(ok(Book { add_bins: 30, ..y(vec![(-10, 1_000_046)], vec![(-20, 1_000_000)]) }));
    assert!(!ok(Book { add_bins: 30, ..y(vec![(-10, 1_000_047)], vec![(-20, 1_000_000)]) }));
}

/// Random books: whenever check passes, the real SOL book (any spread inside each range)
/// only moved down and the coin only moved up.
#[test]
fn ratchet_holds_for_any_spread() {
    use morph_lock::Book;
    let mut seed = 0x9e3779b97f4a7c15u64;
    let mut rnd = |n: u64| { seed ^= seed << 13; seed ^= seed >> 7; seed ^= seed << 17; seed % n };
    let mut passed = 0;
    for _ in 0..20_000 {
        // ranges: (lo, hi, amount); actual tokens land anywhere inside
        let mk = |rnd: &mut dyn FnMut(u64) -> u64, k: u64| -> Vec<(i32, i32, u64)> {
            (0..rnd(k) + 1).map(|_| { let lo = -(rnd(20) as i32) - 1; let w = rnd(5) as i32; (lo - w, lo, rnd(100) + 1) }).collect()
        };
        let rem = mk(&mut rnd, 3);
        let add = mk(&mut rnd, 3);
        let book = Book {
            removed_y: rem.iter().map(|r| (r.0, r.2)).collect(),
            added_y: add.iter().map(|a| (a.1, a.2)).collect(),
            ..Default::default()
        };
        if book.check().is_err() { continue; }
        passed += 1;
        // adversarial spread: removed SOL from the bottom, added SOL at the top
        for b in -30..=0 {
            let r: u64 = rem.iter().filter(|r| r.0 >= b).map(|r| r.2).sum();
            let a: u64 = add.iter().filter(|a| a.1 >= b).map(|a| a.2).sum();
            assert!(a <= r, "SOL moved up at bin {b}");
        }
    }
    assert!(passed > 100, "enough passing cases ({passed})");
}


/// Reference bytes for the JS client (netlify/lib/lock.mjs).
#[test]
fn encoding_vectors() {
    let k = Pubkey::new_from_array([2u8; 32]);
    let v = vec![
        ("create_lock", morph_lock::instruction::CreateLock { id: 3, lock_days: 0, keeper: k, amount_x: 1_000_000, amount_y: 2_000_000_000 }.data()),
        ("extend_lock", morph_lock::instruction::ExtendLock { lock_days: 365 }.data()),
        ("seal", morph_lock::instruction::Seal {}.data()),
        ("set_keeper", morph_lock::instruction::SetKeeper { keeper: k }.data()),
        ("open_position", morph_lock::instruction::OpenPosition { lower_bin_id: -30, width: 70 }.data()),
        ("add_liquidity", morph_lock::instruction::AddLiquidity { params: params(0, 22, -15, -30, -16) }.data()),
        ("remove_liquidity", morph_lock::instruction::RemoveLiquidity { from_bin_id: -30, to_bin_id: 39, bps_to_remove: 10_000 }.data()),
        ("reshape", morph_lock::instruction::Reshape {
            n_positions: 2,
            removes: vec![RemoveOp { pos: 0, from_bin_id: -10, to_bin_id: -1, bps_to_remove: 10_000, bins: BinSlice { start: 0, len: 1 } }],
            adds: vec![AddOp { pos: 1, params: params(0, 500, 5, -40, -11), bins: BinSlice { start: 0, len: 1 } }],
        }.data()),
        ("claim_fees", morph_lock::instruction::ClaimFees { min_bin_id: -30, max_bin_id: 39 }.data()),
        ("close_position", morph_lock::instruction::ClosePosition {}.data()),
        ("withdraw", morph_lock::instruction::Withdraw { amount_x: 7, amount_y: 8 }.data()),
        ("claim_rewards", morph_lock::instruction::ClaimRewards { reward_index: 1, min_bin_id: -30, max_bin_id: 39 }.data()),
    ];
    let lock = morph_lock::Lock {
        dev: Pubkey::new_from_array([1u8; 32]), keeper: k, lb_pair: Pubkey::new_from_array([3u8; 32]),
        mint_x: Pubkey::new_from_array([4u8; 32]), mint_y: Pubkey::new_from_array([5u8; 32]),
        vault_x: Pubkey::new_from_array([6u8; 32]), vault_y: Pubkey::new_from_array([8u8; 32]),
        id: 9, created_at: 1_765_800_000, unlock_at: i64::MAX, sealed: true,
        deposited_x: 123, deposited_y: 456, bump: 254, anchor_bin: -17, _reserved: [0u8; 60],
    };
    let mut acct = Vec::new();
    anchor_lang::AccountSerialize::try_serialize(&lock, &mut acct).unwrap();
    assert_eq!(acct.len(), 8 + <morph_lock::Lock as anchor_lang::Space>::INIT_SPACE);
    println!("ACCT {}", acct.iter().map(|b| format!("{b:02x}")).collect::<String>());
    for (n, d) in v {
        println!("VEC {n} {}", d.iter().map(|b| format!("{b:02x}")).collect::<String>());
    }
    let z = Pubkey::new_from_array([9u8; 32]);
    let flags = |m: Vec<anchor_lang::prelude::AccountMeta>| m.iter().map(|a| format!("{}{}", if a.is_signer { "s" } else { "-" }, if a.is_writable { "w" } else { "-" })).collect::<Vec<_>>().join(",");
    println!("KEYS create_lock {}", flags(morph_lock::accounts::CreateLock { dev: z, lb_pair: z, lock: z, mint_x: z, mint_y: z, vault_x: z, vault_y: z, dev_x: z, dev_y: z, token_x_program: z, token_y_program: z, system_program: z }.to_account_metas(None)));
    println!("KEYS dev_only {}", flags(morph_lock::accounts::DevOnly { dev: z, lock: z }.to_account_metas(None)));
    println!("KEYS open_position {}", flags(morph_lock::accounts::OpenPosition { payer: z, lock: z, position: z, lb_pair: z, dlmm_program: z, event_authority: z, system_program: z, rent: z }.to_account_metas(None)));
    println!("KEYS liquidity {}", flags(morph_lock::accounts::Liquidity { dev: z, lock: z, position: z, lb_pair: z, bin_array_bitmap_extension: None, vault_x: z, vault_y: z, reserve_x: z, reserve_y: z, mint_x: z, mint_y: z, token_x_program: z, token_y_program: z, memo_program: z, event_authority: z, dlmm_program: z }.to_account_metas(None)));
    println!("KEYS reshape {}", flags(morph_lock::accounts::Reshape { operator: z, lock: z, lb_pair: z, bin_array_bitmap_extension: None, vault_x: z, vault_y: z, reserve_x: z, reserve_y: z, mint_x: z, mint_y: z, token_x_program: z, token_y_program: z, memo_program: z, event_authority: z, dlmm_program: z }.to_account_metas(None)));
    println!("KEYS claim_fees {}", flags(morph_lock::accounts::ClaimFees { lock: z, position: z, lb_pair: z, reserve_x: z, reserve_y: z, dev_x: z, dev_y: z, mint_x: z, mint_y: z, token_x_program: z, token_y_program: z, memo_program: z, event_authority: z, dlmm_program: z }.to_account_metas(None)));
    println!("KEYS close_position {}", flags(morph_lock::accounts::ClosePosition { operator: z, lock: z, dev: z, position: z, event_authority: z, dlmm_program: z }.to_account_metas(None)));
    println!("KEYS claim_rewards {}", flags(morph_lock::accounts::ClaimRewards { lock: z, position: z, lb_pair: z, reward_vault: z, reward_mint: z, dev_reward: z, token_program: z, memo_program: z, event_authority: z, dlmm_program: z }.to_account_metas(None)));
    println!("KEYS withdraw {}", flags(morph_lock::accounts::Withdraw { dev: z, lock: z, mint_x: z, mint_y: z, vault_x: z, vault_y: z, dev_x: z, dev_y: z, token_x_program: z, token_y_program: z }.to_account_metas(None)));
}

#[path = "review_b/attacks.rs"]
mod review_b;
