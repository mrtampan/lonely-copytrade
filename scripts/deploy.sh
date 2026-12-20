#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

command -v node >/dev/null || { echo "Node.js 18+ is required."; exit 1; }
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 18 ] || { echo "Node.js 18+ is required."; exit 1; }

if ! command -v pm2 >/dev/null; then
  npm install -g pm2
fi

npm ci

if [ ! -f .env ]; then
  cp .env.example .env
  echo "Created .env from .env.example. Add JUPITER_API_KEY, then rerun deploy."
  exit 1
fi
if [ ! -f user-config.json ]; then
  cp user-config.example.json user-config.json
  echo "Created user-config.json. Set monitorWallet, then rerun deploy."
  exit 1
fi

node --input-type=module -e '
import "dotenv/config";
import fs from "node:fs";
const cfg = JSON.parse(fs.readFileSync("user-config.json", "utf8"));
if (!cfg.monitorWallet || cfg.monitorWallet.includes("PASTE_")) throw new Error("Set monitorWallet in user-config.json first.");
if (cfg.mode === "live" && !process.env.PRIVATE_SECRET_KEY) throw new Error("Set PRIVATE_SECRET_KEY in .env for live mode.");
'
grep -qE '^JUPITER_API_KEY=.+$' .env || { echo "Set JUPITER_API_KEY in .env first."; exit 1; }

mkdir -p logs
pm2 startOrRestart ecosystem.config.cjs --update-env
pm2 save
pm2 list
