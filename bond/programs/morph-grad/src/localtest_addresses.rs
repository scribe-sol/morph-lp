//! Test addresses (feature "localtest"): keypairs made from the seeds [2; 32], [3; 32], ... Public, never for a deploy.
use anchor_lang::prelude::*;

/// seed 2
pub const TREASURY: Pubkey = pubkey!("9hSR6S7WPtxmTojgo6GG3k4yDPecgJY292j7xrsUGWBu");
/// seed 3
pub const KEEPER: Pubkey = pubkey!("GyGKxMyg1p9SsHfm15MkNUu1u9TN2JtTspcdmrtGUdse");
/// seed 4
pub const OWNER: Pubkey = pubkey!("EdmxWPmx2WH6WgFfTdu9xfkYf3k1g5wD1zccTVySEEh1");
/// a made-up preset account: 4% bin steps, 1% fee
pub const PRESET: Pubkey = pubkey!("2KW2XRd9kwqet15Aha2oK3tYvd3nWbTFH1MBiRAv1BE1");
