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
python3 idl-lock.py  # the Evolving Lock builds from a cut-down idl (only what it calls)
mkdir -p programs/morph-lock/tests && ln -sfn ../../morph-bond/tests/fixtures programs/morph-lock/tests/fixtures  # the Evolving Lock tests use the same DLMM build and pool
