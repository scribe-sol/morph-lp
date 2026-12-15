//! Liquidity Bond tests against the real Meteora DLMM program (mainnet build)
//! and a real pump-coin/SOL pool snapshot, run in solana-program-test.

use anchor_lang::{InstructionData, ToAccountMetas};
use anchor_spl::token::spl_token;
use morph_bond::dlmm;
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
    morph_bond::entry(program_id, accounts, data)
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
    test.prefer_bpf(false);
    test.add_program("morph_bond", morph_bond::ID, processor!(entry));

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
        // a real launch revokes the mint authority; the bond refuses coins that keep one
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

fn bond_pda(dev: &Pubkey, id: u64) -> Pubkey {
    Pubkey::find_program_address(
        &[
            morph_bond::BOND_SEED,
            LB_PAIR.as_ref(),
            dev.as_ref(),
            &id.to_le_bytes(),
        ],
        &morph_bond::ID,
    )
    .0
}

fn vault(bond: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[morph_bond::VAULT_SEED, bond.as_ref(), mint.as_ref()],
        &morph_bond::ID,
    )
    .0
}

fn event_authority() -> Pubkey {
    Pubkey::find_program_address(&[b"__event_authority"], &dlmm::ID).0
}

fn create_ix(env: &Env, id: u64, days: u16, x: u64, y: u64) -> Instruction {
    let bond = bond_pda(&env.dev.pubkey(), id);
    Instruction {
        program_id: morph_bond::ID,
        accounts: morph_bond::accounts::CreateBond {
            dev: env.dev.pubkey(),
            lb_pair: LB_PAIR,
            bond,
            mint_x: MINT_X,
            mint_y: mint_y(),
            vault_x: vault(&bond, &MINT_X),
            vault_y: vault(&bond, &mint_y()),
            dev_x: env.dev_x,
            dev_y: env.dev_y,
            token_x_program: spl_token::id(),
            token_y_program: spl_token::id(),
            system_program: solana_sdk::system_program::id(),
        }
        .to_account_metas(None),
        data: morph_bond::instruction::CreateBond { id, lock_days: days, amount_x: x, amount_y: y }.data(),
    }
}

fn dev_only(signer: &Pubkey, bond: Pubkey, data: Vec<u8>) -> Instruction {
    Instruction {
        program_id: morph_bond::ID,
        accounts: morph_bond::accounts::DevOnly { dev: *signer, bond }.to_account_metas(None),
        data,
    }
}
fn extend_ix(signer: &Pubkey, bond: Pubkey, days: u16) -> Instruction {
    dev_only(signer, bond, morph_bond::instruction::ExtendLock { lock_days: days }.data())
}
fn seal_ix(signer: &Pubkey, bond: Pubkey) -> Instruction {
    dev_only(signer, bond, morph_bond::instruction::Seal {}.data())
}

fn open_ix(dev: &Pubkey, bond: Pubkey, position: Pubkey, lower: i32, width: i32) -> Instruction {
    Instruction {
        program_id: morph_bond::ID,
        accounts: morph_bond::accounts::OpenPosition {
            dev: *dev,
            bond,
            position,
            lb_pair: LB_PAIR,
            dlmm_program: dlmm::ID,
            event_authority: event_authority(),
            system_program: solana_sdk::system_program::id(),
            rent: solana_sdk::sysvar::rent::id(),
        }
        .to_account_metas(None),
        data: morph_bond::instruction::OpenPosition { lower_bin_id: lower, width }.data(),
    }
}

fn liq_accounts(dev: &Pubkey, bond: Pubkey, position: Pubkey) -> Vec<anchor_lang::prelude::AccountMeta> {
    morph_bond::accounts::Liquidity {
        dev: *dev,
        bond,
        position,
        lb_pair: LB_PAIR,
        bin_array_bitmap_extension: None,
        vault_x: vault(&bond, &MINT_X),
        vault_y: vault(&bond, &mint_y()),
        reserve_x: RESERVE_X,
        reserve_y: RESERVE_Y,
        mint_x: MINT_X,
        mint_y: mint_y(),
        token_x_program: spl_token::id(),
        token_y_program: spl_token::id(),
        memo_program: morph_bond::MEMO_ID,
        event_authority: event_authority(),
        dlmm_program: dlmm::ID,
    }
    .to_account_metas(None)
    .into_iter()
    .chain(bin_arrays())
    .collect()
}

fn bin_arrays() -> Vec<anchor_lang::prelude::AccountMeta> {
    vec![
        anchor_lang::prelude::AccountMeta::new(BIN_ARRAY_M1, false),
        anchor_lang::prelude::AccountMeta::new(BIN_ARRAY_0, false),
    ]
}

fn params(x: u64, y: u64, active: i32, lo: i32, hi: i32) -> dlmm::types::LiquidityParameterByStrategy {
    dlmm::types::LiquidityParameterByStrategy {
        amount_x: x,
        amount_y: y,
        active_id: active,
        max_active_bin_slippage: 3,
        strategy_parameters: dlmm::types::StrategyParameters {
            min_bin_id: lo,
            max_bin_id: hi,
            strategy_type: dlmm::types::StrategyType::SpotImBalanced,
            parameteres: [0u8; 64],
        },
    }
}

fn add_ix(dev: &Pubkey, bond: Pubkey, position: Pubkey, x: u64, y: u64, active: i32, lo: i32, hi: i32) -> Instruction {
    Instruction {
        program_id: morph_bond::ID,
        accounts: liq_accounts(dev, bond, position),
        data: morph_bond::instruction::AddLiquidity { params: params(x, y, active, lo, hi) }.data(),
    }
}

fn remove_ix(dev: &Pubkey, bond: Pubkey, position: Pubkey, lo: i32, hi: i32) -> Instruction {
    Instruction {
        program_id: morph_bond::ID,
        accounts: liq_accounts(dev, bond, position),
        data: morph_bond::instruction::RemoveLiquidity { from_bin_id: lo, to_bin_id: hi, bps_to_remove: 10_000 }.data(),
    }
}

fn claim_ix(bond: Pubkey, position: Pubkey, to_x: Pubkey, to_y: Pubkey, lo: i32, hi: i32) -> Instruction {
    Instruction {
        program_id: morph_bond::ID,
        accounts: morph_bond::accounts::ClaimFees {
            bond,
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
            memo_program: morph_bond::MEMO_ID,
            event_authority: event_authority(),
            dlmm_program: dlmm::ID,
        }
        .to_account_metas(None)
        .into_iter()
        .chain(bin_arrays())
        .collect(),
        data: morph_bond::instruction::ClaimFees { min_bin_id: lo, max_bin_id: hi }.data(),
    }
}

fn close_ix(dev: &Pubkey, bond: Pubkey, position: Pubkey) -> Instruction {
    Instruction {
        program_id: morph_bond::ID,
        accounts: morph_bond::accounts::ClosePosition {
            dev: *dev,
            bond,
            position,
            event_authority: event_authority(),
            dlmm_program: dlmm::ID,
        }
        .to_account_metas(None),
        data: morph_bond::instruction::ClosePosition {}.data(),
    }
}

fn withdraw_ix(signer: &Pubkey, dev_xy: (Pubkey, Pubkey), bond: Pubkey, x: u64, y: u64) -> Instruction {
    Instruction {
        program_id: morph_bond::ID,
        accounts: morph_bond::accounts::Withdraw {
            dev: *signer,
            bond,
            mint_x: MINT_X,
            mint_y: mint_y(),
            vault_x: vault(&bond, &MINT_X),
            vault_y: vault(&bond, &mint_y()),
            dev_x: dev_xy.0,
            dev_y: dev_xy.1,
            token_x_program: spl_token::id(),
            token_y_program: spl_token::id(),
        }
        .to_account_metas(None),
        data: morph_bond::instruction::Withdraw { amount_x: x, amount_y: y }.data(),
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
        memo_program: morph_bond::MEMO_ID,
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

async fn bond_state(ctx: &mut ProgramTestContext, key: Pubkey) -> morph_bond::Bond {
    use anchor_lang::AccountDeserialize;
    let a = ctx.banks_client.get_account(key).await.unwrap().unwrap();
    morph_bond::Bond::try_deserialize(&mut a.data.as_slice()).unwrap()
}

async fn active_id(ctx: &mut ProgramTestContext) -> i32 {
    let a = ctx.banks_client.get_account(LB_PAIR).await.unwrap().unwrap();
    morph_bond::read_pair(&anchor_lang::prelude::AccountInfo::new(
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

const X: u64 = 500_000_000_000; // 500k coins (6 decimals)
const Y: u64 = 5 * LAMPORTS_PER_SOL;

// error codes: anchor custom errors start at 6000
const BAD_LOCK_DAYS: u32 = 6000;
const STILL_LOCKED: u32 = 6001;
const CANNOT_SHORTEN: u32 = 6002;
const SEALED: u32 = 6003;
const NOT_BOND_POSITION: u32 = 6006;
const WRONG_SIDE: u32 = 6007;
const LIVE_MINT_AUTHORITY: u32 = 6008;
const RISKY_MINT: u32 = 6010;
const PRICE_MOVED: u32 = 6012;
const POOL_NOT_OPEN: u32 = 6013;
const HAS_ONE: u32 = 2001; // anchor ConstraintHasOne
const TOKEN_OWNER: u32 = 2015; // anchor ConstraintTokenOwner

/// Shape used by the tests: SOL in the 30 bins under the price, coin in the 30 bins over it.
async fn place_and_seal(env: &mut Env, bond: Pubkey) -> (Keypair, Keypair, i32) {
    let dev = env.dev.insecure_clone();
    let a = active_id(&mut env.ctx).await;
    let (pb, pa) = (Keypair::new(), Keypair::new());
    send(&mut env.ctx, &[open_ix(&dev.pubkey(), bond, pb.pubkey(), a - 30, 30)], &dev, &[&pb]).await.unwrap();
    send(&mut env.ctx, &[open_ix(&dev.pubkey(), bond, pa.pubkey(), a + 1, 30)], &dev, &[&pa]).await.unwrap();
    send(&mut env.ctx, &[add_ix(&dev.pubkey(), bond, pb.pubkey(), 0, Y, a, a - 30, a - 1)], &dev, &[]).await.unwrap();
    send(&mut env.ctx, &[add_ix(&dev.pubkey(), bond, pa.pubkey(), X, 0, a, a + 1, a + 30)], &dev, &[]).await.unwrap();
    send(&mut env.ctx, &[seal_ix(&dev.pubkey(), bond)], &dev, &[]).await.unwrap();
    (pb, pa, a)
}

#[tokio::test]
async fn full_life_of_a_bond() {
    let mut env = setup().await;
    let dev = env.dev.insecure_clone();
    let stranger = env.keeper.insecure_clone(); // not part of the bond at all
    let bond = bond_pda(&dev.pubkey(), 1);
    let (dx0, dy0) = (balance(&mut env.ctx, env.dev_x).await, balance(&mut env.ctx, env.dev_y).await);
    let ix = create_ix(&env, 1, 30, X, Y);
    send(&mut env.ctx, &[ix], &dev, &[]).await.unwrap();
    assert_eq!(balance(&mut env.ctx, vault(&bond, &MINT_X)).await, X);
    assert_eq!(balance(&mut env.ctx, vault(&bond, &mint_y())).await, Y);
    let s = bond_state(&mut env.ctx, bond).await;
    assert_eq!(s.unlock_at - s.created_at, 30 * DAY);
    assert!(!s.sealed);

    let a = active_id(&mut env.ctx).await;
    let p = Keypair::new();
    // only the dev places liquidity
    err_has(send(&mut env.ctx, &[open_ix(&stranger.pubkey(), bond, p.pubkey(), a - 30, 30)], &stranger, &[&p]).await, HAS_ONE);
    send(&mut env.ctx, &[open_ix(&dev.pubkey(), bond, p.pubkey(), a - 30, 61)], &dev, &[&p]).await.unwrap();
    err_has(send(&mut env.ctx, &[add_ix(&stranger.pubkey(), bond, p.pubkey(), 0, Y, a, a - 30, a - 1)], &stranger, &[]).await, HAS_ONE);
    // never two sides at once, never the active bin
    for (x, y, lo, hi) in [(X, Y, a - 30, a + 30), (0, Y, a - 30, a), (X, 0, a, a + 30), (0, 0, a + 1, a + 2), (0, Y, a - 1, a - 5)] {
        err_has(send(&mut env.ctx, &[add_ix(&dev.pubkey(), bond, p.pubkey(), x, y, a, lo, hi)], &dev, &[]).await, WRONG_SIDE);
    }
    send(&mut env.ctx, &[add_ix(&dev.pubkey(), bond, p.pubkey(), 0, Y, a, a - 30, a - 1)], &dev, &[]).await.unwrap();
    send(&mut env.ctx, &[add_ix(&dev.pubkey(), bond, p.pubkey(), X, 0, a, a + 1, a + 30)], &dev, &[]).await.unwrap();
    assert!(balance(&mut env.ctx, vault(&bond, &mint_y())).await < Y / 100);

    // seal: the shape is fixed
    err_has(send(&mut env.ctx, &[seal_ix(&stranger.pubkey(), bond)], &stranger, &[]).await, HAS_ONE);
    send(&mut env.ctx, &[seal_ix(&dev.pubkey(), bond)], &dev, &[]).await.unwrap();
    assert!(bond_state(&mut env.ctx, bond).await.sealed);
    err_has(send(&mut env.ctx, &[seal_ix(&dev.pubkey(), bond)], &dev, &[]).await, SEALED);
    let p2 = Keypair::new();
    err_has(send(&mut env.ctx, &[open_ix(&dev.pubkey(), bond, p2.pubkey(), a - 30, 30)], &dev, &[&p2]).await, SEALED);
    err_has(send(&mut env.ctx, &[add_ix(&dev.pubkey(), bond, p.pubkey(), 0, 1, a, a - 30, a - 1)], &dev, &[]).await, SEALED);

    // locked: nothing comes out, not even for the dev
    err_has(send(&mut env.ctx, &[remove_ix(&dev.pubkey(), bond, p.pubkey(), a - 30, a + 30)], &dev, &[]).await, STILL_LOCKED);
    err_has(send(&mut env.ctx, &[withdraw_ix(&dev.pubkey(), (env.dev_x, env.dev_y), bond, 1, 1)], &dev, &[]).await, STILL_LOCKED);
    assert!(send(&mut env.ctx, &[close_ix(&dev.pubkey(), bond, p.pubkey())], &dev, &[]).await.is_err());

    // trading earns fees; anyone can claim them, and they only go to the dev
    // (the pool snapshot's SOL reserve holds less than its bins say; top it up so swaps can pay out)
    send(&mut env.ctx, &[spl_token::instruction::transfer(&spl_token::id(), &env.dev_y, &RESERVE_Y, &dev.pubkey(), &[], 10 * LAMPORTS_PER_SOL).unwrap()], &dev, &[]).await.unwrap();
    // a buy that runs through the active bin into the bond's coin bins above it
    send(&mut env.ctx, &[dlmm_swap(&dev.pubkey(), env.dev_y, env.dev_x, 3 * LAMPORTS_PER_SOL)], &dev, &[]).await.unwrap();
    assert!(active_id(&mut env.ctx).await > a, "price moved into the bond's range");
    let sx = ata(&stranger.pubkey(), &MINT_X);
    let sy = ata(&stranger.pubkey(), &mint_y());
    send(&mut env.ctx, &[
        spl_associated_token_account::instruction::create_associated_token_account(&stranger.pubkey(), &stranger.pubkey(), &MINT_X, &spl_token::id()),
        spl_associated_token_account::instruction::create_associated_token_account(&stranger.pubkey(), &stranger.pubkey(), &mint_y(), &spl_token::id()),
    ], &stranger, &[]).await.unwrap();
    err_has(send(&mut env.ctx, &[claim_ix(bond, p.pubkey(), sx, sy, a - 30, a + 30)], &stranger, &[]).await, TOKEN_OWNER);
    let fy = balance(&mut env.ctx, env.dev_y).await;
    send(&mut env.ctx, &[claim_ix(bond, p.pubkey(), env.dev_x, env.dev_y, a - 30, a + 30)], &stranger, &[]).await.unwrap();
    assert!(balance(&mut env.ctx, env.dev_y).await > fy, "fees reached the dev");

    // one second before unlock: still locked
    let unlock = bond_state(&mut env.ctx, bond).await.unlock_at;
    set_time(&mut env.ctx, unlock - 1).await;
    err_has(send(&mut env.ctx, &[remove_ix(&dev.pubkey(), bond, p.pubkey(), a - 30, a + 30)], &dev, &[]).await, STILL_LOCKED);

    // unlock: only the dev takes it back
    set_time(&mut env.ctx, unlock).await;
    err_has(send(&mut env.ctx, &[remove_ix(&stranger.pubkey(), bond, p.pubkey(), a - 30, a + 30)], &stranger, &[]).await, HAS_ONE);
    send(&mut env.ctx, &[remove_ix(&dev.pubkey(), bond, p.pubkey(), a - 30, a + 30)], &dev, &[]).await.unwrap();
    send(&mut env.ctx, &[claim_ix(bond, p.pubkey(), env.dev_x, env.dev_y, a - 30, a + 30)], &dev, &[]).await.unwrap();
    send(&mut env.ctx, &[close_ix(&dev.pubkey(), bond, p.pubkey())], &dev, &[]).await.unwrap();
    let (vx, vy) = (balance(&mut env.ctx, vault(&bond, &MINT_X)).await, balance(&mut env.ctx, vault(&bond, &mint_y())).await);
    err_has(send(&mut env.ctx, &[withdraw_ix(&stranger.pubkey(), (sx, sy), bond, vx, vy)], &stranger, &[]).await, HAS_ONE);
    send(&mut env.ctx, &[withdraw_ix(&dev.pubkey(), (env.dev_x, env.dev_y), bond, vx, vy)], &dev, &[]).await.unwrap();
    assert_eq!(balance(&mut env.ctx, vault(&bond, &MINT_X)).await, 0);
    assert_eq!(balance(&mut env.ctx, vault(&bond, &mint_y())).await, 0);
    let (dx1, dy1) = (balance(&mut env.ctx, env.dev_x).await, balance(&mut env.ctx, env.dev_y).await);
    println!("dev before {dx0} x / {dy0} y, after {dx1} x / {dy1} y (the test swap and reserve top-up moved some)");
    let _ = (dx1, dy1, dx0, dy0);
}

#[tokio::test]
async fn lock_rules() {
    let mut env = setup().await;
    let dev = env.dev.insecure_clone();
    let stranger = env.keeper.insecure_clone();
    for (id, days) in [(10u64, 0u16), (11, 3651)] {
        let ix = create_ix(&env, id, days, 1, 1);
        err_has(send(&mut env.ctx, &[ix], &dev, &[]).await, BAD_LOCK_DAYS);
    }
    for (id, days) in [(12u64, 1u16), (13, 45), (14, 3650)] {
        let ix = create_ix(&env, id, days, 1, 1);
        send(&mut env.ctx, &[ix], &dev, &[]).await.unwrap();
        let s = bond_state(&mut env.ctx, bond_pda(&dev.pubkey(), id)).await;
        assert_eq!(s.unlock_at - s.created_at, days as i64 * DAY);
    }
    let b = bond_pda(&dev.pubkey(), 13);
    err_has(send(&mut env.ctx, &[extend_ix(&dev.pubkey(), b, 30)], &dev, &[]).await, CANNOT_SHORTEN);
    err_has(send(&mut env.ctx, &[extend_ix(&dev.pubkey(), b, 3651)], &dev, &[]).await, BAD_LOCK_DAYS);
    err_has(send(&mut env.ctx, &[extend_ix(&stranger.pubkey(), b, 200)], &stranger, &[]).await, HAS_ONE);
    send(&mut env.ctx, &[extend_ix(&dev.pubkey(), b, 200)], &dev, &[]).await.unwrap();
    let s = bond_state(&mut env.ctx, b).await;
    assert!(s.unlock_at >= s.created_at + 200 * DAY);
    assert_eq!(s.lock_days, 200);
    // the same id can't be made twice
    let ix = create_ix(&env, 13, 45, 1, 1);
    assert!(send(&mut env.ctx, &[ix], &dev, &[]).await.is_err());
}

/// Audit C-01 (first review): a position someone else owns can't receive vault
/// tokens, even with the bond set as its DLMM operator. Audit M-01 / M-1: coins
/// with a live mint authority, or Token-2022 extensions like a transfer fee, are refused.
#[tokio::test]
async fn refuses_foreign_positions_and_risky_coins() {
    let mut env = setup().await;
    let dev = env.dev.insecure_clone();
    let ix = create_ix(&env, 4, 3650, X, Y);
    send(&mut env.ctx, &[ix], &dev, &[]).await.unwrap();
    let bond = bond_pda(&dev.pubkey(), 4);
    let a = active_id(&mut env.ctx).await;
    let p = Keypair::new();
    let init = Instruction {
        program_id: dlmm::ID,
        accounts: dlmm::client::accounts::InitializePosition {
            payer: dev.pubkey(), position: p.pubkey(), lb_pair: LB_PAIR, owner: dev.pubkey(),
            system_program: solana_sdk::system_program::id(), rent: solana_sdk::sysvar::rent::id(),
            event_authority: event_authority(), program: dlmm::ID,
        }.to_account_metas(None),
        data: dlmm::client::args::InitializePosition { lower_bin_id: a - 35, width: 70 }.data(),
    };
    let op = Instruction {
        program_id: dlmm::ID,
        accounts: dlmm::client::accounts::UpdatePositionOperator {
            position: p.pubkey(), owner: dev.pubkey(), event_authority: event_authority(), program: dlmm::ID,
        }.to_account_metas(None),
        data: dlmm::client::args::UpdatePositionOperator { operator: bond }.data(),
    };
    send(&mut env.ctx, &[init, op], &dev, &[&p]).await.unwrap();
    err_has(send(&mut env.ctx, &[add_ix(&dev.pubkey(), bond, p.pubkey(), 0, Y, a, a - 30, a - 1)], &dev, &[]).await, NOT_BOND_POSITION);
    err_has(send(&mut env.ctx, &[add_ix(&dev.pubkey(), bond, LB_PAIR, 0, Y, a, a - 30, a - 1)], &dev, &[]).await, NOT_BOND_POSITION);
    assert_eq!(balance(&mut env.ctx, vault(&bond, &MINT_X)).await, X);
    assert_eq!(balance(&mut env.ctx, vault(&bond, &mint_y())).await, Y);

    // a fresh coin whose dev still holds the mint authority
    let m = Keypair::new();
    let rent = env.ctx.banks_client.get_rent().await.unwrap().minimum_balance(82);
    let dm = ata(&dev.pubkey(), &m.pubkey());
    send(&mut env.ctx, &[
        system_instruction::create_account(&dev.pubkey(), &m.pubkey(), rent, 82, &spl_token::id()),
        spl_token::instruction::initialize_mint2(&spl_token::id(), &m.pubkey(), &dev.pubkey(), None, 6).unwrap(),
        spl_associated_token_account::instruction::create_associated_token_account(&dev.pubkey(), &dev.pubkey(), &m.pubkey(), &spl_token::id()),
        spl_token::instruction::mint_to(&spl_token::id(), &m.pubkey(), &dm, &dev.pubkey(), &[], 1_000).unwrap(),
    ], &dev, &[&m]).await.unwrap();
    let b5 = bond_pda(&dev.pubkey(), 5);
    let mut ix = create_ix(&env, 5, 30, 10, 0);
    for am in ix.accounts.iter_mut() {
        if am.pubkey == MINT_X { am.pubkey = m.pubkey(); }
        if am.pubkey == vault(&b5, &MINT_X) { am.pubkey = vault(&b5, &m.pubkey()); }
        if am.pubkey == env.dev_x { am.pubkey = dm; }
    }
    err_has(send(&mut env.ctx, &[ix], &dev, &[]).await, LIVE_MINT_AUTHORITY);

    // Token-2022 coins with no authorities but an extension outside the allow-list
    use anchor_spl::token_2022::spl_token_2022 as t22;
    use t22::extension::ExtensionType as E;
    for (n, kind) in [(6u64, E::InterestBearingConfig), (7, E::TransferFeeConfig), (9, E::MintCloseAuthority)] {
        let t = Keypair::new();
        let size = E::try_calculate_account_len::<t22::state::Mint>(&[kind]).unwrap();
        let rent = env.ctx.banks_client.get_rent().await.unwrap().minimum_balance(size);
        let dt = spl_associated_token_account::get_associated_token_address_with_program_id(&dev.pubkey(), &t.pubkey(), &t22::id());
        let ext = match kind {
            E::InterestBearingConfig => t22::extension::interest_bearing_mint::instruction::initialize(&t22::id(), &t.pubkey(), Some(dev.pubkey()), 0).unwrap(),
            E::MintCloseAuthority => t22::instruction::initialize_mint_close_authority(&t22::id(), &t.pubkey(), Some(&dev.pubkey())).unwrap(),
            _ => t22::extension::transfer_fee::instruction::initialize_transfer_fee_config(&t22::id(), &t.pubkey(), Some(&dev.pubkey()), Some(&dev.pubkey()), 0, 0).unwrap(),
        };
        send(&mut env.ctx, &[
            system_instruction::create_account(&dev.pubkey(), &t.pubkey(), rent, size as u64, &t22::id()),
            ext,
            t22::instruction::initialize_mint2(&t22::id(), &t.pubkey(), &dev.pubkey(), None, 6).unwrap(),
            spl_associated_token_account::instruction::create_associated_token_account(&dev.pubkey(), &dev.pubkey(), &t.pubkey(), &t22::id()),
            t22::instruction::mint_to(&t22::id(), &t.pubkey(), &dt, &dev.pubkey(), &[], 1_000).unwrap(),
            t22::instruction::set_authority(&t22::id(), &t.pubkey(), None, t22::instruction::AuthorityType::MintTokens, &dev.pubkey(), &[]).unwrap(),
        ], &dev, &[&t]).await.unwrap();
        let bn = bond_pda(&dev.pubkey(), n);
        let mut ix = create_ix(&env, n, 30, 10, 0);
        for (i, am) in ix.accounts.iter_mut().enumerate() {
            if am.pubkey == MINT_X { am.pubkey = t.pubkey(); }
            if am.pubkey == vault(&bn, &MINT_X) { am.pubkey = vault(&bn, &t.pubkey()); }
            if am.pubkey == env.dev_x { am.pubkey = dt; }
            if i == 9 { am.pubkey = t22::id(); } // token_x_program
        }
        let r = send(&mut env.ctx, &[ix], &dev, &[]).await;
        match kind {
            E::InterestBearingConfig | E::MintCloseAuthority => err_has(r, RISKY_MINT),
            // a transfer-fee coin can't even get a vault account made, so it fails before the check
            _ => assert!(r.is_err()),
        }
    }
}

/// The full shape (both sides) can be placed and sealed in a few transactions.
#[tokio::test]
async fn two_positions_then_seal() {
    let mut env = setup().await;
    let dev = env.dev.insecure_clone();
    let ix = create_ix(&env, 7, 90, X, Y);
    send(&mut env.ctx, &[ix], &dev, &[]).await.unwrap();
    let bond = bond_pda(&dev.pubkey(), 7);
    let (_pb, _pa, _a) = place_and_seal(&mut env, bond).await;
    assert!(bond_state(&mut env.ctx, bond).await.sealed);
    assert!(balance(&mut env.ctx, vault(&bond, &MINT_X)).await < X / 100);
    assert!(balance(&mut env.ctx, vault(&bond, &mint_y())).await < Y / 100);
}

/// Audit 3 H-1: the dev pumps the price and places the vault's SOL under the pumped price in the
/// same breath. Refused: the price is far from where Meteora's current swap run began. After the
/// placement window, nothing can be placed at all.
#[tokio::test]
async fn no_placing_after_a_pump_or_after_the_window() {
    let mut env = setup().await;
    let dev = env.dev.insecure_clone();
    let ix = create_ix(&env, 8, 30, X, Y);
    send(&mut env.ctx, &[ix], &dev, &[]).await.unwrap();
    let bond = bond_pda(&dev.pubkey(), 8);
    let a0 = active_id(&mut env.ctx).await;
    let p = Keypair::new();
    send(&mut env.ctx, &[open_ix(&dev.pubkey(), bond, p.pubkey(), a0 - 20, 69)], &dev, &[&p]).await.unwrap();
    // pump: buy the coin with SOL from the dev's own wallet
    send(&mut env.ctx, &[dlmm_swap(&dev.pubkey(), env.dev_y, env.dev_x, 3 * LAMPORTS_PER_SOL)], &dev, &[]).await.unwrap();
    let a1 = active_id(&mut env.ctx).await;
    assert!(a1 > a0 + 1, "the pump moved the price ({a0} -> {a1})");
    err_has(send(&mut env.ctx, &[add_ix(&dev.pubkey(), bond, p.pubkey(), 0, Y, a1, a1 - 20, a1 - 1)], &dev, &[]).await, PRICE_MOVED);
    // the same pump and add in one transaction: refused too
    let p2 = Keypair::new();
    let r = send(&mut env.ctx, &[
        open_ix(&dev.pubkey(), bond, p2.pubkey(), a1 - 10, 40),
        dlmm_swap(&dev.pubkey(), env.dev_y, env.dev_x, LAMPORTS_PER_SOL),
        add_ix(&dev.pubkey(), bond, p2.pubkey(), 0, Y, a1, a1 - 10, a1 - 1),
    ], &dev, &[&p2]).await;
    assert!(r.is_err());
    assert_eq!(balance(&mut env.ctx, vault(&bond, &mint_y())).await, Y, "the vault's SOL never left");
    // after the window, no more placing, even with a calm price
    let s = bond_state(&mut env.ctx, bond).await;
    set_time(&mut env.ctx, s.created_at + morph_bond::PLACE_WINDOW_SECS).await;
    let p3 = Keypair::new();
    err_has(send(&mut env.ctx, &[open_ix(&dev.pubkey(), bond, p3.pubkey(), a0 - 20, 20)], &dev, &[&p3]).await, SEALED);
    err_has(send(&mut env.ctx, &[add_ix(&dev.pubkey(), bond, p.pubkey(), 0, Y, a1, a1 - 20, a1 - 1)], &dev, &[]).await, SEALED);
}

/// Audit 3 re-check R-1: pools whose creator can switch trading off, pools not open to everyone
/// yet, disabled pools, and pools that reset their price reference too fast can't be bonded.
#[tokio::test]
async fn refuses_pools_that_can_be_paused_or_held() {
    let mut env = setup().await;
    let dev = env.dev.insecure_clone();
    let orig = env.ctx.banks_client.get_account(LB_PAIR).await.unwrap().unwrap();
    let size = std::mem::size_of::<dlmm::accounts::LbPair>();
    let base: dlmm::accounts::LbPair = bytemuck::pod_read_unaligned(&orig.data[8..8 + size]);
    let cases: Vec<(&str, Box<dyn Fn(&mut dlmm::accounts::LbPair)>)> = vec![
        ("creator can switch it off", Box::new(|p| p.creator_pool_on_off_control = 1)),
        ("disabled", Box::new(|p| p.status = 1)),
        ("not activated yet", Box::new(|p| { p.activation_type = 1; p.activation_point = u64::MAX; })),
        ("reference resets too fast", Box::new(|p| p.parameters.filter_period = 10)),
    ];
    for (i, (why, f)) in cases.iter().enumerate() {
        let mut p = base;
        f(&mut p);
        let mut acct = orig.clone();
        acct.data[8..8 + size].copy_from_slice(bytemuck::bytes_of(&p));
        env.ctx.set_account(&LB_PAIR, &acct.into());
        let ix = create_ix(&env, 20 + i as u64, 30, X, Y);
        let r = send(&mut env.ctx, &[ix], &dev, &[]).await;
        assert!(format!("{r:?}").contains(&format!("Custom({POOL_NOT_OPEN})")), "{why}: {r:?}");
    }
    env.ctx.set_account(&LB_PAIR, &orig.into());
    let ix = create_ix(&env, 30, 30, X, Y);
    send(&mut env.ctx, &[ix], &dev, &[]).await.unwrap();
}

#[test]
fn price_rule() {
    use morph_bond::check_price;
    // bin step 100 (1%): band 3 bins; bin step 250: 1 bin
    assert!(check_price(10, 10, 100).is_ok());
    assert!(check_price(13, 10, 100).is_ok());
    assert!(check_price(14, 10, 100).is_err());
    assert!(check_price(6, 10, 100).is_err());
    assert!(check_price(11, 10, 250).is_ok());
    assert!(check_price(12, 10, 250).is_err());
    assert!(check_price(1, 0, 10_000).is_ok());
}

#[test]
fn side_rule() {
    use morph_bond::check_side;
    let p = |x, y, lo, hi| params(x, y, 0, lo, hi);
    assert!(check_side(&p(0, 5, -30, -1), 0).is_ok());
    assert!(check_side(&p(5, 0, 1, 30), 0).is_ok());
    assert!(check_side(&p(0, 5, -30, 0), 0).is_err());
    assert!(check_side(&p(5, 0, 0, 30), 0).is_err());
    assert!(check_side(&p(5, 5, -30, 30), 0).is_err());
    assert!(check_side(&p(5, 5, 1, 30), 0).is_err());
    assert!(check_side(&p(0, 0, 1, 30), 0).is_err());
    assert!(check_side(&p(0, 5, -1, -30), 0).is_err());
}

/// Reference bytes for the JS client (netlify/lib/bond.mjs): prints one line per instruction.
#[test]
fn encoding_vectors() {
    let v = vec![
        ("create_bond", morph_bond::instruction::CreateBond { id: 3, lock_days: 45, amount_x: 1_000_000, amount_y: 2_000_000_000 }.data()),
        ("extend_lock", morph_bond::instruction::ExtendLock { lock_days: 365 }.data()),
        ("seal", morph_bond::instruction::Seal {}.data()),
        ("open_position", morph_bond::instruction::OpenPosition { lower_bin_id: -30, width: 70 }.data()),
        ("add_liquidity", morph_bond::instruction::AddLiquidity { params: params(0, 22, -15, -30, -16) }.data()),
        ("remove_liquidity", morph_bond::instruction::RemoveLiquidity { from_bin_id: -30, to_bin_id: 39, bps_to_remove: 10_000 }.data()),
        ("claim_fees", morph_bond::instruction::ClaimFees { min_bin_id: -30, max_bin_id: 39 }.data()),
        ("close_position", morph_bond::instruction::ClosePosition {}.data()),
        ("withdraw", morph_bond::instruction::Withdraw { amount_x: 7, amount_y: 8 }.data()),
    ];
    let bond = morph_bond::Bond {
        dev: Pubkey::new_from_array([1u8; 32]), lb_pair: Pubkey::new_from_array([3u8; 32]),
        mint_x: Pubkey::new_from_array([4u8; 32]), mint_y: Pubkey::new_from_array([5u8; 32]),
        vault_x: Pubkey::new_from_array([6u8; 32]), vault_y: Pubkey::new_from_array([8u8; 32]),
        id: 9, lock_days: 45, created_at: 1_765_800_000, unlock_at: 1_769_688_000, sealed: true,
        deposited_x: 123, deposited_y: 456, bump: 254, _reserved: [0u8; 64],
    };
    let mut acct = Vec::new();
    anchor_lang::AccountSerialize::try_serialize(&bond, &mut acct).unwrap();
    assert_eq!(acct.len(), 8 + <morph_bond::Bond as anchor_lang::Space>::INIT_SPACE);
    println!("ACCT {}", acct.iter().map(|b| format!("{b:02x}")).collect::<String>());
    for (n, d) in v {
        println!("VEC {n} {}", d.iter().map(|b| format!("{b:02x}")).collect::<String>());
    }
    // signer/writable flags of each instruction's accounts, in order, for the JS client test
    let z = Pubkey::new_from_array([9u8; 32]);
    let flags = |m: Vec<anchor_lang::prelude::AccountMeta>| m.iter().map(|a| format!("{}{}", if a.is_signer { "s" } else { "-" }, if a.is_writable { "w" } else { "-" })).collect::<Vec<_>>().join(",");
    println!("KEYS create_bond {}", flags(morph_bond::accounts::CreateBond { dev: z, lb_pair: z, bond: z, mint_x: z, mint_y: z, vault_x: z, vault_y: z, dev_x: z, dev_y: z, token_x_program: z, token_y_program: z, system_program: z }.to_account_metas(None)));
    println!("KEYS dev_only {}", flags(morph_bond::accounts::DevOnly { dev: z, bond: z }.to_account_metas(None)));
    println!("KEYS open_position {}", flags(morph_bond::accounts::OpenPosition { dev: z, bond: z, position: z, lb_pair: z, dlmm_program: z, event_authority: z, system_program: z, rent: z }.to_account_metas(None)));
    println!("KEYS liquidity {}", flags(morph_bond::accounts::Liquidity { dev: z, bond: z, position: z, lb_pair: z, bin_array_bitmap_extension: None, vault_x: z, vault_y: z, reserve_x: z, reserve_y: z, mint_x: z, mint_y: z, token_x_program: z, token_y_program: z, memo_program: z, event_authority: z, dlmm_program: z }.to_account_metas(None)));
    println!("KEYS claim_fees {}", flags(morph_bond::accounts::ClaimFees { bond: z, position: z, lb_pair: z, reserve_x: z, reserve_y: z, dev_x: z, dev_y: z, mint_x: z, mint_y: z, token_x_program: z, token_y_program: z, memo_program: z, event_authority: z, dlmm_program: z }.to_account_metas(None)));
    println!("KEYS close_position {}", flags(morph_bond::accounts::ClosePosition { dev: z, bond: z, position: z, event_authority: z, dlmm_program: z }.to_account_metas(None)));
    println!("KEYS withdraw {}", flags(morph_bond::accounts::Withdraw { dev: z, bond: z, mint_x: z, mint_y: z, vault_x: z, vault_y: z, dev_x: z, dev_y: z, token_x_program: z, token_y_program: z }.to_account_metas(None)));
}
