#!/usr/bin/env bash
# Morph Guardian installer for a fresh Ubuntu / Debian server.
#   curl -fsSL https://morphliquidity.fun/guardian/install.sh | sudo bash
# Run it again any time to update: your key and settings are kept.
set -euo pipefail

SITE="https://morphliquidity.fun"
DIR="/opt/morph-guardian"
USER_NAME="morphguard"

say() { printf '\n\033[1;35m%s\033[0m\n' "$*"; }
if [ "$(id -u)" -ne 0 ]; then echo "Run it with sudo: curl -fsSL $SITE/guardian/install.sh | sudo bash"; exit 1; fi

say "1/5  Node.js"
need_node=1
if command -v node >/dev/null 2>&1; then
  major="$(node -p 'process.versions.node.split(".")[0]')"
  [ "$major" -ge 20 ] && need_node=0
fi
if [ "$need_node" -eq 1 ]; then
  apt-get update -qq
  apt-get install -y -qq curl ca-certificates >/dev/null
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi
echo "node $(node -v)"

say "2/5  Guardian program"
id "$USER_NAME" >/dev/null 2>&1 || useradd --system --home "$DIR" --shell /usr/sbin/nologin "$USER_NAME"
mkdir -p "$DIR"
curl -fsSL "$SITE/guardian/morph-guardian.mjs" -o "$DIR/morph-guardian.mjs.new"
mv "$DIR/morph-guardian.mjs.new" "$DIR/morph-guardian.mjs"
# the keeper program, for hosted keepers (the same one people download)
mkdir -p "$DIR/keeper"
curl -fsSL "$SITE/keeper/morph-keeper.mjs" -o "$DIR/keeper/morph-keeper.mjs.new"
mv "$DIR/keeper/morph-keeper.mjs.new" "$DIR/keeper/morph-keeper.mjs"
chown -R "$USER_NAME:$USER_NAME" "$DIR"
chmod 700 "$DIR"

say "3/5  Solana RPC"
if [ -f "$DIR/config.json" ]; then
  echo "Keeping your existing settings in $DIR/config.json"
else
  echo "Paste your Solana RPC URL (for example your Helius mainnet URL), then press Enter."
  echo "It stays on this server only."
  read -r RPC < /dev/tty
  if [ -z "$RPC" ]; then echo "No RPC given, stopping. Run the installer again when you have one."; exit 1; fi
  node -e 'const fs=require("fs");fs.writeFileSync(process.argv[1],JSON.stringify({rpc:process.argv[2],site:process.argv[3],tickSeconds:5,scanSeconds:60},null,2))' "$DIR/config.json" "$RPC" "$SITE"
  chown "$USER_NAME:$USER_NAME" "$DIR/config.json"; chmod 600 "$DIR/config.json"
fi

say "4/5  Guardian key"
PUB="$(runuser -u "$USER_NAME" -- env GUARDIAN_DIR="$DIR" node "$DIR/morph-guardian.mjs" init)"
chmod 600 "$DIR/guardian-key.json"
echo "The private key was made on this server and never leaves it: $DIR/guardian-key.json"

say "Hosted keepers (Turnkey)"
TKPUB="$(runuser -u "$USER_NAME" -- env GUARDIAN_DIR="$DIR" node "$DIR/morph-guardian.mjs" turnkey-key)"
chmod 600 "$DIR/turnkey-key.json"
echo "Guardian's Turnkey API key was made on this server and never leaves it: $DIR/turnkey-key.json"
if ! grep -q '"turnkeyOrgId"' "$DIR/config.json" 2>/dev/null; then
  echo "Paste Morph's Turnkey Organization ID (from app.turnkey.com), or just press Enter to skip for now."
  read -r TKORG < /dev/tty || TKORG=""
  if [ -n "$TKORG" ]; then runuser -u "$USER_NAME" -- env GUARDIAN_DIR="$DIR" node "$DIR/morph-guardian.mjs" turnkey-org "$TKORG"; fi
fi

say "5/5  Service"
cat > /etc/systemd/system/morph-guardian.service <<UNIT
[Unit]
Description=Morph Guardian
After=network-online.target
Wants=network-online.target

[Service]
User=$USER_NAME
Environment=GUARDIAN_DIR=$DIR
WorkingDirectory=$DIR
ExecStart=$(command -v node) $DIR/morph-guardian.mjs
Restart=always
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=$DIR

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable morph-guardian >/dev/null 2>&1
systemctl restart morph-guardian
sleep 3
systemctl is-active --quiet morph-guardian && echo "Running." || { echo "It didn't start. Last lines of its log:"; journalctl -u morph-guardian -n 20 --no-pager; }

say "Done"
echo "Guardian public key (safe to share):"
echo
echo "    $PUB"
echo
echo "Turnkey API public key for hosted keepers (safe to share):"
echo
echo "    $TKPUB"
echo
echo "In app.turnkey.com (keep Guardian OUT of the root quorum, so a hacked server can only make new keeper wallets):"
echo "  1. Users > Add user: name it 'Morph Guardian', give it NO root access, add an API key with 'paste a public key' and paste the line above."
echo "  2. Policies > Create policy: effect Allow; consensus  approvers.any(user, user.id == '<Morph Guardian user id>')"
echo "     condition  activity.type == 'ACTIVITY_TYPE_CREATE_SUB_ORGANIZATION_V7'"
echo "  3. Copy the Organization ID and run:  node $DIR/morph-guardian.mjs turnkey-org <id>   then   node $DIR/morph-guardian.mjs turnkey-selftest"
echo "Next: send the guardian key to Morph, and send this address about 0.05 SOL so it can pay for pulls."
echo "Watch it:   journalctl -u morph-guardian -f"
echo "Update it:  run this installer again"
