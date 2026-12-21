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
const userConfig = loadJson(path.join(ROOT, 'user-config.json'), {});
const morningReportTime = process.env.MORNING_BRIEFING_TIME || '08:00';
if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(morningReportTime)) {
  throw new Error('MORNING_BRIEFING_TIME must use HH:MM format.');
}
export const paths = {
  state: path.join(ROOT, 'state.json'),
  journal: path.join(ROOT, 'journal.json'),
  history: path.join(ROOT, 'history.json'),
};

export const config = {
  rpcUrl: process.env.RPC_URL || fileConfig.rpcUrl || 'https://solana-rpc.publicnode.com',
  fallbackRpcUrl: process.env.FALLBACK_RPC_URL || fileConfig.fallbackRpcUrl || 'https://api.mainnet-beta.solana.com',
  wsUrl: process.env.WS_URL || fileConfig.wsUrl || 'wss://solana-rpc.publicnode.com',
  fallbackWsUrl: process.env.FALLBACK_WS_URL || fileConfig.fallbackWsUrl || 'wss://api.mainnet-beta.solana.com',
  telegram: {
    token: process.env.TELEGRAM_BOT_TOKEN || fileConfig.telegramBotToken || '',
    chatId: Number(process.env.TELEGRAM_CHAT_ID || fileConfig.telegramChatId) || 0,
    morningReportTime,
  },
  // How far back to backfill on startup (minutes)
  backfillMinutes: num(process.env.BACKFILL_MINUTES ?? fileConfig.backfillMinutes, 10),
  jupiterApiKey: process.env.JUPITER_API_KEY || fileConfig.jupiterApiKey || '',
  copytrade: {
    ...userConfig,
    mode: userConfig.mode === 'live' ? 'live' : 'dryrun',
    monitorWallet: userConfig.monitorWallet || '',
    minSolDeployPerToken: num(userConfig.minSolDeployPerToken, 0.01),
    minSolOpen: num(userConfig.minSolOpen, 0.05),
    gasReserve: num(userConfig.gasReserve, 0.02),
    cooldownHours: num(userConfig.cooldownHours, 24),
    screening: {
      minTokenAgeMinutes: num(userConfig.screening?.minTokenAgeMinutes, 5),
      maxTokenAgeHours: num(userConfig.screening?.maxTokenAgeHours, 24),
      minSmartwalletBuys: Math.max(1, Math.floor(num(userConfig.screening?.minSmartwalletBuys, 1))),
      smartwalletBuyWindowMinutes: num(userConfig.screening?.smartwalletBuyWindowMinutes, 60),
    },
  },
  privateSecretKey: process.env.PRIVATE_SECRET_KEY || '',
  solMint: 'So11111111111111111111111111111111111111112',
  usdcMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  usdtMint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
};
