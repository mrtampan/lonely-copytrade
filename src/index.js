import { TradeTracker } from './tracker.js';
import { config } from './config.js';
import { listWallets } from './wallets.js';
import { telegramEnabled, listenCommands, stopCommandListener, setBalanceConnection } from './telegram.js';

async function main() {
  console.log('=== Solana Wallet Trade Tracker ===');
  if (!telegramEnabled()) {
    console.error('ERROR: Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env.');
    process.exit(1);
  }
  const wallets = listWallets();
  if (!wallets.length) {
    console.error('ERROR: No tracked wallets. Add one with: node src/cli.js add <address> <name>');
    process.exit(1);
  }

  const tracker = new TradeTracker();
  await tracker.start();
  setBalanceConnection(tracker.conn);

  console.log(`Telegram: ready | minTradeUsd=${config.minTradeUsd} | backfill=${config.backfillMinutes}m`);
  console.log('Waiting for wallet buys and sells...');

  const shutdown = async (sig) => {
    console.log(`\n[${sig}] shutting down...`);
    stopCommandListener();
    await tracker.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  setInterval(() => {
    const s = tracker.stats;
    console.log(`[stats] txs=${s.txs} buys=${s.buys} sells=${s.sells} skip=${s.skipped} errors=${s.errors} queue=${tracker.queue.length}`);
  }, 120_000);

  listenCommands().catch((e) => {
    console.error('Fatal: command listener gagal:', e.message);
    process.exit(1);
  });
}

main().catch(e => {
  console.error('Fatal:', e.message);
  process.exit(1);
});
