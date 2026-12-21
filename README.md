# Solana Copytrade Trenches

Copy one Solana smartwallet using dryrun or live mode. The bot monitors the single address in `user-config.json`, screens buys, and sells all of its own token balance when the target sells.

## Setup

```sh
npm install
cp .env.example .env
cp user-config.example.json user-config.json
```

Set `monitorWallet` in `user-config.json`. Set `JUPITER_API_KEY` in `.env` to authenticate token age checks and swaps. Keyless requests have a lower rate limit. Telegram credentials are optional. In live mode, set `PRIVATE_SECRET_KEY` to a base58 secret or a Solana JSON byte-array. Keep `.env` private.

## User configuration

| Setting | Description |
|---|---|
| `mode` | `dryrun` (default) or `live` |
| `monitorWallet` | The single wallet to monitor |
| `minSolDeployPerToken` | SOL spent for each qualifying buy |
| `minSolOpen` | SOL to retain after a buy |
| `gasReserve` | Additional SOL reserved for transaction fees |
| `cooldownHours` | How long to ignore the same mint after the bot exits |
| `screening.minTokenAgeMinutes` | Minimum time since the first pool was created, according to Jupiter |
| `screening.maxTokenAgeHours` | Maximum time since the first pool was created, according to Jupiter |
| `screening.minSmartwalletBuys` | Target wallet buys for this mint within the configured window |
| `screening.smartwalletBuyWindowMinutes` | Window used to count target wallet buys |

The bot rejects a buy if it cannot get token age data or a Jupiter route. `minSmartwalletBuys` counts repeated buy signals from the configured wallet because only one wallet is monitored.

## Run

```sh
npm start
```

Dryrun obtains a Jupiter quote and logs the simulated buy or full exit without signing or sending a transaction. Live mode signs and executes swaps through Jupiter. On startup, recent transactions are scanned for monitoring but are not copied.

The bot uses Solana RPC/WebSocket for transaction monitoring and falls back to the configured fallback RPC if the primary RPC fails. Telegram sends optional buy and sell alerts.

Each detected target trade and copytrade outcome is appended to the local `journal.json` file, including dryrun quotes, live transaction signatures, skipped trades, and failures. This file is local runtime data and is excluded from Git.

## Morning report

When Telegram is configured, the bot sends a report for the previous calendar day in Bangkok time. It includes buy, sell, and full-exit counts, plus quote amounts spent and received. Send `/morning_report` in the configured Telegram chat to request the report manually. Set `MORNING_BRIEFING_TIME=HH:MM` in `.env` to change the daily delivery time; the default is `08:00`.
