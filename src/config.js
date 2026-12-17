import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
dotenv.config({ path: path.join(ROOT, '.env') });

const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);

function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

const fileConfig = loadJson(path.join(ROOT, 'config.json'), {});
const briefingTime = process.env.MORNING_BRIEFING_TIME || fileConfig.morningBriefingTime || '08:00';
if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(briefingTime)) {
  throw new Error('MORNING_BRIEFING_TIME must be HH:MM (WIB)');
}

export const ROOT_DIR = ROOT;
export const paths = {
  root: ROOT,
  wallets: path.join(ROOT, 'wallets.json'),
  state: path.join(ROOT, 'state.json'),
  logDir: path.join(ROOT, 'logs'),
};

export const config = {
  rpcUrl: process.env.RPC_URL || fileConfig.rpcUrl || 'https://solana-rpc.publicnode.com',
  fallbackRpcUrl: process.env.FALLBACK_RPC_URL || fileConfig.fallbackRpcUrl || 'https://api.mainnet-beta.solana.com',
  wsUrl: process.env.WS_URL || fileConfig.wsUrl || 'wss://solana-rpc.publicnode.com',
  fallbackWsUrl: process.env.FALLBACK_WS_URL || fileConfig.fallbackWsUrl || 'wss://api.mainnet-beta.solana.com',
  telegram: {
    morningBriefingTime: briefingTime,
    token: process.env.TELEGRAM_BOT_TOKEN || fileConfig.telegramBotToken || '',
    chatId: Number(process.env.TELEGRAM_CHAT_ID || fileConfig.telegramChatId) || 0,
    pollTimeoutSec: Math.max(0, Math.min(50, num(process.env.TELEGRAM_POLL_TIMEOUT_SEC ?? fileConfig.telegramPollTimeoutSec, 30))),
    pollIdleDelayMs: Math.max(1000, num(process.env.TELEGRAM_POLL_IDLE_DELAY_MS ?? fileConfig.telegramPollIdleDelayMs, 2000)),
    pollMaxBackoffMs: Math.max(5000, num(process.env.TELEGRAM_POLL_MAX_BACKOFF_MS ?? fileConfig.telegramPollMaxBackoffMs, 60_000)),
  },
  // Minimum USD value of a trade to report (0 = report all trades)
  minTradeUsd: num(process.env.MIN_TRADE_USD ?? fileConfig.minTradeUsd, 0),
  // How far back to backfill on startup (minutes)
  backfillMinutes: num(process.env.BACKFILL_MINUTES ?? fileConfig.backfillMinutes, 10),
  jupiterApiKey: process.env.JUPITER_API_KEY || fileConfig.jupiterApiKey || '',
  solMint: 'So11111111111111111111111111111111111111112',
  usdcMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  usdtMint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
};
