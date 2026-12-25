//! morph-grad against Meteora's real programs (bonding curve, DAMM v2, DLMM) in solana-program-test:
//!   cargo test -p morph-grad --features localtest -- --nocapture
//! Coins launch on tests/configs.txt: create_config data made by the site's own curveConfig(), one line per set of terms.

use anchor_lang::prelude::{AccountInfo, AccountMeta};
use anchor_lang::{AccountDeserialize, Discriminator, InstructionData, ToAccountMetas};
use anchor_spl::token::spl_token;
anchor_lang::declare_program!(dlmm);
anchor_lang::declare_program!(dbc);
anchor_lang::declare_program!(cp_amm);
use morph_grad::{addresses::*, bin_price, Grad, GradError};
use morph_grad::{LOCK_PROGRAM, MAX_CLIMB, MAX_FEE, MAX_OPEN_FEE, MAX_OPEN_SECS, MAX_RAISE, MAX_RISE_PCT, MIN_CLIMB, MIN_FEE, MIN_RAISE, SUPPLY};
use morph_grad::{AUTHORITY_SEED, BINS, COIN_SEED, DBC_AUTHORITY, DEV_SEED, DUST, GRAD_SEED, MAX_GAP, MIN_GAP, READINGS, SOL_SEED, WSOL};
use solana_program_test::*;
use solana_sdk::{
    account::Account,
    address_lookup_table::{
        state::{AddressLookupTable, LookupTableMeta},
        AddressLookupTableAccount,
    },
    clock::Clock,
    compute_budget::ComputeBudgetInstruction,
    instruction::Instruction,
    message::{v0, VersionedMessage},
    native_token::LAMPORTS_PER_SOL as SOL,
    program_pack::Pack,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    system_instruction, system_program,
    transaction::{Transaction, VersionedTransaction},
};

const T22: Pubkey = anchor_spl::token_2022::ID;
const TOKEN: Pubkey = spl_token::ID;
const METAPLEX: Pubkey = Pubkey::from_str_const("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
const DAMM_AUTHORITY: Pubkey = Pubkey::from_str_const("HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC");
/// The coin's DBC config: a key per coin on the site, one here.
const CONFIG: Pubkey = Pubkey::from_str_const("AKnL4NNf3DGWZJS6cPknBuEGnVsV4A4m5tgebLHaRSZ9");
const STEP: u16 = 400;
const DAY: i64 = 86_400;
// error codes
const LOCK_SEALED: u32 = 6003;
const LOCK_PRICE_MOVED: u32 = 6012;

fn key(seed: u8) -> Keypair {
    solana_sdk::signature::keypair_from_seed(&[seed; 32]).unwrap()
}
fn pda(seeds: &[&[u8]], id: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(seeds, id).0
}
fn ata(owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    spl_associated_token_account::get_associated_token_address_with_program_id(owner, mint, &TOKEN)
}
fn event(id: &Pubkey) -> Pubkey {
    pda(&[b"__event_authority"], id)
}
/// Instruction from Anchor accounts and args.
fn ix(program_id: Pubkey, accounts: impl ToAccountMetas, args: impl InstructionData) -> Instruction {
    Instruction { program_id, accounts: accounts.to_account_metas(None), data: args.data() }
}
/// Address both Meteora AMMs and the curve use: [prefix, config, larger mint, smaller mint].
fn pool_key(config: &Pubkey, mint: &Pubkey, id: &Pubkey) -> Pubkey {
    pda(&[b"pool", config.as_ref(), (*mint).max(WSOL).as_ref(), (*mint).min(WSOL).as_ref()], id)
}
fn pair_key(preset: &Pubkey, mint: &Pubkey) -> Pubkey {
    pda(&[preset.as_ref(), (*mint).min(WSOL).as_ref(), (*mint).max(WSOL).as_ref()], &dlmm::ID)
}
fn sol(lamports: u64) -> f64 {
    lamports as f64 / 1e9
}
fn err(r: Res, code: u32) {
    let e = format!("{:?}", r.expect_err("should have failed"));
    assert!(e.contains(&format!("Custom({code})")), "expected custom error {code}, got {e}");
}
fn grad(e: GradError) -> u32 {
    e.into()
}
fn slices() -> dlmm::types::RemainingAccountsInfo {
    dlmm::types::RemainingAccountsInfo { slices: vec![] }
}
fn authority() -> Pubkey {
    pda(&[AUTHORITY_SEED], &morph_grad::ID)
}

// anchor's entry has a lifetime that program-test's processor! can't express
fn grad_entry(id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> anchor_lang::solana_program::entrypoint::ProgramResult {
    morph_grad::entry(id, Box::leak(Box::new(accounts.to_vec())), data)
}
fn lock_entry(id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> anchor_lang::solana_program::entrypoint::ProgramResult {
    morph_lock::entry(id, Box::leak(Box::new(accounts.to_vec())), data)
}

type Res = Result<(), BanksClientError>;

struct Env {
    ctx: ProgramTestContext,
    /// the clock, kept by hand
    t: i64,
    keeper: Keypair,
    creator: Keypair,
    trader: Keypair,
    damm_config: Pubkey,
    coin: Pubkey,
    vpool: Pubkey,
    pool: Pubkey,
    position: Pubkey,
    nft: Pubkey,
    pair: Pubkey,
    lock: Pubkey,
}

impl Env {
    /// The whole curve: launch on real terms (with the DLMM pool at bin `pair`, in the same transaction),
    /// sell it out, migrate to DAMM v2.
    async fn launch(terms: &str, pair: Option<i32>) -> Env {
        std::env::set_var("BPF_OUT_DIR", format!("{}/../morph-bond/tests/fixtures", env!("CARGO_MANIFEST_DIR")));
        let mut t = ProgramTest::default();
        t.prefer_bpf(true);
        t.add_program("lb_clmm_prod", dlmm::ID, None);
        t.add_program("cp_amm", cp_amm::ID, None);
        t.add_program("dynamic_bonding_curve", dbc::ID, None);
        t.add_program("metaplex", METAPLEX, None);
        // GRAD_SBF=1: run the compiled programs (fixtures/morph_grad.so, morph_lock.so), so their compute counts too
        let sbf = std::env::var("GRAD_SBF").is_ok();
        t.prefer_bpf(sbf);
        t.add_program("morph_lock", LOCK_PROGRAM, if sbf { None } else { processor!(lock_entry) });
        t.add_program("morph_grad", morph_grad::ID, if sbf { None } else { processor!(grad_entry) });

        // Meteora's own settings accounts, which only Meteora can make on chain
        let mut put = |key: Pubkey, owner: Pubkey, data: Vec<u8>| {
            t.add_account(key, Account { lamports: SOL, data, owner, executable: false, rent_epoch: 0 })
        };
        let damm_config = Pubkey::new_unique();
        let mut c: cp_amm::accounts::Config = bytemuck::Zeroable::zeroed();
        c.pool_creator_authority = DBC_AUTHORITY;
        c.config_type = 1;
        c.permission = 1;
        put(damm_config, cp_amm::ID, [cp_amm::accounts::Config::DISCRIMINATOR, bytemuck::bytes_of(&c)].concat());
        for (i, preset) in [PRESET, other_preset()].into_iter().enumerate() {
            let mut d = dlmm::accounts::PresetParameter2::DISCRIMINATOR.to_vec();
            for v in [STEP, 2_500, 300, 1200] {
                d.extend(v.to_le_bytes()); // 1% base fee
            }
            d.extend(7_500u32.to_le_bytes());
            d.extend(150_000u32.to_le_bytes());
            for v in [5_000u16, 500, i as u16] {
                d.extend(v.to_le_bytes());
            }
            d.resize(8 + 184, 0);
            put(preset, dlmm::ID, d);
        }
        let (keeper, creator, trader, coin) = (key(3), Keypair::new(), Keypair::new(), Keypair::new());
        for k in [&keeper, &creator, &trader, &key(2), &key(4)] {
            t.add_account(k.pubkey(), Account::new(20_000 * SOL, 0, &system_program::id()));
        }
        // the curve fronts a migration's rent from this account's own SOL and is paid back at once
        t.add_account(DBC_AUTHORITY, Account::new(10 * SOL, 0, &system_program::id()));
        let mut ctx = t.start_with_context().await;
        ctx.warp_to_slot(100).unwrap();
        let nft = Keypair::new();
        let coin_key = coin.pubkey();
        let mut e = Env {
            ctx, t: 0, keeper, creator, trader, damm_config,
            coin: coin_key,
            vpool: pool_key(&CONFIG, &coin_key, &dbc::ID),
            pool: pool_key(&damm_config, &coin_key, &cp_amm::ID),
            position: pda(&[b"position", nft.pubkey().as_ref()], &cp_amm::ID),
            nft: pda(&[b"position_nft_account", nft.pubkey().as_ref()], &cp_amm::ID),
            pair: pair_key(&PRESET, &coin_key),
            lock: Pubkey::default(),
        };
        e.t = e.ctx.banks_client.get_sysvar::<Clock>().await.unwrap().unix_timestamp;
        let creator = e.creator.insecure_clone();
        let trader = e.trader.insecure_clone();

        let hex = include_str!("configs.txt").lines().chain(include_str!("config-1sol.txt").lines()).find_map(|l| l.strip_prefix(terms)?.strip_prefix(' ')).expect("terms in configs.txt");
        let make_config = Instruction {
            program_id: dbc::ID,
            accounts: dbc::client::accounts::CreateConfig {
                config: CONFIG, fee_claimer: authority(), leftover_receiver: authority(), quote_mint: WSOL,
                payer: creator.pubkey(), system_program: system_program::id(), event_authority: event(&dbc::ID), program: dbc::ID,
            }.to_account_metas(None),
            data: (0..hex.len()).step_by(2).map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap()).collect(),
        };
        let launch = ix(dbc::ID, dbc::client::accounts::InitializeVirtualPoolWithSplToken {
            config: CONFIG, pool_authority: DBC_AUTHORITY, creator: creator.pubkey(), base_mint: e.coin, quote_mint: WSOL,
            pool: e.vpool, base_vault: e.curve_vault(&e.coin), quote_vault: e.curve_vault(&WSOL),
            mint_metadata: pda(&[b"metadata", METAPLEX.as_ref(), e.coin.as_ref()], &METAPLEX), metadata_program: METAPLEX,
            payer: creator.pubkey(), token_quote_program: TOKEN, token_program: TOKEN, system_program: system_program::id(),
            event_authority: event(&dbc::ID), program: dbc::ID,
        }, dbc::client::args::InitializeVirtualPoolWithSplToken {
            params: dbc::types::InitializePoolParameters { name: "Test".into(), symbol: "TEST".into(), uri: "https://x.y/z".into() },
        });
        let mut all = vec![make_config, launch];
        all.extend(pair.map(|bin| e.pair_ix(PRESET, false, bin, &creator.pubkey())));
        e.send(&all, &creator, &[&key(1), &coin]).await.unwrap();
        e.fund(&trader, 5_000 * SOL).await;
        e.wait(120).await;
        // the last buyer may ask for more than is left: it is filled in part
        let buy = ix(dbc::ID, dbc::client::accounts::Swap2 {
            pool_authority: DBC_AUTHORITY, config: CONFIG, pool: e.vpool,
            input_token_account: ata(&trader.pubkey(), &WSOL), output_token_account: ata(&trader.pubkey(), &e.coin),
            base_vault: e.curve_vault(&e.coin), quote_vault: e.curve_vault(&WSOL), base_mint: e.coin, quote_mint: WSOL,
            payer: trader.pubkey(), token_base_program: TOKEN, token_quote_program: TOKEN, referral_token_account: None,
            event_authority: event(&dbc::ID), program: dbc::ID,
        }, dbc::client::args::Swap2 { params: dbc::types::SwapParameters2 { amount_0: 2_000 * SOL, amount_1: 0, swap_mode: 1 } });
        e.send(&[buy], &trader, &[]).await.unwrap();

        // anyone migrates
        let nft2 = Keypair::new();
        let mut migrate = ix(dbc::ID, dbc::client::accounts::MigrationDammV2 {
            virtual_pool: e.vpool, migration_metadata: system_program::id(), config: CONFIG, pool_authority: DBC_AUTHORITY,
            pool: e.pool, first_position_nft_mint: nft.pubkey(), first_position_nft_account: e.nft, first_position: e.position,
            second_position_nft_mint: Some(nft2.pubkey()),
            second_position_nft_account: Some(pda(&[b"position_nft_account", nft2.pubkey().as_ref()], &cp_amm::ID)),
            second_position: Some(pda(&[b"position", nft2.pubkey().as_ref()], &cp_amm::ID)),
            damm_pool_authority: DAMM_AUTHORITY, amm_program: cp_amm::ID, base_mint: e.coin, quote_mint: WSOL,
            token_a_vault: e.damm_vault(&e.coin), token_b_vault: e.damm_vault(&WSOL),
            base_vault: e.curve_vault(&e.coin), quote_vault: e.curve_vault(&WSOL), payer: trader.pubkey(),
            token_base_program: TOKEN, token_quote_program: TOKEN, token_2022_program: T22,
            damm_event_authority: event(&cp_amm::ID), system_program: system_program::id(),
        }, dbc::client::args::MigrationDammV2 {});
        migrate.accounts.push(AccountMeta::new_readonly(damm_config, false));
        e.send(&[migrate], &trader, &[&nft, &nft2]).await.unwrap();
        e
    }

    /// Migrated and registered, with a DLMM pool in which somebody else made a small deposit and traded.
    async fn ready(terms: &str) -> Env {
        let mut e = Env::launch(terms, Some(0)).await;
        let trader = e.trader.insecure_clone();
        e.register(e.pool, e.position, e.nft).await.unwrap();
        e.dlmm_follow(&trader).await;
        let keeper = e.keeper.insecure_clone();
        let (dev, coin) = (e.dev(), e.coin);
        e.atas(&keeper, &dev, &[coin, WSOL]).await;
        e
    }

    // ---------------------------------------------------------------- plumbing

    async fn send(&mut self, ixs: &[Instruction], payer: &Keypair, extra: &[&Keypair]) -> Res {
        let bh = self.ctx.get_new_latest_blockhash().await.unwrap();
        let mut signers = vec![payer];
        signers.extend_from_slice(extra);
        let mut all = vec![ComputeBudgetInstruction::set_compute_unit_limit(1_400_000)];
        all.extend_from_slice(ixs);
        let tx = Transaction::new_signed_with_payer(&all, Some(&payer.pubkey()), &signers, bh);
        self.ctx.banks_client.process_transaction(tx).await
    }

    /// As a v0 transaction with a lookup table of everything but the signer: (bytes, compute units).
    async fn send_v0(&mut self, i: Instruction, payer: &Keypair) -> (usize, u64) {
        let mut keys: Vec<Pubkey> = i.accounts.iter().filter(|m| !m.is_signer).map(|m| m.pubkey).collect();
        keys.sort();
        keys.dedup();
        println!("  {} accounts, {} in the lookup table", keys.len() + 3, keys.len());
        let table = Pubkey::new_unique();
        let data = AddressLookupTable { meta: LookupTableMeta { deactivation_slot: u64::MAX, ..Default::default() }, addresses: keys.clone().into() }
            .serialize_for_tests().unwrap();
        self.ctx.set_account(&table, &Account { lamports: SOL, data, owner: solana_sdk::address_lookup_table::program::id(), executable: false, rent_epoch: 0 }.into());
        let bh = self.ctx.get_new_latest_blockhash().await.unwrap();
        let ixs = [ComputeBudgetInstruction::set_compute_unit_limit(1_400_000), ComputeBudgetInstruction::set_compute_unit_price(1), i];
        let msg = v0::Message::try_compile(&payer.pubkey(), &ixs, &[AddressLookupTableAccount { key: table, addresses: keys }], bh).unwrap();
        let tx = VersionedTransaction::try_new(VersionedMessage::V0(msg), &[payer]).unwrap();
        let size = bincode::serialize(&tx).unwrap().len();
        let r = self.ctx.banks_client.process_transaction_with_metadata(tx).await.unwrap();
        r.result.unwrap();
        (size, r.metadata.unwrap().compute_units_consumed)
    }

    async fn wait(&mut self, secs: i64) {
        self.t += secs;
        let mut c: Clock = self.ctx.banks_client.get_sysvar().await.unwrap();
        c.unix_timestamp = self.t;
        self.ctx.set_sysvar(&c);
    }
    async fn data(&mut self, key: Pubkey) -> Option<Vec<u8>> {
        self.ctx.banks_client.get_account(key).await.unwrap().map(|a| a.data)
    }
    async fn pod<T: bytemuck::AnyBitPattern>(&mut self, key: Pubkey) -> T {
        bytemuck::pod_read_unaligned(&self.data(key).await.unwrap()[8..8 + std::mem::size_of::<T>()])
    }
    async fn bal(&mut self, key: Pubkey) -> u64 {
        self.data(key).await.map_or(0, |d| spl_token::state::Account::unpack(&d).unwrap().amount)
    }
    async fn lamports(&mut self, key: Pubkey) -> u64 {
        self.ctx.banks_client.get_balance(key).await.unwrap()
    }
    async fn atas(&mut self, payer: &Keypair, owner: &Pubkey, mints: &[Pubkey]) {
        let ixs: Vec<_> = mints.iter().map(|m| spl_associated_token_account::instruction::create_associated_token_account_idempotent(&payer.pubkey(), owner, m, &TOKEN)).collect();
        self.send(&ixs, payer, &[]).await.unwrap();
    }
    /// Token accounts and wrapped SOL for a wallet.
    async fn fund(&mut self, who: &Keypair, lamports: u64) {
        let coin = self.coin;
        self.atas(who, &who.pubkey(), &[coin, WSOL]).await;
        let to = ata(&who.pubkey(), &WSOL);
        self.send(&[system_instruction::transfer(&who.pubkey(), &to, lamports), spl_token::instruction::sync_native(&TOKEN, &to).unwrap()], who, &[]).await.unwrap();
    }
    async fn wallet(&mut self, lamports: u64) -> Keypair {
        let k = Keypair::new();
        let trader = self.trader.insecure_clone();
        self.send(&[system_instruction::transfer(&trader.pubkey(), &k.pubkey(), lamports + 10 * SOL)], &trader, &[]).await.unwrap();
        self.fund(&k, lamports).await;
        k
    }

    fn curve_vault(&self, mint: &Pubkey) -> Pubkey {
        pda(&[b"token_vault", mint.as_ref(), self.vpool.as_ref()], &dbc::ID)
    }
    fn damm_vault(&self, mint: &Pubkey) -> Pubkey {
        pda(&[b"token_vault", mint.as_ref(), self.pool.as_ref()], &cp_amm::ID)
    }
    fn dev(&self) -> Pubkey {
        pda(&[DEV_SEED, self.coin.as_ref()], &morph_grad::ID)
    }
    fn grad(&self) -> Pubkey {
        pda(&[GRAD_SEED, self.position.as_ref()], &morph_grad::ID)
    }
    fn reserve(&self, mint: &Pubkey) -> Pubkey {
        pda(&[self.pair.as_ref(), mint.as_ref()], &dlmm::ID)
    }
    fn array(&self, bin: i32) -> Pubkey {
        pda(&[b"bin_array", self.pair.as_ref(), &(bin.div_euclid(70) as i64).to_le_bytes()], &dlmm::ID)
    }
    /// Bin arrays from the bin `a` to the bin `b`, in that order.
    fn arrays(&self, a: i32, b: i32) -> Vec<AccountMeta> {
        let (i, j) = (a.div_euclid(70), b.div_euclid(70));
        let v: Vec<i32> = if i <= j { (i..=j).collect() } else { (j..=i).rev().collect() };
        v.into_iter().map(|k| AccountMeta::new(self.array(k * 70), false)).collect()
    }
    fn vault(&self, mint: &Pubkey) -> Pubkey {
        pda(&[morph_lock::VAULT_SEED, self.lock.as_ref(), mint.as_ref()], &LOCK_PROGRAM)
    }
    fn side(&self, seed: &[u8]) -> Pubkey {
        pda(&[seed, self.lock.as_ref()], &morph_grad::ID)
    }

    // ---------------------------------------------------------------- Meteora

    async fn unlocked(&mut self) -> u128 {
        let p = self.position;
        self.pod::<cp_amm::accounts::Position>(p).await.unlocked_liquidity
    }
    async fn damm_sqrt(&mut self) -> f64 {
        let p = self.pool;
        self.pod::<cp_amm::accounts::Pool>(p).await.sqrt_price as f64
    }
    /// SOL units per coin unit.
    async fn damm_price(&mut self) -> f64 {
        (self.damm_sqrt().await / 2f64.powi(64)).powi(2)
    }
    async fn active(&mut self) -> i32 {
        let p = self.pair;
        self.pod::<dlmm::accounts::LbPair>(p).await.active_id
    }
    fn bin_at(&self, price: f64) -> i32 {
        (price.ln() / (1.0 + STEP as f64 / 1e4).ln()).floor() as i32
    }
    async fn damm_swap(&mut self, who: &Keypair, buy: bool, amount: u64) -> Res {
        let (coin, w) = (ata(&who.pubkey(), &self.coin), ata(&who.pubkey(), &WSOL));
        let i = ix(cp_amm::ID, cp_amm::client::accounts::Swap {
            pool_authority: DAMM_AUTHORITY, pool: self.pool,
            input_token_account: if buy { w } else { coin }, output_token_account: if buy { coin } else { w },
            token_a_vault: self.damm_vault(&self.coin), token_b_vault: self.damm_vault(&WSOL), token_a_mint: self.coin, token_b_mint: WSOL,
            payer: who.pubkey(), token_a_program: TOKEN, token_b_program: TOKEN, referral_token_account: None,
            event_authority: event(&cp_amm::ID), program: cp_amm::ID,
        }, cp_amm::client::args::Swap { _params: cp_amm::types::SwapParameters { amount_in: amount, minimum_amount_out: 0 } });
        self.send(&[i], who, &[]).await
    }
    /// Trade DAMM to a price (fees are taken in SOL, on top of a buy). False if the wallet has too few coins.
    async fn damm_to(&mut self, who: &Keypair, price: f64) -> bool {
        let q = 2f64.powi(64);
        let p = self.pool;
        let pool: cp_amm::accounts::Pool = self.pod(p).await;
        let (l, a, b) = (pool.liquidity as f64 / q, pool.sqrt_price as f64 / q, price.sqrt());
        let (buy, amount) = if b > a { (true, l * (b - a) / 0.99) } else { (false, l * (1.0 / b - 1.0 / a)) };
        let have = self.bal(ata(&who.pubkey(), &if buy { WSOL } else { self.coin })).await;
        let amount = amount as u64;
        if amount > 0 {
            self.damm_swap(who, buy, amount.min(have)).await.unwrap();
        }
        amount <= have
    }

    /// What the site puts in a launch: the empty DLMM pool, at any price.
    fn pair_ix(&self, preset: Pubkey, reversed: bool, bin: i32, funder: &Pubkey) -> Instruction {
        let (x, y) = if reversed { (WSOL, self.coin) } else { (self.coin, WSOL) };
        let pair = pair_key(&preset, &self.coin);
        ix(dlmm::ID, dlmm::client::accounts::InitializeLbPair2 {
            lb_pair: pair, bin_array_bitmap_extension: None, token_mint_x: x, token_mint_y: y,
            reserve_x: pda(&[pair.as_ref(), x.as_ref()], &dlmm::ID), reserve_y: pda(&[pair.as_ref(), y.as_ref()], &dlmm::ID),
            oracle: pda(&[b"oracle", pair.as_ref()], &dlmm::ID), preset_parameter: preset, funder: *funder,
            token_badge_x: None, token_badge_y: None, token_program_x: TOKEN, token_program_y: TOKEN,
            system_program: system_program::id(), event_authority: event(&dlmm::ID), program: dlmm::ID,
        }, dlmm::client::args::InitializeLbPair2 { params: dlmm::types::InitializeLbPair2Params { active_id: bin, padding: [0; 96] } })
    }
    async fn make_pair(&mut self, preset: Pubkey, reversed: bool, bin: i32) -> Res {
        let trader = self.trader.insecure_clone();
        let i = self.pair_ix(preset, reversed, bin, &trader.pubkey());
        self.send(&[i], &trader, &[]).await
    }
    async fn make_arrays(&mut self, lo: i32, hi: i32) {
        let trader = self.trader.insecure_clone();
        for i in lo.div_euclid(70)..=hi.div_euclid(70) {
            let bin_array = self.array(i * 70);
            if self.data(bin_array).await.is_none() {
                let i = ix(dlmm::ID, dlmm::client::accounts::InitializeBinArray { lb_pair: self.pair, bin_array, funder: trader.pubkey(), system_program: system_program::id() },
                    dlmm::client::args::InitializeBinArray { index: i as i64 });
                self.send(&[i], &trader, &[]).await.unwrap();
            }
        }
    }
    /// Swap through up to `reach` bins (a swap fails when it runs out of liquidity).
    async fn dlmm_swap(&mut self, who: &Keypair, buy: bool, amount: u64, reach: i32) -> Res {
        let (coin, w) = (ata(&who.pubkey(), &self.coin), ata(&who.pubkey(), &WSOL));
        let a = self.active().await;
        let mut arrays = vec![];
        for m in self.arrays(a, if buy { a + reach } else { a - reach }) {
            if self.data(m.pubkey).await.is_some() {
                arrays.push(m);
            }
        }
        let mut i = ix(dlmm::ID, dlmm::client::accounts::Swap2 {
            lb_pair: self.pair, bin_array_bitmap_extension: None, reserve_x: self.reserve(&self.coin), reserve_y: self.reserve(&WSOL),
            user_token_in: if buy { w } else { coin }, user_token_out: if buy { coin } else { w }, token_x_mint: self.coin, token_y_mint: WSOL,
            oracle: pda(&[b"oracle", self.pair.as_ref()], &dlmm::ID), host_fee_in: None, user: who.pubkey(),
            token_x_program: TOKEN, token_y_program: TOKEN, memo_program: morph_lock::MEMO_ID, event_authority: event(&dlmm::ID), program: dlmm::ID,
        }, dlmm::client::args::Swap2 { amount_in: amount, min_amount_out: 0, remaining_accounts_info: slices() });
        i.accounts.extend(arrays);
        self.send(&[i], who, &[]).await
    }
    /// Liquidity from somebody who isn't Morph.
    async fn offer(&mut self, who: &Keypair, lo: i32, hi: i32, x: u64, y: u64) {
        let active = self.active().await;
        let position = Keypair::new();
        let open = ix(dlmm::ID, dlmm::client::accounts::InitializePosition {
            payer: who.pubkey(), position: position.pubkey(), lb_pair: self.pair, owner: who.pubkey(), system_program: system_program::id(),
            rent: solana_sdk::sysvar::rent::id(), event_authority: event(&dlmm::ID), program: dlmm::ID,
        }, dlmm::client::args::InitializePosition { lower_bin_id: lo, width: hi - lo + 1 });
        let mut add = ix(dlmm::ID, dlmm::client::accounts::AddLiquidityByStrategy2 {
            position: position.pubkey(), lb_pair: self.pair, bin_array_bitmap_extension: None,
            user_token_x: ata(&who.pubkey(), &self.coin), user_token_y: ata(&who.pubkey(), &WSOL),
            reserve_x: self.reserve(&self.coin), reserve_y: self.reserve(&WSOL), token_x_mint: self.coin, token_y_mint: WSOL,
            sender: who.pubkey(), token_x_program: TOKEN, token_y_program: TOKEN, event_authority: event(&dlmm::ID), program: dlmm::ID,
        }, dlmm::client::args::AddLiquidityByStrategy2 {
            liquidity_parameter: dlmm::types::LiquidityParameterByStrategy {
                amount_x: x, amount_y: y, active_id: active, max_active_bin_slippage: 0,
                strategy_parameters: dlmm::types::StrategyParameters {
                    min_bin_id: lo, max_bin_id: hi, strategy_type: dlmm::types::StrategyType::SpotImBalanced, parameteres: [0; 64],
                },
            },
            remaining_accounts_info: slices(),
        });
        add.accounts.extend(self.arrays(lo, hi));
        self.send(&[open, add], who, &[&position]).await.unwrap();
    }
    /// Trade DLMM until its active bin is `target`.
    async fn dlmm_to(&mut self, who: &Keypair, target: i32) {
        // over empty bins, DLMM lets anyone move the price
        let a = self.active().await;
        let mut some = vec![];
        for bin in [a, target] {
            let k = self.array(bin);
            some.push(self.data(k).await.map(|_| k));
        }
        let jump = ix(dlmm::ID, dlmm::client::accounts::GoToABin {
            lb_pair: self.pair, bin_array_bitmap_extension: None, from_bin_array: some[0], to_bin_array: some[1],
            event_authority: event(&dlmm::ID), program: dlmm::ID,
        }, dlmm::client::args::GoToABin { bin_id: target });
        if a == target || self.send(&[jump], who, &[]).await.is_ok() {
            return;
        }
        let reach = (target - a).abs() + 140;
        self.make_arrays(a.min(target), a.max(target)).await;
        // something to trade against when the price gets there
        {
            let up = target > a;
            let coins = (0.1e9 / self.damm_price().await) as u64;
            self.offer(who, target, target, if up { coins } else { 0 }, if up { 0 } else { SOL / 10 }).await;
        }
        let (mut size, mut was) = (SOL / 10, target > a);
        for _ in 0..400 {
            let a = self.active().await;
            if a == target {
                return;
            }
            let buy = target > a;
            if buy != was {
                (size, was) = ((size / 4).max(1_000), buy); // went past it
            }
            // `size` is in lamports either way
            let amount = if buy { size } else { (size as f64 / self.damm_price().await) as u64 };
            let have = self.bal(ata(&who.pubkey(), &if buy { WSOL } else { self.coin })).await;
            match self.dlmm_swap(who, buy, amount.min(have), reach).await {
                Ok(()) => size = size * 3 / 2,
                Err(_) => size = (size / 2).max(1_000),
            }
        }
        panic!("DLMM stuck at {} on the way to {target}", self.active().await);
    }
    /// Somebody who isn't Morph: bring DLMM to DAMM's price, leave some SOL + coins around it, and trade after a quiet spell.
    async fn dlmm_follow(&mut self, who: &Keypair) {
        let price = self.damm_price().await;
        let target = self.bin_at(price);
        self.make_arrays(target - 85, target + 85).await;
        self.dlmm_to(who, target).await;
        // about 0.6% of what is in DAMM on each side, so it stays small next to a small coin too
        let sol = self.bal(self.damm_vault(&WSOL)).await / 170;
        let coins = (sol as f64 / price) as u64;
        self.offer(who, target - 5, target + 5, coins, sol).await;
        self.wait(301).await;
        self.dlmm_swap(who, true, SOL / 1000, 70).await.unwrap();
    }

    // ---------------------------------------------------------------- morph-grad

    async fn register(&mut self, pool: Pubkey, position: Pubkey, nft: Pubkey) -> Res {
        let who = self.trader.insecure_clone();
        let i = ix(morph_grad::ID, morph_grad::accounts::Register {
            payer: who.pubkey(), grad: pda(&[GRAD_SEED, position.as_ref()], &morph_grad::ID), virtual_pool: self.vpool, config: CONFIG,
            damm_config: self.damm_config, pool, position, position_nft_account: nft, authority: authority(), system_program: system_program::id(),
        }, morph_grad::instruction::Register {});
        self.send(&[i], &who, &[]).await
    }
    async fn observe(&mut self, who: &Keypair) -> Res {
        let i = ix(morph_grad::ID, morph_grad::accounts::Observe { keeper: who.pubkey(), grad: self.grad(), pool: self.pool }, morph_grad::instruction::Observe {});
        self.send(&[i], who, &[]).await
    }
    async fn readings(&mut self, n: usize) {
        let keeper = self.keeper.insecure_clone();
        for _ in 0..n {
            self.wait(MIN_GAP).await;
            self.observe(&keeper).await.unwrap();
        }
    }
    fn lock_key(&self, id: u64) -> Pubkey {
        pda(&[morph_lock::LOCK_SEED, self.pair.as_ref(), self.dev().as_ref(), &id.to_le_bytes()], &LOCK_PROGRAM)
    }
    /// Uses the keeper; `self.lock` becomes the new lock.
    fn open_ix(&mut self, id: u64) -> Instruction {
        self.lock = self.lock_key(id);
        ix(morph_grad::ID, morph_grad::accounts::OpenLock {
            keeper: self.keeper.pubkey(), grad: self.grad(), pool: self.pool, lb_pair: self.pair,
            dev: self.dev(), lock: self.lock, mint_x: self.coin, mint_y: WSOL, vault_x: self.vault(&self.coin), vault_y: self.vault(&WSOL),
            dev_x: ata(&self.dev(), &self.coin), dev_y: ata(&self.dev(), &WSOL), sol_position: self.side(SOL_SEED), coin_position: self.side(COIN_SEED),
            dlmm_event_authority: event(&dlmm::ID), dlmm_program: dlmm::ID, lock_program: LOCK_PROGRAM, token_program: TOKEN,
            system_program: system_program::id(), rent: solana_sdk::sysvar::rent::id(),
        }, morph_grad::instruction::OpenLock { id })
    }
    async fn open(&mut self, id: u64) -> Res {
        let keeper = self.keeper.insecure_clone();
        let i = self.open_ix(id);
        self.send(&[i], &keeper, &[]).await
    }
    async fn record(&mut self) -> Grad {
        let d = self.data(self.grad()).await.unwrap();
        Grad::try_deserialize(&mut d.as_slice()).unwrap()
    }
    async fn move_ix(&mut self, liquidity: u128) -> Instruction {
        let g = self.record().await;
        let bins = self.arrays(g.sol_top - BINS + 1, g.coin_bottom + BINS - 1);
        let mut i = ix(morph_grad::ID, morph_grad::accounts::MoveLiquidity {
            keeper: self.keeper.pubkey(), grad: self.grad(), authority: authority(), pool: self.pool, position: self.position, position_nft_account: self.nft,
            token_a_vault: self.damm_vault(&self.coin), token_b_vault: self.damm_vault(&WSOL), damm_authority: DAMM_AUTHORITY,
            damm_event_authority: event(&cp_amm::ID), damm_program: cp_amm::ID, lb_pair: self.pair,
            reserve_x: self.reserve(&self.coin), reserve_y: self.reserve(&WSOL), dlmm_event_authority: event(&dlmm::ID), dlmm_program: dlmm::ID,
            dev: self.dev(), lock: self.lock, vault_x: self.vault(&self.coin), vault_y: self.vault(&WSOL),
            sol_position: self.side(SOL_SEED), coin_position: self.side(COIN_SEED), mint_x: self.coin, mint_y: WSOL,
            lock_program: LOCK_PROGRAM, memo_program: morph_lock::MEMO_ID, token_program: TOKEN,
        }, morph_grad::instruction::MoveLiquidity { liquidity, bin_arrays: bins.len() as u8 });
        i.accounts.extend(bins);
        i
    }
    async fn move_liquidity(&mut self, liquidity: u128) -> Res {
        let keeper = self.keeper.insecure_clone();
        let i = self.move_ix(liquidity).await;
        self.send(&[i], &keeper, &[]).await
    }
    async fn lock_in_place(&mut self) -> Res {
        let who = self.trader.insecure_clone();
        let i = ix(morph_grad::ID, morph_grad::accounts::LockInPlace {
            grad: self.grad(), authority: authority(), pool: self.pool, position: self.position, position_nft_account: self.nft,
            damm_event_authority: event(&cp_amm::ID), damm_program: cp_amm::ID,
        }, morph_grad::instruction::LockInPlace {});
        self.send(&[i], &who, &[]).await
    }
    /// (SOL, coin) a DLMM position holds, from its shares of each bin.
    async fn holds(&mut self, position: Pubkey) -> (f64, f64) {
        let p: dlmm::accounts::PositionV2 = self.pod(position).await;
        let (mut y, mut x) = (0.0, 0.0);
        for m in self.arrays(p.lower_bin_id, p.upper_bin_id) {
            let a: dlmm::accounts::BinArray = self.pod(m.pubkey).await;
            for bin in p.lower_bin_id..=p.upper_bin_id {
                if bin.div_euclid(70) as i64 == a.index {
                    let b = a.bins[bin.rem_euclid(70) as usize];
                    if b.liquidity_supply > 0 {
                        let share = p.liquidity_shares[(bin - p.lower_bin_id) as usize] as f64 / b.liquidity_supply as f64;
                        y += share * b.amount_y as f64;
                        x += share * b.amount_x as f64;
                    }
                }
            }
        }
        (y, x)
    }
    async fn lock_holds(&mut self) -> (f64, f64) {
        let (a, b) = (self.holds(self.side(SOL_SEED)).await, self.holds(self.side(COIN_SEED)).await);
        (a.0 + b.0, a.1 + b.1)
    }
    async fn split(&mut self, mint: Pubkey, from: Pubkey, signer: Pubkey, creator_to: Pubkey, treasury_to: Pubkey) -> Res {
        let who = self.trader.insecure_clone();
        let i = ix(morph_grad::ID, morph_grad::accounts::SplitFees { virtual_pool: self.vpool, mint, from, signer, creator_to, treasury_to, token_program: TOKEN },
            morph_grad::instruction::SplitFees {});
        self.send(&[i], &who, &[]).await
    }
    /// Sell every coin a wallet has, in slices, each where the price is better.
    async fn dump(&mut self, who: &Keypair) {
        let from = ata(&who.pubkey(), &self.coin);
        let slice = self.bal(from).await / 40 + 1;
        loop {
            let have = self.bal(from).await;
            if have < 1_000 {
                return;
            }
            let dlmm = bin_price(self.active().await, STEP).unwrap() as f64 / 2f64.powi(64);
            let better = dlmm > self.damm_price().await;
            if !(better && self.dlmm_swap(who, false, slice.min(have), 200).await.is_ok()) {
                self.damm_swap(who, false, slice.min(have)).await.unwrap();
            }
        }
    }
}

/// The same settings at an address we don't allow.
fn other_preset() -> Pubkey {
    key(99).pubkey()
}

// ---------------------------------------------------------------- tests

const HAS_ONE: u32 = 2001;
const SEEDS: u32 = 2006;

fn claim_pool_ix(e: &Env, to: Pubkey) -> Instruction {
    ix(morph_grad::ID, morph_grad::accounts::ClaimPool {
        authority: authority(), dev: e.dev(), dev_x: ata(&to, &e.coin), dev_y: ata(&to, &WSOL), mint_x: e.coin, mint_y: WSOL,
        pool: e.pool, position: e.position, position_nft_account: e.nft, token_a_vault: e.damm_vault(&e.coin), token_b_vault: e.damm_vault(&WSOL),
        damm_authority: DAMM_AUTHORITY, damm_event_authority: event(&cp_amm::ID), damm_program: cp_amm::ID, token_program: TOKEN,
    }, morph_grad::instruction::ClaimPoolFees {})
}
fn claim_curve_accounts(e: &Env, to: Pubkey) -> morph_grad::accounts::ClaimCurve {
    morph_grad::accounts::ClaimCurve {
        authority: authority(), treasury_x: ata(&to, &e.coin), treasury_y: ata(&to, &WSOL), mint_x: e.coin, mint_y: WSOL, config: CONFIG,
        virtual_pool: e.vpool, base_vault: e.curve_vault(&e.coin), quote_vault: e.curve_vault(&WSOL), dbc_authority: DBC_AUTHORITY,
        dbc_event_authority: event(&dbc::ID), dbc_program: dbc::ID, token_program: TOKEN,
    }
}
/// Anyone claims the lock's fees from both positions; they go to the coin's fee accounts.
async fn claim_lock(e: &mut Env) {
    let (trader, coin, dev, lock) = (e.trader.insecure_clone(), e.coin, e.dev(), e.lock);
    let dev_y = ata(&dev, &WSOL);
    for seed in [SOL_SEED, COIN_SEED] {
        let p: dlmm::accounts::PositionV2 = e.pod(e.side(seed)).await;
        let mut i = ix(LOCK_PROGRAM, morph_lock::accounts::ClaimFees {
            lock, position: e.side(seed), lb_pair: e.pair, reserve_x: e.reserve(&coin), reserve_y: e.reserve(&WSOL), dev_x: ata(&dev, &coin), dev_y,
            mint_x: coin, mint_y: WSOL, token_x_program: TOKEN, token_y_program: TOKEN, memo_program: morph_lock::MEMO_ID,
            event_authority: event(&dlmm::ID), dlmm_program: dlmm::ID,
        }, morph_lock::instruction::ClaimFees { min_bin_id: p.lower_bin_id, max_bin_id: p.upper_bin_id });
        i.accounts.extend(e.arrays(p.lower_bin_id, p.upper_bin_id));
        e.send(&[i], &trader, &[]).await.unwrap();
    }
}
fn set_keeper_ix(e: &Env, owner: &Keypair, to: Pubkey) -> Instruction {
    ix(morph_grad::ID, morph_grad::accounts::SetKeeper { owner: owner.pubkey(), mint: e.coin, dev: e.dev(), lock: e.lock, lock_program: LOCK_PROGRAM },
        morph_grad::instruction::SetKeeper { keeper: to })
}
/// The keeper moves the SOL in the top 5 bins of the SOL position lower.
async fn reshape(e: &mut Env, who: &Keypair) -> Res {
    use morph_lock::{AddOp, BinSlice, RemoveOp};
    let g = e.record().await;
    let a = e.active().await;
    let (top, low) = (g.sol_top, g.sol_top - 20);
    let bins = e.arrays(low, top);
    let all = BinSlice { start: 0, len: bins.len() as u8 };
    let mut i = ix(LOCK_PROGRAM, morph_lock::accounts::Reshape {
        operator: who.pubkey(), lock: e.lock, lb_pair: e.pair, bin_array_bitmap_extension: None, vault_x: e.vault(&e.coin), vault_y: e.vault(&WSOL),
        reserve_x: e.reserve(&e.coin), reserve_y: e.reserve(&WSOL), mint_x: e.coin, mint_y: WSOL, token_x_program: TOKEN, token_y_program: TOKEN,
        memo_program: morph_lock::MEMO_ID, event_authority: event(&dlmm::ID), dlmm_program: dlmm::ID,
    }, morph_lock::instruction::Reshape {
        n_positions: 1,
        removes: vec![RemoveOp { pos: 0, from_bin_id: top - 4, to_bin_id: top, bps_to_remove: 10_000, bins: all }],
        adds: vec![AddOp { pos: 0, bins: all, params: morph_lock::dlmm::types::LiquidityParameterByStrategy {
            amount_x: 0, amount_y: u64::MAX, active_id: a, max_active_bin_slippage: 0,
            strategy_parameters: morph_lock::dlmm::types::StrategyParameters {
                min_bin_id: low, max_bin_id: top - 5, strategy_type: morph_lock::dlmm::types::StrategyType::SpotImBalanced, parameteres: [0; 64],
            },
        } }],
    });
    i.accounts.push(AccountMeta::new(e.side(SOL_SEED), false));
    i.accounts.extend(bins);
    e.send(&[i], who, &[]).await
}

#[tokio::test]
async fn full_path_fees_and_wrong_callers() {
    // the lock here is at its mainnet address, as in the deployed program
    assert!(include_str!("../../../lock-mainnet.json").contains(&LOCK_PROGRAM.to_string()) && morph_lock::ID == LOCK_PROGRAM);
    let mut e = Env::ready("site").await;
    let (keeper, trader, owner, treasury) = (e.keeper.insecure_clone(), e.trader.insecure_clone(), key(4), TREASURY);
    let (coin, dev) = (e.coin, e.dev());
    let sol_before = e.bal(e.damm_vault(&WSOL)).await;
    let coins_before = e.bal(e.damm_vault(&coin)).await;
    println!("migrated: {:.4} SOL + {:.0} coins in DAMM", sol(sol_before), coins_before as f64 / 1e6);

    // readings: keeper only, spaced, all 12
    err(e.observe(&trader).await, grad(GradError::NotKeeper));
    e.readings(11).await;
    err(e.observe(&keeper).await, grad(GradError::TooSoon));
    err(e.open(1).await, grad(GradError::NotReady));
    e.readings(1).await;

    // strangers can't open; a wrong lock, dev or preset is refused
    let mut i = e.open_ix(1);
    i.accounts[0] = AccountMeta::new(trader.pubkey(), true);
    err(e.send(&[i], &trader, &[]).await, grad(GradError::NotKeeper));
    let mut i = e.open_ix(1);
    i.accounts[4].pubkey = trader.pubkey();
    err(e.send(&[i], &keeper, &[]).await, SEEDS);

    // somebody sends SOL to the addresses first: no obstacle
    let lock = e.lock_key(1);
    let poke: Vec<_> = [lock, dev, pda(&[SOL_SEED, lock.as_ref()], &morph_grad::ID), pda(&[morph_lock::VAULT_SEED, lock.as_ref(), WSOL.as_ref()], &LOCK_PROGRAM)]
        .iter().map(|k| system_instruction::transfer(&trader.pubkey(), k, 1_000_000)).collect();
    e.send(&poke, &trader, &[]).await.unwrap();

    let i = e.open_ix(1);
    let before = e.lamports(keeper.pubkey()).await;
    let (size, cu) = e.send_v0(i, &keeper).await;
    println!("open_lock: {size} bytes, {cu} CU without our two native programs, {:.4} SOL rent", sol(before - e.lamports(keeper.pubkey()).await));

    // every account of a move is pinned
    let all = e.unlocked().await;
    let good = e.move_ix(all).await;
    let mut bad = good.clone();
    bad.accounts[0] = AccountMeta::new_readonly(trader.pubkey(), true);
    err(e.send(&[bad], &trader, &[]).await, grad(GradError::NotKeeper));
    for (n, what, code) in [
        (3, "pool", HAS_ONE), (4, "position", HAS_ONE), (17, "lock", HAS_ONE), (18, "vault x", SEEDS), (19, "vault y", SEEDS),
        (20, "sol position", SEEDS), (21, "coin position", SEEDS), (11, "pair", grad(GradError::WrongPool)),
    ] {
        let mut bad = good.clone();
        // a real account of the right type where that matters
        bad.accounts[n].pubkey = match n { 18 => ata(&trader.pubkey(), &coin), 19 => ata(&trader.pubkey(), &WSOL), _ => trader.pubkey() };
        println!("  wrong {what}");
        err(e.send(&[bad], &keeper, &[]).await, code);
    }
    // missing bin arrays: DLMM fails half way, and the DAMM removal is undone with it
    let mut bad = good.clone();
    bad.accounts.truncate(bad.accounts.len() - 3);
    bad.data = morph_grad::instruction::MoveLiquidity { liquidity: all, bin_arrays: 0 }.data();
    e.send(&[bad], &keeper, &[]).await.unwrap_err();
    assert_eq!(e.unlocked().await, all);
    assert_eq!(e.bal(e.damm_vault(&WSOL)).await, sol_before);

    // the 90%, in one move
    let (size, cu) = e.send_v0(good, &keeper).await;
    println!("move_liquidity, all 90% at once: {size} bytes, {cu} CU without our two native programs");
    let (s, c) = e.lock_holds().await;
    let (vx, vy) = (e.bal(e.vault(&coin)).await, e.bal(e.vault(&WSOL)).await);
    println!("lock holds {:.4} SOL + {:.0} coins; idle dust {vy} lamports, {vx} coin units", s / 1e9, c / 1e6);
    assert!(s > 0.899 * sol_before as f64 && c > 0.899 * coins_before as f64);
    assert!(vx <= DUST && vy <= DUST);
    let l = morph_lock::Lock::try_deserialize(&mut e.data(lock).await.unwrap().as_slice()).unwrap();
    assert!(l.sealed && l.unlock_at == i64::MAX && l.keeper == KEEPER && l.dev == dev);

    // again: nothing left to move
    assert_eq!(e.unlocked().await, 0);
    e.move_liquidity(all).await.unwrap_err();
    e.move_liquidity(1).await.unwrap_err();
    // and the locked 10% can't be touched
    let p: cp_amm::accounts::Position = e.pod(e.position).await;
    assert!(p.permanent_locked_liquidity > all / 10);

    // the keeper re-morphs; the owner can only swap the keeper
    reshape(&mut e, &keeper).await.unwrap();
    let new = e.wallet(SOL).await;
    let i = set_keeper_ix(&e, &keeper, new.pubkey());
    err(e.send(&[i], &keeper, &[]).await, grad(GradError::NotOwner));
    let i = set_keeper_ix(&e, &owner, new.pubkey());
    e.send(&[i], &owner, &[]).await.unwrap();
    err(reshape(&mut e, &keeper).await, 6014);
    err(reshape(&mut e, &owner).await, 6014);
    let i = set_keeper_ix(&e, &owner, KEEPER);
    e.send(&[i], &owner, &[]).await.unwrap();

    // ---- fees: trades in both pools, then everything is collected
    e.damm_swap(&trader, true, 10 * SOL).await.unwrap();
    e.damm_swap(&trader, false, 20_000_000 * 1_000_000).await.unwrap();
    e.dlmm_swap(&trader, true, 20 * SOL, 140).await.unwrap();
    e.dlmm_swap(&trader, false, 30_000_000 * 1_000_000, 140).await.unwrap();
    let creator = e.creator.pubkey();
    e.atas(&trader, &creator, &[coin, WSOL]).await;
    e.atas(&trader, &treasury, &[coin, WSOL]).await;
    e.atas(&trader, &authority(), &[coin]).await;

    // nobody can point a claim at themselves
    let i = claim_pool_ix(&e, trader.pubkey());
    err(e.send(&[i], &trader, &[]).await, 2015);
    let i = ix(morph_grad::ID, claim_curve_accounts(&e, trader.pubkey()), morph_grad::instruction::ClaimCurveFees {});
    err(e.send(&[i], &trader, &[]).await, 2015);
    for to in [trader.pubkey(), dev, creator] {
        let i = ix(morph_grad::ID, claim_curve_accounts(&e, to), morph_grad::instruction::ClaimSurplus {});
        err(e.send(&[i], &trader, &[]).await, 2015);
    }

    let dev_y = ata(&dev, &WSOL);
    let mut last = 0;
    let mut got = |what: &str, now: u64| { println!("  {what}: {:.6} SOL", sol(now - last)); let d = now - last; last = now; d };
    let i = claim_pool_ix(&e, dev);
    e.send(&[i], &trader, &[]).await.unwrap();
    assert!(got("DAMM fees", e.bal(dev_y).await) > 0);
    claim_lock(&mut e).await;
    assert!(got("lock fees", e.bal(dev_y).await) > 0);
    let i = ix(dbc::ID, dbc::client::accounts::WithdrawLeftover {
        pool_authority: DBC_AUTHORITY, config: CONFIG, virtual_pool: e.vpool, token_base_account: ata(&authority(), &coin), base_vault: e.curve_vault(&coin),
        base_mint: coin, leftover_receiver: authority(), token_base_program: TOKEN, event_authority: event(&dbc::ID), program: dbc::ID,
    }, dbc::client::args::WithdrawLeftover {});
    e.send(&[i], &trader, &[]).await.unwrap();
    println!("  leftover: {} coin units, dev coins {}", e.bal(ata(&authority(), &coin)).await, e.bal(ata(&dev, &coin)).await);

    // split: only creator + treasury, half each
    let mine = trader.pubkey();
    err(e.split(WSOL, dev_y, dev, ata(&mine, &WSOL), ata(&treasury, &WSOL)).await, grad(GradError::WrongReceiver));
    err(e.split(WSOL, dev_y, dev, ata(&creator, &WSOL), ata(&mine, &WSOL)).await, 2015);
    err(e.split(WSOL, ata(&mine, &WSOL), mine, ata(&creator, &WSOL), ata(&treasury, &WSOL)).await, grad(GradError::WrongSource));
    err(e.split(WSOL, e.vault(&WSOL), lock, ata(&creator, &WSOL), ata(&treasury, &WSOL)).await, grad(GradError::WrongSource));
    for (mint, from, signer) in [(WSOL, dev_y, dev), (coin, ata(&dev, &coin), dev), (coin, ata(&authority(), &coin), authority())] {
        let (c, t) = (ata(&creator, &mint), ata(&treasury, &mint));
        let (total, c0, t0) = (e.bal(from).await, e.bal(c).await, e.bal(t).await);
        e.split(mint, from, signer, c, t).await.unwrap();
        let (dc, dt) = (e.bal(c).await - c0, e.bal(t).await - t0);
        println!("  split {total}: creator {dc}, treasury {dt}");
        assert!(dc + dt == total && dt - dc <= 1 && e.bal(from).await == 0);
    }
    // the lock kept its principal through all of that (it earned, and traded coin for SOL)
    let (s2, c2) = e.lock_holds().await;
    println!("lock after the trades: {:.4} SOL + {:.0} coins", s2 / 1e9, c2 / 1e6);

    // rent that comes back to dev goes to Morph
    let (back, t0) = (e.lamports(dev).await, e.lamports(treasury).await);
    let rent = |t: Pubkey| ix(morph_grad::ID, morph_grad::accounts::SweepRent { mint: coin, dev, treasury: t, system_program: system_program::id() }, morph_grad::instruction::SweepRent {});
    err(e.send(&[rent(mine)], &trader, &[]).await, 2012);
    e.send(&[rent(treasury)], &trader, &[]).await.unwrap();
    assert!(back > 0 && e.lamports(treasury).await == t0 + back);

    // the fallback has nothing to do any more
    e.wait(8 * DAY).await;
    e.lock_in_place().await.unwrap(); // locks nothing
    assert_eq!(e.lock_holds().await, (s2, c2));
}

#[tokio::test]
async fn stopping_anywhere_strands_nothing() {
    let mut e = Env::ready("site").await;
    let keeper = e.keeper.insecure_clone();
    let coin = e.coin;
    let all = e.unlocked().await;
    let total = e.bal(e.damm_vault(&WSOL)).await;

    // stop after the lock is opened: its hour passes, the 90% never moved
    e.readings(12).await;
    e.open(1).await.unwrap();
    let first = e.lock;
    e.readings(12).await;
    err(e.move_liquidity(all).await, LOCK_SEALED);
    assert!(e.unlocked().await == all && e.bal(e.vault(&WSOL)).await == 0 && e.bal(e.damm_vault(&WSOL)).await == total);

    // a new lock; stop after a third
    e.open(2).await.unwrap();
    let mut old = e.move_ix(all).await;
    old.accounts[17].pubkey = first; // the old lock can't be filled by mistake
    err(e.send(&[old], &keeper, &[]).await, HAS_ONE);
    e.move_liquidity(all / 3).await.unwrap();
    let second = (e.lock_holds().await, e.lock);
    e.readings(12).await;
    err(e.move_liquidity(all / 3).await, LOCK_SEALED);
    assert_eq!(e.unlocked().await, all - all / 3);
    assert_eq!(e.lock_holds().await, second.0);
    // that lock works as it is: the keeper can re-morph what it holds
    reshape(&mut e, &keeper).await.unwrap();

    // a third lock with the next third
    e.open(3).await.unwrap();
    e.move_liquidity(all / 3).await.unwrap();
    let third = e.lock_holds().await;
    let left = e.unlocked().await;
    println!("locked: {:.3} + {:.3} SOL in two locks; {:.1}% of the 90% still in DAMM", second.0 .0 / 1e9, third.0 / 1e9, left as f64 / all as f64 * 100.0);
    err(e.lock_in_place().await, grad(GradError::TooEarly));

    // after 7 days anyone locks the rest where it is, but not while the keeper is placing
    e.wait(7 * DAY - 13 * 3600).await;
    err(e.lock_in_place().await, grad(GradError::TooEarly));
    e.wait(12 * 3600).await;
    let trader = e.trader.insecure_clone();
    e.dlmm_swap(&trader, true, SOL / 1000, 70).await.unwrap();
    e.readings(12).await;
    e.open(4).await.unwrap();
    err(e.lock_in_place().await, grad(GradError::StillPlacing));
    e.move_liquidity(left / 2).await.unwrap(); // in progress and not cut short
    e.wait(3_600).await;
    e.lock_in_place().await.unwrap();
    let p: cp_amm::accounts::Position = e.pod(e.position).await;
    assert_eq!(p.unlocked_liquidity, 0);
    println!("locked in place: {:.1}% of the pool's liquidity", p.permanent_locked_liquidity as f64 / e.pod::<cp_amm::accounts::Pool>(e.pool).await.liquidity as f64 * 100.0);
    e.move_liquidity(1).await.unwrap_err();
    // nothing idle in any lock
    for id in 1..=4 {
        e.lock = e.lock_key(id);
        assert!(e.bal(e.vault(&WSOL)).await <= DUST + 40 && e.bal(e.vault(&coin)).await <= DUST + 40);
    }
}

#[tokio::test]
async fn blocked_reference_then_lock_in_place() {
    let mut e = Env::ready("site").await;
    let trader = e.trader.insecure_clone();
    let a = e.active().await;
    e.readings(11).await;
    // the griefer: trade 3 bins up, wait until the reference follows, come straight back
    e.dlmm_to(&trader, a + 3).await;
    e.wait(301).await;
    e.dlmm_swap(&trader, true, 10_000, 70).await.unwrap();
    e.dlmm_to(&trader, a).await;
    e.wait(40).await;
    let keeper = e.keeper.insecure_clone();
    e.observe(&keeper).await.unwrap();
    e.open(1).await.unwrap();
    let all = e.unlocked().await;
    for _ in 0..3 {
        // and cross a bin inside every filter period so it never resets
        e.wait(200).await;
        e.dlmm_to(&trader, a + 1).await;
        e.dlmm_to(&trader, a).await;
        err(e.move_liquidity(all).await, LOCK_PRICE_MOVED);
    }
    assert_eq!(e.unlocked().await, all);
    e.wait(7 * DAY).await;
    e.lock_in_place().await.unwrap();
    assert_eq!(e.unlocked().await, 0);
}

#[tokio::test]
async fn fake_positions_and_pools() {
    let mut e = Env::launch("site", None).await;
    let (trader, owner) = (e.trader.insecure_clone(), authority());
    // a real position in the real pool, sent to us, but not the migration's
    let mint = Keypair::new();
    let (position, nft) = (pda(&[b"position", mint.pubkey().as_ref()], &cp_amm::ID), pda(&[b"position_nft_account", mint.pubkey().as_ref()], &cp_amm::ID));
    let make = ix(cp_amm::ID, cp_amm::client::accounts::CreatePosition {
        owner: trader.pubkey(), position_nft_mint: mint.pubkey(), position_nft_account: nft, pool: e.pool, position, pool_authority: DAMM_AUTHORITY,
        payer: trader.pubkey(), token_program: T22, system_program: system_program::id(), event_authority: event(&cp_amm::ID), program: cp_amm::ID,
    }, cp_amm::client::args::CreatePosition {});
    let liquidity = e.unlocked().await / 100;
    let add = ix(cp_amm::ID, cp_amm::client::accounts::AddLiquidity {
        pool: e.pool, position, token_a_account: ata(&trader.pubkey(), &e.coin), token_b_account: ata(&trader.pubkey(), &WSOL),
        token_a_vault: e.damm_vault(&e.coin), token_b_vault: e.damm_vault(&WSOL), token_a_mint: e.coin, token_b_mint: WSOL, position_nft_account: nft,
        signer: trader.pubkey(), token_a_program: TOKEN, token_b_program: TOKEN, event_authority: event(&cp_amm::ID), program: cp_amm::ID,
    }, cp_amm::client::args::AddLiquidity { params: cp_amm::types::AddLiquidityParameters { liquidity_delta: liquidity, token_a_amount_threshold: u64::MAX, token_b_amount_threshold: u64::MAX } });
    let give = anchor_spl::token_2022::spl_token_2022::instruction::set_authority(&T22, &nft, Some(&owner),
        anchor_spl::token_2022::spl_token_2022::instruction::AuthorityType::AccountOwner, &trader.pubkey(), &[]).unwrap();
    e.send(&[make, add, give], &trader, &[&mint]).await.unwrap();
    err(e.register(e.pool, position, nft).await, grad(GradError::WrongPosition));
    // the real position with the fake one's NFT
    err(e.register(e.pool, e.position, nft).await, grad(GradError::WrongPosition));

    // a look-alike pool of the same coin, its position given to us
    let mint = Keypair::new();
    let fake = pda(&[b"cpool", e.coin.max(WSOL).as_ref(), e.coin.min(WSOL).as_ref()], &cp_amm::ID);
    let (position, nft) = (pda(&[b"position", mint.pubkey().as_ref()], &cp_amm::ID), pda(&[b"position_nft_account", mint.pubkey().as_ref()], &cp_amm::ID));
    let mut fee = [0u8; 27];
    fee[..8].copy_from_slice(&10_000_000u64.to_le_bytes());
    let real: cp_amm::accounts::Pool = e.pod(e.pool).await;
    let make = ix(cp_amm::ID, cp_amm::client::accounts::InitializeCustomizablePool {
        creator: owner, position_nft_mint: mint.pubkey(), position_nft_account: nft, payer: trader.pubkey(), pool_authority: DAMM_AUTHORITY, pool: fake, position,
        token_a_mint: e.coin, token_b_mint: WSOL, token_a_vault: pda(&[b"token_vault", e.coin.as_ref(), fake.as_ref()], &cp_amm::ID),
        token_b_vault: pda(&[b"token_vault", WSOL.as_ref(), fake.as_ref()], &cp_amm::ID), payer_token_a: ata(&trader.pubkey(), &e.coin),
        payer_token_b: ata(&trader.pubkey(), &WSOL), token_a_program: TOKEN, token_b_program: TOKEN, token_2022_program: T22,
        system_program: system_program::id(), event_authority: event(&cp_amm::ID), program: cp_amm::ID,
    }, cp_amm::client::args::InitializeCustomizablePool { params: cp_amm::types::InitializeCustomizablePoolParameters {
        pool_fees: cp_amm::types::PoolFeeParameters { base_fee: cp_amm::types::BaseFeeParameters { data: fee }, compounding_fee_bps: 0, padding: 0, dynamic_fee: None },
        sqrt_min_price: real.sqrt_min_price, sqrt_max_price: real.sqrt_max_price, has_alpha_vault: false, liquidity, sqrt_price: real.sqrt_price * 2,
        activation_type: 1, collect_fee_mode: 1, activation_point: None,
    } });
    e.send(&[make], &trader, &[&mint]).await.unwrap();
    err(e.register(fake, position, nft).await, grad(GradError::WrongPool));
    // that pool can't lend its age to lock the real position early
    e.wait(8 * DAY).await;
    let real_pool = std::mem::replace(&mut e.pool, fake);
    e.lock_in_place().await.unwrap_err();
    e.pool = real_pool;
    err(e.register(e.pool, position, nft).await, grad(GradError::WrongPosition));

    // none of it stands in the real one's way
    e.register(e.pool, e.position, e.nft).await.unwrap();
}

#[tokio::test]
async fn hostile_dlmm_pools() {
    // no pool was made at launch, and somebody makes one
    let mut e = Env::launch("site", None).await;
    e.register(e.pool, e.position, e.nft).await.unwrap();
    let keeper = e.keeper.insecure_clone();
    let (dev, coin, ours) = (e.dev(), e.coin, e.pair);
    e.atas(&keeper, &dev, &[coin, WSOL]).await;
    e.readings(12).await;
    let price = e.damm_price().await;
    let bin = e.bin_at(price);
    // on a preset that isn't ours, though its settings are the same
    e.make_pair(other_preset(), false, bin).await.unwrap();
    e.pair = pair_key(&other_preset(), &coin);
    err(e.open(1).await, grad(GradError::WrongPool));
    // on ours, the wrong way round: ours can never be made then
    e.pair = ours;
    e.make_pair(PRESET, true, -bin).await.unwrap();
    e.make_pair(PRESET, false, bin).await.unwrap_err();
    err(e.open(1).await, grad(GradError::WrongPool));
    // so the coin gets the fallback
    err(e.lock_in_place().await, grad(GradError::TooEarly));
    e.wait(7 * DAY).await;
    e.lock_in_place().await.unwrap();
    assert_eq!(e.unlocked().await, 0);
}

/// The empty pool made in the launch transaction, at a price that has nothing to do with the coin's.
#[tokio::test]
async fn empty_pool_from_launch() {
    for bin in [0, 600, -700] {
        let mut e = Env::launch("site", Some(bin)).await;
        let (trader, keeper) = (e.trader.insecure_clone(), e.keeper.insecure_clone());
        // nobody can make it again, either way round
        e.make_pair(PRESET, true, -bin).await.unwrap_err();
        e.make_pair(PRESET, false, bin).await.unwrap_err();
        assert_eq!(e.active().await, bin);
        e.register(e.pool, e.position, e.nft).await.unwrap();
        let (dev, coin) = (e.dev(), e.coin);
        e.atas(&keeper, &dev, &[coin, WSOL]).await;
        e.readings(12).await;
        err(e.open(1).await, grad(GradError::PoolsDisagree));
        let price = e.damm_price().await;
        let target = e.bin_at(price);
        if bin == 600 {
            // somebody left liquidity in the way: traders go through it
            e.make_arrays(290, 310).await;
            e.offer(&trader, 295, 305, 0, SOL / 100).await;
        }
        // an outsider moves the price
        e.dlmm_to(&trader, target).await;
        if e.active().await == target && bin != 600 {
            // at the right price but never traded: the lock itself still refuses
            e.make_arrays(target - 85, target + 85).await;
            e.open(1).await.unwrap();
            let all = e.unlocked().await;
            err(e.move_liquidity(all).await, LOCK_PRICE_MOVED);
        }
        // outsiders deposit and trade; then it works
        e.dlmm_follow(&trader).await;
        e.open(2).await.unwrap();
        let all = e.unlocked().await;
        e.move_liquidity(all).await.unwrap();
        assert_eq!(e.unlocked().await, 0);
        if bin == 0 {
            let oracle = pda(&[b"oracle", e.pair.as_ref()], &dlmm::ID);
            let mut pool = 0;
            for k in [e.pair, oracle, e.reserve(&coin), e.reserve(&coin)] {
                pool += e.lamports(k).await;
            }
            println!("rent, SOL: DLMM pool {:.4} (at launch); one bin array {:.4}; record {:.4}; dev's two accounts {:.4}",
                sol(pool), sol(e.lamports(e.array(target)).await), sol(e.lamports(e.grad()).await), sol(2 * e.lamports(ata(&dev, &coin)).await));
            let i = e.pair_ix(PRESET, false, bin, &trader.pubkey());
            let tx = Transaction::new_unsigned(solana_sdk::message::Message::new(&[i.clone()], Some(&trader.pubkey())));
            println!("the pool's instruction: {} accounts, {} bytes of data; alone in a transaction {} bytes", i.accounts.len(), i.data.len(), bincode::serialize(&tx).unwrap().len());
        }
        println!("launched at bin {bin}, traded at {target}: locked {:.2} SOL", e.lock_holds().await.0 / 1e9);
    }
}

/// Anyone can make a config that names us. Every field that could hurt, changed on its own, is refused.
#[tokio::test]
async fn only_our_launch_terms() {
    for terms in ["small", "big", "climb2", "flat", "site"] {
        let mut e = Env::launch(terms, Some(0)).await;
        let real = e.ctx.banks_client.get_account(CONFIG).await.unwrap().unwrap();
        let good: dbc::accounts::PoolConfig = e.pod(CONFIG).await;
        println!("{terms}: raise {}, leftover {}", good.migration_quote_threshold, SUPPLY - good.swap_base_amount - good.migration_base_threshold);
        if terms == "site" {
            type C = dbc::accounts::PoolConfig;
            let stranger = Pubkey::new_unique();
            let bad: Vec<(&str, Box<dyn Fn(&mut C)>)> = vec![
                ("version", Box::new(|c| c.version = 2)),
                ("quote_mint", Box::new(move |c| c.quote_mint = stranger)),
                ("fee_claimer", Box::new(move |c| c.fee_claimer = stranger)),
                ("leftover_receiver", Box::new(move |c| c.leftover_receiver = stranger)),
                ("token_type", Box::new(|c| c.token_type = 1)),
                ("token_decimal", Box::new(|c| c.token_decimal = 9)),
                ("token_update_authority", Box::new(|c| c.token_update_authority = 0)),
                ("transfer_fee_flag", Box::new(|c| c.transfer_fee_flag = 1)),
                ("fixed_token_supply_flag", Box::new(|c| c.fixed_token_supply_flag = 0)),
                ("pre_migration_token_supply", Box::new(|c| c.pre_migration_token_supply *= 2)),
                ("post_migration_token_supply", Box::new(|c| c.post_migration_token_supply -= 1)),
                ("locked_vesting amount", Box::new(|c| c.locked_vesting_config.amount_per_period = 1)),
                ("locked_vesting cliff", Box::new(|c| c.locked_vesting_config.cliff_unlock_amount = 1)),
                ("leftover (sold)", Box::new(|c| c.swap_base_amount -= 2_000_000_000)),
                ("leftover (migrated)", Box::new(|c| c.migration_base_threshold -= 2_000_000_000)),
                ("more than the supply", Box::new(|c| c.swap_base_amount += 2)),
                ("curve price", Box::new(|c| c.curve[1].sqrt_price = 1)),
                ("curve liquidity", Box::new(|c| c.curve[1].liquidity = 1)),
                ("activation_type", Box::new(|c| c.activation_type = 0)),
                ("collect_fee_mode", Box::new(|c| c.collect_fee_mode = 1)),
                ("base_fee_mode 1", Box::new(|c| c.pool_fees.base_fee.base_fee_mode = 1)),
                ("base_fee_mode 2", Box::new(|c| c.pool_fees.base_fee.base_fee_mode = 2)),
                ("dynamic_fee", Box::new(|c| c.pool_fees.dynamic_fee.initialized = 1)),
                ("creator_trading_fee 49", Box::new(|c| c.creator_trading_fee_percentage = 49)),
                ("creator_trading_fee 100", Box::new(|c| c.creator_trading_fee_percentage = 100)),
                ("pool_creation_fee", Box::new(|c| c.pool_creation_fee = 1)),
                ("migration_option", Box::new(|c| c.migration_option = 0)),
                ("migration_fee_option", Box::new(|c| c.migration_fee_option = 2)),
                ("migration_fee", Box::new(|c| c.migration_fee_percentage = 1)),
                ("creator_migration_fee", Box::new(|c| c.creator_migration_fee_percentage = 1)),
                ("partner_liquidity", Box::new(|c| c.partner_liquidity_percentage = 89)),
                ("partner_locked", Box::new(|c| c.partner_permanent_locked_liquidity_percentage = 11)),
                ("creator_liquidity", Box::new(|c| c.creator_liquidity_percentage = 1)),
                ("creator_locked", Box::new(|c| c.creator_permanent_locked_liquidity_percentage = 1)),
                ("partner vesting", Box::new(|c| c.partner_liquidity_vesting_info.vesting_percentage = 1)),
                ("creator vesting", Box::new(|c| c.creator_liquidity_vesting_info.is_initialized = 1)),
                ("migrated_collect_fee_mode 1", Box::new(|c| c.migrated_collect_fee_mode = 1)),
                ("migrated_collect_fee_mode 2", Box::new(|c| c.migrated_collect_fee_mode = 2)),
                ("migrated_dynamic_fee", Box::new(|c| c.migrated_dynamic_fee = 1)),
                ("migrated_pool_base_fee_mode", Box::new(|c| c.migrated_pool_base_fee_mode = 3)),
                ("migrated_pool_base_fee_bytes", Box::new(|c| c.migrated_pool_base_fee_bytes[15] = 1)),
                ("migrated_compounding_fee", Box::new(|c| c.migrated_compounding_fee_bps = 1)),
                ("raise too small", Box::new(|c| c.migration_quote_threshold = MIN_RAISE - 1)),
                ("raise too big", Box::new(|c| c.migration_quote_threshold = MAX_RAISE + 1)),
                ("fee too low", Box::new(|c| { c.pool_fees.base_fee.first_factor = 0; c.pool_fees.base_fee.cliff_fee_numerator = MIN_FEE - 1 })),
                ("fee too high", Box::new(|c| { c.pool_fees.base_fee.first_factor = 0; c.pool_fees.base_fee.cliff_fee_numerator = MAX_FEE + 1 })),
                ("fee schedule below zero", Box::new(|c| c.pool_fees.base_fee.third_factor *= 2)),
                ("fee schedule overflow", Box::new(|c| c.pool_fees.base_fee.second_factor = u64::MAX)),
                ("opening fee", Box::new(|c| { c.pool_fees.base_fee.third_factor += (MAX_OPEN_FEE + 1 - c.pool_fees.base_fee.cliff_fee_numerator).div_ceil(60); c.pool_fees.base_fee.cliff_fee_numerator = MAX_OPEN_FEE + 1 })),
                ("opening time", Box::new(|c| { c.pool_fees.base_fee.first_factor = MAX_OPEN_SECS as u16 + 1; c.pool_fees.base_fee.third_factor = 190_000_000 / (MAX_OPEN_SECS + 1) })),
                ("opening fee held in one long step", Box::new(|c| { c.pool_fees.base_fee.first_factor = 1; c.pool_fees.base_fee.second_factor = 600; c.pool_fees.base_fee.third_factor = 190_000_000 })),
                ("opening fee falls every 2 seconds", Box::new(|c| { c.pool_fees.base_fee.first_factor = 30; c.pool_fees.base_fee.second_factor = 2; c.pool_fees.base_fee.third_factor = 6_333_333 })),
                ("schedule without a step length", Box::new(|c| c.pool_fees.base_fee.second_factor = 0)),
                ("step length without a schedule", Box::new(|c| { c.pool_fees.base_fee.first_factor = 0; c.pool_fees.base_fee.cliff_fee_numerator = 10_000_000 })),
                ("pool fee too low", Box::new(|c| c.migrated_pool_fee_bps = 99)),
                ("pool fee too high", Box::new(|c| c.migrated_pool_fee_bps = 101)),
                ("climb too small", Box::new(|c| c.sqrt_start_price = c.migration_sqrt_price / MIN_CLIMB * 1_000 + 1_000)),
                ("climb too big", Box::new(|c| c.sqrt_start_price = c.migration_sqrt_price / MAX_CLIMB * 1_000 - 1_000)),
            ];
            let n = bad.len();
            for (what, change) in bad {
                let mut c = good;
                change(&mut c);
                let mut a = real.clone();
                a.data[8..].copy_from_slice(bytemuck::bytes_of(&c));
                e.ctx.set_account(&CONFIG, &a.into());
                let r = e.register(e.pool, e.position, e.nft).await;
                assert!(r.is_err(), "{what} was accepted");
                let r = format!("{r:?}");
                assert!(r.contains(&format!("Custom({})", grad(GradError::BadTerms))) || r.contains(&format!("Custom({})", grad(GradError::Math))), "{what}: {r}");
            }
            println!("{n} hostile configs refused");
            // some other coin's good config doesn't help
            let other = Pubkey::new_unique();
            e.ctx.set_account(&other, &real.clone().into());
            let who = e.trader.insecure_clone();
            let i = ix(morph_grad::ID, morph_grad::accounts::Register {
                payer: who.pubkey(), grad: e.grad(), virtual_pool: e.vpool, config: other, damm_config: e.damm_config, pool: e.pool, position: e.position,
                position_nft_account: e.nft, authority: authority(), system_program: system_program::id(),
            }, morph_grad::instruction::Register {});
            err(e.send(&[i], &who, &[]).await, grad(GradError::NotOurCoin));
            // Meteora's cut of a migration can grow a lot (as if the curve had raised 1.9x what arrived), but a
            // position with less than half of it isn't the migration's
            for (raised, ok) in [(210, false), (190, true)] {
                let mut c = good;
                c.migration_quote_threshold = c.migration_quote_threshold / 100 * raised;
                let mut a = real.clone();
                a.data[8..].copy_from_slice(bytemuck::bytes_of(&c));
                e.ctx.set_account(&CONFIG, &a.into());
                let r = e.register(e.pool, e.position, e.nft).await;
                if ok { r.unwrap() } else { err(r, grad(GradError::WrongPosition)) }
            }
            continue;
        }
        e.register(e.pool, e.position, e.nft).await.unwrap();
    }
}

#[tokio::test]
async fn price_rules() {
    let mut e = Env::ready("site").await;
    let trader = e.trader.insecure_clone();
    let all = e.unlocked().await;
    let p0 = e.damm_price().await;
    // the arithmetic
    for (bin, step) in [(-199, 400u16), (-786, 100), (0, 100), (250, 400), (-1500, 100)] {
        let (got, want) = (bin_price(bin, step).unwrap() as f64 / 2f64.powi(64), (1.0 + step as f64 / 1e4).powi(bin));
        assert!((got / want - 1.0).abs() < 1e-5, "{bin} {step}: {got} {want}");
    }
    // a hole in the readings starts them over
    e.readings(11).await;
    e.wait(MAX_GAP + 1).await;
    let keeper = e.keeper.insecure_clone();
    e.observe(&keeper).await.unwrap();
    err(e.open(1).await, grad(GradError::NotReady));
    e.readings(11).await;
    // pumped only for the moment of the move: refused
    e.damm_to(&trader, p0 * 1.5).await;
    err(e.open(1).await, grad(GradError::PriceMoving));
    e.damm_to(&trader, p0).await;
    e.open(1).await.unwrap();
    e.damm_to(&trader, p0 * 1.1).await;
    err(e.move_liquidity(all).await, grad(GradError::PriceMoving));
    // one reading at 1.8x: SOL stays under the lowest, coin over the highest
    e.damm_to(&trader, p0 * 1.8).await;
    e.readings(1).await;
    e.damm_to(&trader, p0).await;
    e.open(2).await.unwrap();
    let g = e.record().await;
    let (lo, hi) = (e.bin_at(p0), e.bin_at(p0 * 1.8));
    println!("price bin {lo}, high reading bin {hi}: SOL from {} down, coin from {} up", g.sol_top, g.coin_bottom);
    assert!(g.sol_top <= lo && g.coin_bottom >= hi);
    // too wide a spread waits
    e.damm_to(&trader, p0 * 2.2).await;
    e.readings(1).await;
    e.damm_to(&trader, p0).await;
    err(e.open(3).await, grad(GradError::PriceMoving));
    // the last reading must be recent
    e.lock = e.lock_key(2);
    e.wait(MAX_GAP + 1).await;
    err(e.move_liquidity(all).await, grad(GradError::NotReady));
}

/// How a manipulator shows the readings a price.
#[derive(Clone, Copy, PartialEq)]
enum Style {
    /// holds it from the first reading to the lock
    Hold,
    /// makes it for each reading and the lock, and trades straight back
    Flash,
    /// holds twice the price, and lets one reading see the lower one
    Dip,
    /// doesn't wait for a lock: the comparison
    NoLock,
}

/// Moves the price to `k` times, gets the coin its lock, trades back. Starts with `held` M coins from the
/// curve. Nobody else trades against it and others pay to bring DLMM along: its best case. Returns the
/// SOL it ends up with more than it started with, and the same if it is also the coin's creator.
async fn attack(terms: &str, k: f64, held: u64, style: Style) -> (f64, f64) {
    let mut e = Env::ready(terms).await;
    let (trader, coin, dev, creator) = (e.trader.insecure_clone(), e.coin, e.dev(), e.creator.pubkey());
    e.atas(&trader, &creator, &[coin, WSOL]).await;
    e.atas(&trader, &TREASURY, &[coin, WSOL]).await;
    let mallory = e.wallet(9_000 * SOL).await;
    let (w, c) = (ata(&mallory.pubkey(), &WSOL), ata(&mallory.pubkey(), &e.coin));
    let held = held * 1_000_000_000_000;
    if held > 0 {
        let from = ata(&trader.pubkey(), &e.coin);
        e.send(&[spl_token::instruction::transfer(&TOKEN, &from, &c, &trader.pubkey(), &[], held).unwrap()], &trader, &[]).await.unwrap();
    }
    let start = e.bal(w).await;
    let p0 = e.damm_price().await;
    let keeper = e.keeper.insecure_clone();
    match style {
        Style::Hold | Style::NoLock => assert!(e.damm_to(&mallory, p0 * k).await),
        Style::Dip => {
            assert!(e.damm_to(&mallory, p0 * k).await);
            e.readings(1).await;
            e.damm_to(&mallory, p0 * k * 1.99).await;
            e.readings(READINGS - 1).await;
        }
        Style::Flash => for i in 0..READINGS {
            e.wait(MIN_GAP).await;
            e.damm_to(&mallory, p0 * k).await;
            e.observe(&keeper).await.unwrap();
            if i + 1 < READINGS {
                e.damm_to(&mallory, p0).await;
            }
        },
    }
    if style == Style::Hold {
        e.readings(READINGS).await;
    }
    if style != Style::NoLock {
        e.dlmm_follow(&trader).await;
        e.open(1).await.unwrap();
        let all = e.unlocked().await;
        e.move_liquidity(all).await.unwrap();
    }
    if k >= 1.0 {
        e.dump(&mallory).await;
    } else {
        // buy the coins back, each SOL where the price is better
        while e.bal(c).await < held {
            let dlmm = bin_price(e.active().await, STEP).unwrap() as f64 / 2f64.powi(64);
            let better = dlmm < e.damm_price().await;
            if !(better && e.dlmm_swap(&mallory, true, SOL / 2, 200).await.is_ok()) {
                e.damm_swap(&mallory, true, SOL / 2).await.unwrap();
            }
        }
    }
    let gain = (e.bal(w).await as f64 - start as f64) / 1e9;
    // the creator's half of the fees all this trading made
    let i = claim_pool_ix(&e, dev);
    e.send(&[i], &trader, &[]).await.unwrap();
    if style != Style::NoLock {
        claim_lock(&mut e).await;
    }
    for mint in [WSOL, coin] {
        e.split(mint, ata(&dev, &mint), dev, ata(&creator, &mint), ata(&TREASURY, &mint)).await.unwrap();
    }
    let price = e.damm_price().await;
    let fees = e.bal(ata(&creator, &WSOL)).await as f64 + e.bal(ata(&creator, &coin)).await as f64 * price;
    (gain, gain + fees / 1e9)
}

/// At both ends of what creators may choose. With up to 150M coins held, going for the lock never pays more
/// than selling those coins to DAMM, for the creator too. Beyond that it can, within a limit.
async fn attack_table(terms: &str, raise: f64) {
    use Style::*;
    let cap = MAX_RISE_PCT as f64 / 100.0 * 0.995;
    for held in [0, 150, 300, 500] {
        let base = if held > 0 { attack(terms, 1.0, held, NoLock).await } else { (0.0, 0.0) };
        for (k, style, name) in [(cap / 2.0, Hold, "hold"), (cap, Hold, "hold"), (cap, Dip, "one low reading"), (cap, Flash, "flash")] {
            let (a, b) = attack(terms, k, held, style).await;
            println!("| {terms} | {k:.2}x | {held}M | {name} | {:+.2} | {:+.2} |", a - base.0, b - base.1);
            assert!(b - base.1 <= if held <= 150 { 0.0 } else if held <= 300 { 0.1 * raise } else { 0.2 * raise }, "the attack pays");
        }
    }
    for k in [0.5, 0.25, 0.1] {
        let (a, b) = attack(terms, k, 600, Hold).await;
        println!("| {terms} | {k}x | 600M | hold, buy back | {a:+.2} | {b:+.2} |");
        assert!(b <= if k > 0.2 { 0.0 } else { 0.1 * raise }, "the attack pays");
    }
}
// | terms | price moved to | coins held | how | gains more than just dumping | the same, as the coin's creator |
#[tokio::test]
async fn attack_table_site() {
    attack_table("site", 86.0).await;
}
#[tokio::test]
async fn attack_table_small() {
    attack_table("small", 20.0).await;
}
#[tokio::test]
async fn attack_table_big() {
    attack_table("big", 999.0).await;
}

/// A 1 SOL raise, for the first test on mainnet. A build with MIN_RAISE at 1 SOL (the workflow's `min_raise_sol`) takes it all
/// the way, the usual one refuses it.
#[tokio::test]
async fn one_sol_raise() {
    if MIN_RAISE > SOL {
        let mut e = Env::launch("one", Some(0)).await;
        err(e.register(e.pool, e.position, e.nft).await, grad(GradError::BadTerms));
        return;
    }
    let mut e = Env::ready("one").await;
    e.readings(12).await;
    e.open(1).await.unwrap();
    let (all, before) = (e.unlocked().await, e.bal(e.damm_vault(&WSOL)).await);
    e.move_liquidity(all).await.unwrap();
    let (s, c) = e.lock_holds().await;
    println!("1 SOL raise: lock holds {:.4} SOL + {:.0} coins", s / 1e9, c / 1e6);
    assert!(s > 0.899 * before as f64 && c > 0.0 && e.unlocked().await == 0);
    // SOL in every bin, evenly, down the whole 15.6x: no bin rounded to nothing
    let p: dlmm::accounts::PositionV2 = e.pod(e.side(SOL_SEED)).await;
    for bin in p.lower_bin_id..p.lower_bin_id + 70 {
        let a: dlmm::accounts::BinArray = e.pod(e.array(bin)).await;
        assert!(a.bins[bin.rem_euclid(70) as usize].amount_y > s as u64 / 80, "bin {bin}");
    }
    let keeper = e.keeper.insecure_clone();
    reshape(&mut e, &keeper).await.unwrap();
}

/// Above the cap there is no lock, only the fallback.
#[tokio::test]
async fn price_cap() {
    let mut e = Env::ready("site").await;
    let trader = e.trader.insecure_clone();
    let p0 = e.damm_price().await;
    e.damm_to(&trader, p0 * MAX_RISE_PCT as f64 / 100.0 * 1.01).await;
    e.readings(12).await;
    e.dlmm_follow(&trader).await;
    err(e.open(1).await, grad(GradError::PriceTooHigh));
    // it comes back under: fine
    e.damm_to(&trader, p0 * MAX_RISE_PCT as f64 / 100.0 * 0.98).await;
    e.readings(12).await;
    e.dlmm_follow(&trader).await;
    e.open(1).await.unwrap();
    e.wait(7 * DAY).await;
    e.lock_in_place().await.unwrap();
    assert_eq!(e.unlocked().await, 0);
}

#[tokio::test]
async fn value_after_big_moves() {
    println!("| price | all left in DAMM: SOL + coins (value) | lock + 10% in DAMM: SOL + coins (value) |");
    for k in [1.0, 10.0, 0.1] {
        let mut e = Env::ready("site").await;
        let trader = e.trader.insecure_clone();
        e.readings(12).await;
        e.open(1).await.unwrap();
        let all = e.unlocked().await;
        let p0 = e.damm_price().await;
        let q = 2f64.powi(64);
        let liquidity = e.pod::<cp_amm::accounts::Pool>(e.pool).await.liquidity as f64 / q;
        e.move_liquidity(all).await.unwrap();
        let p = p0 * k;
        if k != 1.0 {
            e.damm_to(&trader, p).await;
            let bin = e.bin_at(p);
            e.make_arrays(bin - 5, bin + 5).await;
            e.dlmm_to(&trader, bin).await;
        }
        let ten = e.pod::<cp_amm::accounts::Pool>(e.pool).await.liquidity as f64 / q;
        let (s, c) = e.lock_holds().await;
        let (s0, c0) = (liquidity * p.sqrt(), liquidity / p.sqrt());
        let (s1, c1) = (s + ten * p.sqrt(), c + ten / p.sqrt());
        println!("| {k}x | {:.1} + {:.0}M ({:.1}) | {:.1} + {:.0}M ({:.1}); lock alone {:.1} + {:.0}M |",
            s0 / 1e9, c0 / 1e12, (s0 + c0 * p) / 1e9, s1 / 1e9, c1 / 1e12, (s1 + c1 * p) / 1e9, s / 1e9, c / 1e12);
        assert!(s1 + c1 * p > 0.9 * (s0 + c0 * p) && s > 0.1 * liquidity * p0.sqrt(), "worth much less than in DAMM, or no SOL left");
    }
}

/// How the coins and SOL lie over the bins, against DAMM's own curve.
#[tokio::test]
async fn shape() {
    let mut e = Env::ready("site").await;
    e.readings(12).await;
    e.open(1).await.unwrap();
    let all = e.unlocked().await;
    e.move_liquidity(all).await.unwrap();
    for seed in [SOL_SEED, COIN_SEED] {
        let p: dlmm::accounts::PositionV2 = e.pod(e.side(seed)).await;
        let mut v = vec![];
        for i in 0..70 {
            let bin = p.lower_bin_id + i;
            let a: dlmm::accounts::BinArray = e.pod(e.array(bin)).await;
            let b = a.bins[bin.rem_euclid(70) as usize];
            v.push(if seed == SOL_SEED { b.amount_y as f64 / 1e9 } else { b.amount_x as f64 / 1e12 });
        }
        // SOL evenly; no bin holds many more coins than DAMM's curve has in the first 4% over the price
        let most = v.iter().cloned().fold(0.0, f64::max);
        assert!(most < if seed == SOL_SEED { 1.2 } else { 4.3 }, "crowded: {most}");
        println!("{}: {:?}", if seed == SOL_SEED { "SOL per bin" } else { "M coins per bin" }, v.iter().step_by(7).map(|x| (x * 1000.0).round() / 1000.0).collect::<Vec<_>>());
    }
}

/// After Meteora's cut, creator and Morph get the same from the curve and from everything after it.
#[tokio::test]
async fn half_and_half_in_both_phases() {
    let mut e = Env::ready("site").await;
    let (creator, trader, coin, dev) = (e.creator.insecure_clone(), e.trader.insecure_clone(), e.coin, e.dev());
    e.atas(&trader, &creator.pubkey(), &[coin, WSOL]).await;
    e.atas(&trader, &TREASURY, &[coin, WSOL]).await;
    let (c, t) = (|m: &Pubkey| ata(&creator.pubkey(), m), |m: &Pubkey| ata(&TREASURY, m));
    assert_eq!(e.pod::<dbc::accounts::PoolConfig>(CONFIG).await.creator_trading_fee_percentage, 50);

    // ---- the curve. The real curve never overshoots by more than dust, so put a 1 SOL surplus on it by hand
    let surplus = SOL + 1;
    let vault = e.curve_vault(&WSOL);
    let mut a = e.ctx.banks_client.get_account(e.vpool).await.unwrap().unwrap();
    let mut coin_state: dbc::accounts::VirtualPool = e.pod(e.vpool).await;
    let threshold = e.pod::<dbc::accounts::PoolConfig>(CONFIG).await.migration_quote_threshold;
    coin_state.pool_state.quote_reserve = threshold + surplus;
    a.data[8..].copy_from_slice(bytemuck::bytes_of(&coin_state));
    e.ctx.set_account(&e.vpool, &a.into());
    let mut a = e.ctx.banks_client.get_account(vault).await.unwrap().unwrap();
    let mut token = spl_token::state::Account::unpack(&a.data).unwrap();
    token.amount += surplus;
    a.lamports += surplus;
    spl_token::state::Account::pack(token, &mut a.data).unwrap();
    e.ctx.set_account(&vault, &a.into());

    let fees = coin_state.pool_state.metrics.total_trading_quote_fee; // what Meteora's 20% leaves
    let v0 = e.bal(vault).await;
    let i = ix(morph_grad::ID, claim_curve_accounts(&e, TREASURY), morph_grad::instruction::ClaimCurveFees {});
    e.send(&[i], &trader, &[]).await.unwrap();
    let t1 = e.bal(t(&WSOL)).await;
    let i = ix(morph_grad::ID, claim_curve_accounts(&e, TREASURY), morph_grad::instruction::ClaimSurplus {});
    e.send(&[i.clone()], &trader, &[]).await.unwrap();
    let t2 = e.bal(t(&WSOL)).await;
    e.send(&[i], &trader, &[]).await.unwrap_err(); // once
    // the creator claims at Meteora, as on the site
    let i = ix(dbc::ID, dbc::client::accounts::ClaimCreatorTradingFee {
        pool_authority: DBC_AUTHORITY, pool: e.vpool, token_a_account: c(&coin), token_b_account: c(&WSOL), base_vault: e.curve_vault(&coin),
        quote_vault: vault, base_mint: coin, quote_mint: WSOL, creator: creator.pubkey(), token_base_program: TOKEN, token_quote_program: TOKEN,
        event_authority: event(&dbc::ID), program: dbc::ID,
    }, dbc::client::args::ClaimCreatorTradingFee { max_base_amount: u64::MAX, max_quote_amount: u64::MAX });
    e.send(&[i], &creator, &[]).await.unwrap();
    let c1 = e.bal(c(&WSOL)).await;
    let i = ix(dbc::ID, dbc::client::accounts::CreatorWithdrawSurplus {
        pool_authority: DBC_AUTHORITY, config: CONFIG, virtual_pool: e.vpool, token_quote_account: c(&WSOL), quote_vault: vault, quote_mint: WSOL,
        creator: creator.pubkey(), token_quote_program: TOKEN, event_authority: event(&dbc::ID), program: dbc::ID,
    }, dbc::client::args::CreatorWithdrawSurplus {});
    e.send(&[i], &creator, &[]).await.unwrap();
    let c2 = e.bal(c(&WSOL)).await;
    println!("curve fees {fees}: creator {c1}, treasury {t1}");
    println!("surplus {surplus}: creator {}, treasury {}, Meteora keeps {}", c2 - c1, t2 - t1, surplus - (c2 - c1) - (t2 - t1));
    assert!(fees > 0 && c1 + t1 == fees && t1.abs_diff(c1) <= 1);
    assert!((c2 - c1) + (t2 - t1) == surplus * 80 / 100 && (t2 - t1).abs_diff(c2 - c1) <= 1);
    assert_eq!(v0 - e.bal(vault).await, c2 + t2);
    assert_eq!(e.bal(ata(&dev, &WSOL)).await, 0);

    // ---- after graduation: trades both ways in both pools
    e.readings(12).await;
    e.open(1).await.unwrap();
    let all = e.unlocked().await;
    e.move_liquidity(all).await.unwrap();
    e.damm_swap(&trader, true, 10 * SOL).await.unwrap();
    e.damm_swap(&trader, false, 20_000_000 * 1_000_000).await.unwrap();
    e.dlmm_swap(&trader, true, 20 * SOL, 140).await.unwrap();
    e.dlmm_swap(&trader, false, 30_000_000 * 1_000_000, 140).await.unwrap();
    // what leaves the two pools is all there is to divide
    let mut before = vec![];
    for mint in [WSOL, coin] {
        before.push(e.bal(e.damm_vault(&mint)).await + e.bal(e.reserve(&mint)).await);
    }
    let i = claim_pool_ix(&e, dev);
    e.send(&[i], &trader, &[]).await.unwrap();
    claim_lock(&mut e).await;
    for (mint, before) in [WSOL, coin].into_iter().zip(before) {
        let out = before - e.bal(e.damm_vault(&mint)).await - e.bal(e.reserve(&mint)).await;
        let (c0, t0) = (e.bal(c(&mint)).await, e.bal(t(&mint)).await);
        e.split(mint, ata(&dev, &mint), dev, c(&mint), t(&mint)).await.unwrap();
        let (dc, dt) = (e.bal(c(&mint)).await - c0, e.bal(t(&mint)).await - t0);
        println!("after graduation, {} fees {out}: creator {dc}, treasury {dt}", if mint == WSOL { "SOL" } else { "coin" });
        assert!(out > 0 && dc + dt == out && dt - dc <= 1);
        assert_eq!(e.bal(ata(&dev, &mint)).await, 0);
    }
}
