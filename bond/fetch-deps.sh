#!/usr/bin/env bash
# Pulls what the Bond needs from Meteora's public DLMM SDK, pinned to one commit:
#   idls/dlmm.json                      the DLMM interface the program calls into
#   tests/fixtures/lb_clmm_prod.so      Meteora's mainnet DLMM program build
#   tests/fixtures/pool/*               a real pump-coin/SOL pool snapshot
set -euo pipefail
cd "$(dirname "$0")"
REV=1532e540db41ac405dbf4c5bb2ddfceaa1f98ff1
tmp=$(mktemp -d)
git clone -q https://github.com/MeteoraAg/dlmm-sdk.git "$tmp/sdk"
git -C "$tmp/sdk" checkout -q "$REV"
mkdir -p idls programs/morph-bond/tests/fixtures/pool
cp "$tmp/sdk/idls/dlmm.json" idls/
cp "$tmp/sdk/commons/tests/artifacts/lb_clmm_prod.so" programs/morph-bond/tests/fixtures/
cp "$tmp/sdk/commons/tests/fixtures/EtAdVRLFH22rjWh3mcUasKFF27WtHhsaCvK27tPFFWig/"* programs/morph-bond/tests/fixtures/pool/
rm -rf "$tmp"
echo "fetched DLMM idl, program and pool snapshot @ $REV"
# morph-grad: the bonding curve and DAMM v2, from Meteora's (MIT) SDK repos: interfaces, and program builds for the tests
get() { git clone -q "https://github.com/MeteoraAg/$1.git" "$tmp/$1"; git -C "$tmp/$1" checkout -q "$2"; }
tmp=$(mktemp -d)
get dynamic-bonding-curve-sdk 3d6bdafa6a943058987dc2a218010cc4a45eb764
get damm-v2-sdk 8a4fd4f6d21a758cc3e7044e425f98f3cd4f27d0
D="$tmp/dynamic-bonding-curve-sdk/packages/dynamic-bonding-curve"
cp "$D/src/idl/dynamic-bonding-curve/idl.json" idls/dbc.json
cp "$tmp/damm-v2-sdk/src/idl/cp_amm.json" idls/cp_amm.json
cp "$D"/tests/fixtures/{dynamic_bonding_curve,cp_amm,metaplex}.so programs/morph-bond/tests/fixtures/
rm -rf "$tmp"
python3 idl-lock.py  # the Evolving Lock and morph-grad build from cut-down idls (only what they call)
mkdir -p programs/morph-lock/tests && ln -sfn ../../morph-bond/tests/fixtures programs/morph-lock/tests/fixtures  # the Evolving Lock tests use the same DLMM build and pool
