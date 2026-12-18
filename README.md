# Solana Wallet Trade Tracker

Monitor tracked Solana wallets for token buys and sells and send plain-text conclusions to Telegram. Trade directions are inferred from transaction token-balance changes, so monitoring is not limited to Meteora or a single DEX.

## Features

- Real-time wallet transaction monitoring over WebSocket, with a short startup backfill.
- BUY and SELL alerts showing wallet name, token name/symbol, token amount, quote amount, estimated USD value, transaction time, and Solscan link.
- SELL alerts show the percentage of the wallet's pre-trade token balance sold and identify full exits.
- On-demand SOL and SPL token balance reports for one or all tracked wallets.
- PublicNode RPC/WebSocket as the default provider, with Solana mainnet RPC/WebSocket fallback.
- Wallet management through Telegram or the command line.

## Requirements and setup

Node.js 18 or later and a Telegram bot are required.

```sh
npm install
cp .env.example .env
```

Set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` in `.env`. PublicNode is configured as the primary RPC and WebSocket endpoint by default; `api.mainnet-beta.solana.com` is the fallback. Override these with `RPC_URL`, `WS_URL`, `FALLBACK_RPC_URL`, and `FALLBACK_WS_URL` when needed. Set `MIN_TRADE_USD=0` to report every detected trade or raise it to ignore smaller trades.

## Add tracked wallets

```sh
node src/cli.js add <wallet-address> "Wallet Name"
node src/cli.js wallets
node src/cli.js remove <wallet-address>
node src/cli.js test
```

Or use Telegram commands:

| Command | Description |
|---|---|
| `/addwallet <address> [name]` | Add a tracked wallet |
| `/removewallet <address>` | Remove a tracked wallet |
| `/wallets` | List tracked wallets |
| `/balances` | Show SOL and SPL token balances for all tracked wallets |
| `/balances <wallet name or address>` | Show balances for one tracked wallet |
| `/morning_report` | Send yesterday's morning briefing (WIB) |
| `/help` | Show available bot commands |

The tracker reconciles wallet changes periodically, so a restart is not needed after adding or removing a wallet.

## Run

```sh
npm start
```

For PM2, use the included `ecosystem.config.cjs`:

```sh
pm2 start ecosystem.config.cjs
pm2 save
pm2 logs meteora-lp-tracker
```

## How trade detection works

For each monitored wallet transaction, the tracker compares pre- and post-transaction token balances. It reports a BUY when a non-quote token balance rises while a recognized quote balance falls; it reports a SELL for the reverse. SOL, wrapped SOL, USDC, and USDT are recognized quote assets. The sell percentage is the sold amount divided by the pre-trade token balance. A sell is labeled `FULL EXIT` when at least 99.5% of that balance was sold.

This balance-delta approach reports swaps that change a recognized quote asset and a token in the same transaction. Trades routed through other assets, token transfers, airdrops, and complex multi-leg transactions may be ambiguous and are not guaranteed to be classified as trades. USD values are estimates based on the SOL price feed or USD stablecoin amounts.

## Trade history and morning briefings

The tracker records every detected BUY and SELL in `state.json`, including trades below `MIN_TRADE_USD`. It groups trades into positions by wallet and token. Selling at least 99.5% of the pre-trade balance closes the position. A subsequent BUY opens a new position. The history starts when the feature goes live and includes transactions recovered by backfill.

At 08:00 WIB (UTC+7), the bot sends a Telegram briefing for the previous calendar day. It covers every tracked wallet and any wallet with recorded activity that day. Each briefing shows BUY, SELL, and FULL EXIT counts, plus amounts spent, received, and net cash flow for each quote asset (SOL, USDC, or USDT). Net cash flow is the day's sale proceeds minus the day's purchase amounts. Set `MORNING_BRIEFING_TIME=HH:MM` in `.env` to change the delivery time.

If the bot starts after the scheduled time, it sends the briefing once it has processed the transaction queue. It saves delivery progress by wallet in `state.json` so it can resume after a restart.

Send `/morning_report` in the configured Telegram chat to request yesterday's WIB briefing. From the tracker directory that contains its `state.json`, you can also run:

```sh
npm run morning-report
```

Each manual run sends the report for all eligible wallets. The automatic schedule tracks its deliveries separately.

## Tests

```sh
npm test
```

The offline unit tests cover buy detection, partial/full sell percentage calculations, and English alert formatting.
