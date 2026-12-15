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
    let tx = Transaction::new_signed_with_payer(ixs, Some(&payer.pubkey()), &signers, bh);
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
        data: morph_bond::instruction::CreateBond {
            id,
            lock_days: days,
            keeper: env.keeper.pubkey(),
            amount_x: x,
            amount_y: y,
        }
        .data(),
    }
}

fn poke_ix(operator: &Pubkey, bond: Pubkey) -> Instruction {
    Instruction {
        program_id: morph_bond::ID,
        accounts: morph_bond::accounts::Poke { operator: *operator, bond, lb_pair: LB_PAIR }
            .to_account_metas(None),
        data: morph_bond::instruction::PokeAnchor {}.data(),
    }
}

fn open_ix(operator: &Pubkey, bond: Pubkey, position: Pubkey, lower: i32, width: i32) -> Instruction {
    Instruction {
        program_id: morph_bond::ID,
        accounts: morph_bond::accounts::OpenPosition {
            operator: *operator,
            bond,
            position,
            lb_pair: LB_PAIR,
            dlmm_program: dlmm::ID,
            event_authority: event_authority(),
            system_program: solana_sdk::system_program::id(),
            rent: solana_sdk::sysvar::rent::id(),
        }
        .to_account_metas(None),
        data: morph_bond::instruction::OpenPosition {
            lower_bin_id: lower,
            width,
        }
        .data(),
    }
}

fn liq_accounts(
    operator: &Pubkey,
    bond: Pubkey,
    position: Pubkey,
    vault_x: Pubkey,
    vault_y: Pubkey,
) -> Vec<anchor_lang::prelude::AccountMeta> {
    morph_bond::accounts::Liquidity {
        operator: *operator,
        bond,
        position,
        lb_pair: LB_PAIR,
        bin_array_bitmap_extension: None,
        vault_x,
        vault_y,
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

fn add_ix(operator: &Pubkey, bond: Pubkey, position: Pubkey, x: u64, y: u64, active: i32) -> Instruction {
    Instruction {
        program_id: morph_bond::ID,
        accounts: liq_accounts(
            operator,
            bond,
            position,
            vault(&bond, &MINT_X),
            vault(&bond, &mint_y()),
        ),
        data: morph_bond::instruction::AddLiquidity {
            params: dlmm::types::LiquidityParameterByStrategy {
                amount_x: x,
                amount_y: y,
                active_id: active,
                max_active_bin_slippage: 3,
                strategy_parameters: dlmm::types::StrategyParameters {
                    min_bin_id: active - 5,
                    max_bin_id: active + 5,
                    strategy_type: dlmm::types::StrategyType::SpotImBalanced,
                    parameteres: [0u8; 64],
                },
            },
        }
        .data(),
    }
}

fn remove_ix_to(
    operator: &Pubkey,
    bond: Pubkey,
    position: Pubkey,
    vx: Pubkey,
    vy: Pubkey,
    from: i32,
    to: i32,
) -> Instruction {
    Instruction {
        program_id: morph_bond::ID,
        accounts: liq_accounts(operator, bond, position, vx, vy),
        data: morph_bond::instruction::RemoveLiquidity {
            from_bin_id: from,
            to_bin_id: to,
            bps_to_remove: 10_000,
        }
        .data(),
    }
}

fn close_ix(operator: &Pubkey, bond: Pubkey, position: Pubkey) -> Instruction {
    Instruction {
        program_id: morph_bond::ID,
        accounts: morph_bond::accounts::ClosePosition {
            operator: *operator,
            bond,
            position,
            event_authority: event_authority(),
            dlmm_program: dlmm::ID,
        }
        .to_account_metas(None),
        data: morph_bond::instruction::ClosePosition {}.data(),
    }
}

fn claim_ix(operator: &Pubkey, bond: Pubkey, position: Pubkey, to_x: Pubkey, to_y: Pubkey) -> Instruction {
    Instruction {
        program_id: morph_bond::ID,
        accounts: morph_bond::accounts::ClaimFees {
            operator: *operator,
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
        data: morph_bond::instruction::ClaimFees {
            min_bin_id: 15 - 45,
            max_bin_id: 15 + 24,
        }
        .data(),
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
        data: morph_bond::instruction::Withdraw {
            amount_x: x,
            amount_y: y,
        }
        .data(),
    }
}

fn extend_ix(signer: &Pubkey, bond: Pubkey, days: u16) -> Instruction {
    Instruction {
        program_id: morph_bond::ID,
        accounts: morph_bond::accounts::DevOnly { dev: *signer, bond }.to_account_metas(None),
        data: morph_bond::instruction::ExtendLock { lock_days: days }.data(),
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
const NOT_OPERATOR: u32 = 6003;
const PRICE_MOVED: u32 = 6006;
const NOT_BOND_POSITION: u32 = 6009;
const WRONG_SIDE: u32 = 6010;
const LIVE_MINT_AUTHORITY: u32 = 6011;
const HAS_ONE: u32 = 2001; // anchor ConstraintHasOne

#[tokio::test]
async fn full_life_of_a_bond() {
    let mut env = setup().await;
    let dev = env.dev.insecure_clone();
    let keeper = env.keeper.insecure_clone();
    let bond = bond_pda(&dev.pubkey(), 1);

    let x0 = balance(&mut env.ctx, env.dev_x).await;
    let ix = create_ix(&env, 1, 30, X, Y);
    send(&mut env.ctx, &[ix], &dev, &[]).await.unwrap();
    assert_eq!(balance(&mut env.ctx, vault(&bond, &MINT_X)).await, X);
    assert_eq!(balance(&mut env.ctx, vault(&bond, &mint_y())).await, Y);
    assert_eq!(balance(&mut env.ctx, env.dev_x).await, x0 - X);
    let s = bond_state(&mut env.ctx, bond).await;
    assert_eq!(s.unlock_at - s.created_at, 30 * DAY);
    assert_eq!(s.keeper, keeper.pubkey());

    // keeper opens a position owned by the bond and moves the vault into it
    let active = active_id(&mut env.ctx).await;
    let pos = Keypair::new();
    send(
        &mut env.ctx,
        &[open_ix(&keeper.pubkey(), bond, pos.pubkey(), active - 45, 70)],
        &keeper,
        &[&pos],
    )
    .await
    .unwrap();
    let p = env.ctx.banks_client.get_account(pos.pubkey()).await.unwrap().unwrap();
    assert_eq!(p.owner, dlmm::ID);
    assert_eq!(Pubkey::try_from(&p.data[40..72]).unwrap(), bond, "position owner is the bond");

    send(
        &mut env.ctx,
        &[add_ix(&keeper.pubkey(), bond, pos.pubkey(), X / 2, Y / 2, active)],
        &keeper,
        &[],
    )
    .await
    .unwrap();
    let vx = balance(&mut env.ctx, vault(&bond, &MINT_X)).await;
    let vy = balance(&mut env.ctx, vault(&bond, &mint_y())).await;
    assert!(vx < X || vy < Y, "liquidity left the vault into the position");

    // keeper cannot pull liquidity into its own wallet
    let kx = ata(&keeper.pubkey(), &MINT_X);
    let ky = ata(&keeper.pubkey(), &mint_y());
    send(
        &mut env.ctx,
        &[
            spl_associated_token_account::instruction::create_associated_token_account(
                &keeper.pubkey(), &keeper.pubkey(), &MINT_X, &spl_token::id()),
            spl_associated_token_account::instruction::create_associated_token_account(
                &keeper.pubkey(), &keeper.pubkey(), &mint_y(), &spl_token::id()),
        ],
        &keeper,
        &[],
    )
    .await
    .unwrap();
    let r = send(
        &mut env.ctx,
        &[remove_ix_to(&keeper.pubkey(), bond, pos.pubkey(), kx, ky, active - 5, active + 5)],
        &keeper,
        &[],
    )
    .await;
    err_has(r, HAS_ONE);

    // keeper cannot route fees to itself either
    let r = send(
        &mut env.ctx,
        &[claim_ix(&keeper.pubkey(), bond, pos.pubkey(), kx, ky)],
        &keeper,
        &[],
    )
    .await;
    assert!(r.is_err(), "fees can only go to the dev");
    // but can claim them for the dev
    send(
        &mut env.ctx,
        &[claim_ix(&keeper.pubkey(), bond, pos.pubkey(), env.dev_x, env.dev_y)],
        &keeper,
        &[],
    )
    .await
    .unwrap();

    // reshape: everything back into the vault
    send(
        &mut env.ctx,
        &[remove_ix_to(
            &keeper.pubkey(),
            bond,
            pos.pubkey(),
            vault(&bond, &MINT_X),
            vault(&bond, &mint_y()),
            active - 5,
            active + 5,
        )],
        &keeper,
        &[],
    )
    .await
    .unwrap();
    let back_x = balance(&mut env.ctx, vault(&bond, &MINT_X)).await;
    let back_y = balance(&mut env.ctx, vault(&bond, &mint_y())).await;
    // The active bin trades its mix while liquidity sits in it, so the split
    // between coin and SOL can shift; what must hold is the value. Price in
    // raw units is (1 + bin_step)^active = 1.025^active lamports per coin unit.
    let px = 1.025f64.powi(active);
    let before = Y as f64 + X as f64 * px;
    let after = back_y as f64 + back_x as f64 * px;
    assert!(
        (after - before).abs() / before < 0.01,
        "value back in vault: {back_x} x + {back_y} y ({after} vs {before})"
    );

    send(&mut env.ctx, &[close_ix(&keeper.pubkey(), bond, pos.pubkey())], &keeper, &[])
        .await
        .unwrap();
    assert!(env.ctx.banks_client.get_account(pos.pubkey()).await.unwrap().is_none());

    // nobody withdraws before unlock: not the keeper, not the dev
    let dxy = (env.dev_x, env.dev_y);
    let r = send(&mut env.ctx, &[withdraw_ix(&keeper.pubkey(), dxy, bond, 1, 0)], &keeper, &[]).await;
    err_has(r, HAS_ONE);
    let r = send(&mut env.ctx, &[withdraw_ix(&dev.pubkey(), dxy, bond, 1, 0)], &dev, &[]).await;
    err_has(r, STILL_LOCKED);

    // one second before unlock: still locked
    let s = bond_state(&mut env.ctx, bond).await;
    set_time(&mut env.ctx, s.unlock_at - 1).await;
    let r = send(&mut env.ctx, &[withdraw_ix(&dev.pubkey(), dxy, bond, 1, 0)], &dev, &[]).await;
    err_has(r, STILL_LOCKED);

    // at unlock: the dev takes it all back
    set_time(&mut env.ctx, s.unlock_at).await;
    let before_x = balance(&mut env.ctx, env.dev_x).await;
    send(
        &mut env.ctx,
        &[withdraw_ix(&dev.pubkey(), dxy, bond, back_x, back_y)],
        &dev,
        &[],
    )
    .await
    .unwrap();
    assert_eq!(balance(&mut env.ctx, env.dev_x).await, before_x + back_x);
    assert_eq!(balance(&mut env.ctx, vault(&bond, &MINT_X)).await, 0);
    assert_eq!(balance(&mut env.ctx, vault(&bond, &mint_y())).await, 0);
}

#[tokio::test]
async fn lock_rules() {
    let mut env = setup().await;
    let dev = env.dev.insecure_clone();
    let keeper = env.keeper.insecure_clone();

    // the dev picks any length from 1 to 3650 days; 0 and 3651 are refused
    let ix = create_ix(&env, 7, 0, X, Y);
    err_has(send(&mut env.ctx, &[ix], &dev, &[]).await, BAD_LOCK_DAYS);
    let ix = create_ix(&env, 8, 3651, X, Y);
    err_has(send(&mut env.ctx, &[ix], &dev, &[]).await, BAD_LOCK_DAYS);
    for (id, days) in [(9u64, 1u16), (10, 45), (11, 3650)] {
        let ix = create_ix(&env, id, days, 1_000, 1_000);
        send(&mut env.ctx, &[ix], &dev, &[]).await.unwrap();
        let s = bond_state(&mut env.ctx, bond_pda(&dev.pubkey(), id)).await;
        assert_eq!(s.lock_days, days);
        assert_eq!(s.unlock_at - s.created_at, days as i64 * DAY);
    }

    let ix = create_ix(&env, 2, 90, X, Y);
    send(&mut env.ctx, &[ix], &dev, &[]).await.unwrap();
    let bond = bond_pda(&dev.pubkey(), 2);

    // can't shorten: 30 days from now is earlier than the current unlock
    err_has(
        send(&mut env.ctx, &[extend_ix(&dev.pubkey(), bond, 30)], &dev, &[]).await,
        CANNOT_SHORTEN,
    );
    // keeper can't touch the lock at all
    err_has(
        send(&mut env.ctx, &[extend_ix(&keeper.pubkey(), bond, 365)], &keeper, &[]).await,
        HAS_ONE,
    );
    // nor past the limit
    err_has(
        send(&mut env.ctx, &[extend_ix(&dev.pubkey(), bond, 3651)], &dev, &[]).await,
        BAD_LOCK_DAYS,
    );
    // dev can make it longer, by any number of days
    let before = bond_state(&mut env.ctx, bond).await.unlock_at;
    send(&mut env.ctx, &[extend_ix(&dev.pubkey(), bond, 200)], &dev, &[]).await.unwrap();
    let s = bond_state(&mut env.ctx, bond).await;
    assert!(s.unlock_at > before + 100 * DAY);
    assert_eq!(s.lock_days, 200, "lock_days reads as the full span");

    // a stranger can't reshape
    let stranger = Keypair::new();
    let ix = solana_sdk::system_instruction::transfer(&dev.pubkey(), &stranger.pubkey(), LAMPORTS_PER_SOL);
    send(&mut env.ctx, &[ix], &dev, &[]).await.unwrap();
    let pos = Keypair::new();
    let active = active_id(&mut env.ctx).await;
    err_has(
        send(
            &mut env.ctx,
            &[open_ix(&stranger.pubkey(), bond, pos.pubkey(), active - 45, 70)],
            &stranger,
            &[&pos],
        )
        .await,
        NOT_OPERATOR,
    );
}

#[tokio::test]
async fn price_fence_blocks_adds_after_a_fast_move() {
    let mut env = setup().await;
    let dev = env.dev.insecure_clone();
    let keeper = env.keeper.insecure_clone();
    let ix = create_ix(&env, 3, 30, X, Y);
    send(&mut env.ctx, &[ix], &dev, &[]).await.unwrap();
    let bond = bond_pda(&dev.pubkey(), 3);
    let active = active_id(&mut env.ctx).await;
    let pos = Keypair::new();
    send(
        &mut env.ctx,
        &[open_ix(&keeper.pubkey(), bond, pos.pubkey(), active - 45, 70)],
        &keeper,
        &[&pos],
    )
    .await
    .unwrap();

    // pretend the anchor moved to 20 bins (50% at this pool's 2.5% bins) below
    // the current price a moment ago: a fresh pump. Adding must be refused.
    let mut acct = env.ctx.banks_client.get_account(bond).await.unwrap().unwrap();
    let mut s = bond_state(&mut env.ctx, bond).await;
    let t = now(&mut env.ctx).await;
    s.anchor_bin = active - 20;
    s.ref_bin = active - 20;
    s.anchor_at = t;
    s.moved_at = t;
    let mut data = Vec::new();
    anchor_lang::AccountSerialize::try_serialize(&s, &mut data).unwrap();
    acct.data[..data.len()].copy_from_slice(&data);
    env.ctx.set_account(&bond, &acct.clone().into());
    let both = |k: &Keypair, x, y| add_ix(&k.pubkey(), bond, pos.pubkey(), x, y, active);

    err_has(send(&mut env.ctx, &[both(&keeper, X / 2, Y / 2)], &keeper, &[]).await, PRICE_MOVED);

    // two hours idle bank only one hour of speed: the anchor moves 8 bins, not 16
    set_time(&mut env.ctx, t + 2 * 3600).await;
    send(&mut env.ctx, &[poke_ix(&keeper.pubkey(), bond)], &keeper, &[]).await.unwrap();
    assert_eq!(bond_state(&mut env.ctx, bond).await.anchor_bin, active - 12);
    // still 12 bins off, outside the 6-bin band
    set_time(&mut env.ctx, t + 2 * 3600 + 300).await;
    err_has(send(&mut env.ctx, &[both(&keeper, X / 2, Y / 2)], &keeper, &[]).await, PRICE_MOVED);

    // another hour: 8 more bins, 4 off. Right after the move, adds are still
    // checked against the older anchor (12 off)
    set_time(&mut env.ctx, t + 3 * 3600 + 300).await;
    send(&mut env.ctx, &[poke_ix(&keeper.pubkey(), bond)], &keeper, &[]).await.unwrap();
    assert_eq!(bond_state(&mut env.ctx, bond).await.anchor_bin, active - 4);
    err_has(send(&mut env.ctx, &[both(&keeper, 0, Y / 2)], &keeper, &[]).await, PRICE_MOVED);

    // five minutes on, the price is inside the band. It sits above the
    // reference, so the vault may sell coin but not buy it
    set_time(&mut env.ctx, t + 3 * 3600 + 600).await;
    err_has(send(&mut env.ctx, &[both(&keeper, X / 2, Y / 2)], &keeper, &[]).await, WRONG_SIDE);
    err_has(send(&mut env.ctx, &[both(&keeper, 0, Y / 2)], &keeper, &[]).await, WRONG_SIDE);
    send(&mut env.ctx, &[both(&keeper, X / 2, 0)], &keeper, &[]).await.unwrap();
    // a stranger can't poke
    let stranger = Keypair::new();
    err_has(send(&mut env.ctx, &[poke_ix(&stranger.pubkey(), bond)], &keeper, &[&stranger]).await, NOT_OPERATOR);
}

/// Audit C-01: a position someone else owns can't receive vault tokens, even
/// with the bond set as its DLMM operator. Audit M-01: coins whose mint
/// authority is still live are refused.
#[tokio::test]
async fn refuses_foreign_positions_and_live_mints() {
    let mut env = setup().await;
    let dev = env.dev.insecure_clone();
    let ix = create_ix(&env, 4, 3650, X, Y);
    send(&mut env.ctx, &[ix], &dev, &[]).await.unwrap();
    let bond = bond_pda(&dev.pubkey(), 4);
    let active = active_id(&mut env.ctx).await;
    let p = Keypair::new();
    let init = Instruction {
        program_id: dlmm::ID,
        accounts: dlmm::client::accounts::InitializePosition {
            payer: dev.pubkey(), position: p.pubkey(), lb_pair: LB_PAIR, owner: dev.pubkey(),
            system_program: solana_sdk::system_program::id(), rent: solana_sdk::sysvar::rent::id(),
            event_authority: event_authority(), program: dlmm::ID,
        }.to_account_metas(None),
        data: dlmm::client::args::InitializePosition { lower_bin_id: active - 35, width: 70 }.data(),
    };
    let op = Instruction {
        program_id: dlmm::ID,
        accounts: dlmm::client::accounts::UpdatePositionOperator {
            position: p.pubkey(), owner: dev.pubkey(), event_authority: event_authority(), program: dlmm::ID,
        }.to_account_metas(None),
        data: dlmm::client::args::UpdatePositionOperator { operator: bond }.data(),
    };
    send(&mut env.ctx, &[init, op], &dev, &[&p]).await.unwrap();
    // the exact attack from the audit: add the vault into the dev's own position
    err_has(
        send(&mut env.ctx, &[add_ix(&dev.pubkey(), bond, p.pubkey(), X, Y, active)], &dev, &[]).await,
        NOT_BOND_POSITION,
    );
    // and the bond's own pair account is not a position either
    err_has(
        send(&mut env.ctx, &[add_ix(&dev.pubkey(), bond, LB_PAIR, X, Y, active)], &dev, &[]).await,
        NOT_BOND_POSITION,
    );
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
    let bond5 = bond_pda(&dev.pubkey(), 5);
    let mut ix = create_ix(&env, 5, 30, 10, 0);
    for a in ix.accounts.iter_mut() {
        if a.pubkey == MINT_X { a.pubkey = m.pubkey(); }
        if a.pubkey == vault(&bond5, &MINT_X) { a.pubkey = vault(&bond5, &m.pubkey()); }
        if a.pubkey == env.dev_x { a.pubkey = dm; }
    }
    err_has(send(&mut env.ctx, &[ix], &dev, &[]).await, LIVE_MINT_AUTHORITY);
}

#[test]
fn anchor_math() {
    use morph_bond::{next_anchor, within_band};
    // bin step 100 (1%): band 15 bins, speed 20 bins/hour
    assert!(within_band(0, 15, 100));
    assert!(!within_band(0, 16, 100));
    assert_eq!(next_anchor(0, 0, 100, 100, 0), (0, 0));
    assert_eq!(next_anchor(0, 0, 100, 100, 1800), (10, 1800));
    assert_eq!(next_anchor(0, 0, 100, 100, 3600), (20, 3600));
    assert_eq!(next_anchor(0, 0, -100, 100, 3600), (-20, 3600));
    assert_eq!(next_anchor(0, 0, 5, 100, 3600), (5, 3600));
    // a day idle still banks only an hour
    assert_eq!(next_anchor(0, 0, 1000, 100, 86_400), (20, 86_400));
    // too little time for one bin: the clock is not reset, so it can't freeze
    assert_eq!(next_anchor(0, 0, 50, 250, 300), (0, 0));
    assert_eq!(next_anchor(0, 0, 50, 250, 600), (1, 450));
    // a big bin step never yields a zero-width band
    assert!(within_band(0, 1, 10_000));
}

/// Reference bytes for the JS client (netlify/lib/bond.mjs): prints one line per instruction.
#[test]
fn encoding_vectors() {
    let k = Pubkey::new_from_array([7u8; 32]);
    let v = vec![
        ("create_bond", morph_bond::instruction::CreateBond { id: 3, lock_days: 45, keeper: k, amount_x: 1_000_000, amount_y: 2_000_000_000 }.data()),
        ("top_up", morph_bond::instruction::TopUp { amount_x: 5, amount_y: 6 }.data()),
        ("extend_lock", morph_bond::instruction::ExtendLock { lock_days: 365 }.data()),
        ("open_position", morph_bond::instruction::OpenPosition { lower_bin_id: -30, width: 70 }.data()),
        ("add_liquidity", morph_bond::instruction::AddLiquidity { params: dlmm::types::LiquidityParameterByStrategy {
            amount_x: 11, amount_y: 22, active_id: -15, max_active_bin_slippage: 3,
            strategy_parameters: dlmm::types::StrategyParameters { min_bin_id: -30, max_bin_id: 39, strategy_type: dlmm::types::StrategyType::SpotImBalanced, parameteres: [0u8; 64] } } }.data()),
        ("remove_liquidity", morph_bond::instruction::RemoveLiquidity { from_bin_id: -30, to_bin_id: 39, bps_to_remove: 10_000 }.data()),
        ("claim_fees", morph_bond::instruction::ClaimFees { min_bin_id: -30, max_bin_id: 39 }.data()),
        ("close_position", morph_bond::instruction::ClosePosition {}.data()),
        ("poke_anchor", morph_bond::instruction::PokeAnchor {}.data()),
        ("withdraw", morph_bond::instruction::Withdraw { amount_x: 7, amount_y: 8 }.data()),
    ];
    let bond = morph_bond::Bond {
        dev: Pubkey::new_from_array([1u8; 32]), keeper: Pubkey::new_from_array([2u8; 32]), lb_pair: Pubkey::new_from_array([3u8; 32]),
        mint_x: Pubkey::new_from_array([4u8; 32]), mint_y: Pubkey::new_from_array([5u8; 32]),
        vault_x: Pubkey::new_from_array([6u8; 32]), vault_y: Pubkey::new_from_array([8u8; 32]),
        id: 9, lock_days: 45, created_at: 1_765_800_000, unlock_at: 1_769_688_000, anchor_bin: -17, anchor_at: 1_765_801_234,
        deposited_x: 123, deposited_y: 456, bump: 254, ref_bin: -16, moved_at: 1_765_801_500, _reserved: [0u8; 52],
    };
    let mut acct = Vec::new();
    anchor_lang::AccountSerialize::try_serialize(&bond, &mut acct).unwrap();
    println!("ACCT {}", acct.iter().map(|b| format!("{b:02x}")).collect::<String>());
    for (n, d) in v {
        println!("VEC {n} {}", d.iter().map(|b| format!("{b:02x}")).collect::<String>());
    }
}
