import { Connection, PublicKey } from '@solana/web3.js';
import { config, paths } from './config.js';
import { identifyTrades } from './trade.js';
import { solPriceUsd, tokenMeta, tokenLabel } from './price.js';
import { notifyTrade, sendHtml, telegramEnabled } from './telegram.js';
import { handleCopytrade, setCopytradeConnection } from './copytrade.js';
import { loadState, saveState } from './monitoring.js';

const wibClock = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function wibDateAndTime(timestamp = Date.now()) {
  const parts = Object.fromEntries(wibClock.formatToParts(new Date(timestamp)).map(part => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

function previousDate(date) {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10);
}

export class TradeTracker {
  constructor() {
    this.state = loadState(paths.state);
    this.seen = new Set(this.state.seen);
    this.subs = new Map();
    this.queue = [];
    this.draining = false;
    this.running = false;
    this.wallet = config.copytrade.monitorWallet;
    this.rpcUrls = [...new Set([config.rpcUrl, config.fallbackRpcUrl].filter(Boolean))];
    this.rpcIndex = 0;
    this.conn = this.createConnection();
    setCopytradeConnection(this.conn);
    this.stats = { txs: 0, buys: 0, sells: 0, errors: 0 };
  }

  createConnection() {
    return new Connection(this.rpcUrls[this.rpcIndex], {
      commitment: 'confirmed',
      wsEndpoint: this.rpcIndex === 0 ? config.wsUrl : config.fallbackWsUrl,
      disableRetryOnRateLimit: true,
    });
  }

  async failover(error) {
    if (this.rpcUrls.length < 2 || this.rpcIndex !== 0) return false;
    console.warn(`[rpc] Primary RPC failed: ${error.message}. Switching to ${this.rpcUrls[1]}`);
    for (const id of this.subs.values()) await this.conn.removeOnLogsListener(id).catch(() => {});
    this.subs.clear();
    this.rpcIndex = 1;
    this.conn = this.createConnection();
    setCopytradeConnection(this.conn);
    this.subscribe();
    return true;
  }

  key(signature) { return `${this.wallet}:${signature}`; }

  enqueue(signature, backfill = false) {
    if (!this.running) return;
    const key = this.key(signature);
    if (this.seen.has(key) || this.queue.some(item => item.key === key)) return;
    this.queue.push({ key, signature, retryAt: 0, backfill });
  }

  commitTransaction(key, events) {
    const seen = [...this.state.seen, key].slice(-5000);
    const latest = loadState(paths.state);
    const dailyTrades = { ...(latest.dailyTrades || {}) };
    for (const event of events) {
      const date = wibDateAndTime(event.timestamp).date;
      const summary = dailyTrades[date] ||= { buys: 0, sells: 0, fullExits: 0, quotes: {} };
      const quote = summary.quotes[event.quoteSymbol] ||= { spent: 0, received: 0 };
      if (event.type === 'BUY') {
        summary.buys++;
        quote.spent += Number(event.quoteAmount || 0);
      } else {
        summary.sells++;
        if (event.soldAll) summary.fullExits++;
        quote.received += Number(event.quoteAmount || 0);
      }
    }
    const dates = Object.keys(dailyTrades).sort();
    for (const date of dates.slice(0, Math.max(0, dates.length - 8))) delete dailyTrades[date];
    this.state = { ...latest, seen, dailyTrades, lastUpdate: new Date().toISOString() };
    saveState(paths.state, this.state);
    this.seen.add(key);
    if (this.seen.size > seen.length) this.seen.delete(this.seen.values().next().value);
  }

  async start() {
    this.running = true;
    console.log(`[tracker] monitoring ${this.wallet} via ${this.rpcUrls[this.rpcIndex]}`);
    this.subscribe();
    this.timer = setInterval(() => void this.drain(), 1500);
    this.reportTimer = setInterval(() => void this.sendMorningReport(), 60_000);
    await this.backfill();
    void this.sendMorningReport();
  }

  subscribe() {
    if (this.subs.has(this.wallet)) return;
    const id = this.conn.onLogs(new PublicKey(this.wallet), event => {
      if (!event.err) this.enqueue(event.signature);
    }, 'confirmed');
    this.subs.set(this.wallet, id);
  }

  async backfill() {
    const since = Date.now() - config.backfillMinutes * 60_000;
    try {
      const signatures = await this.conn.getSignaturesForAddress(new PublicKey(this.wallet), { limit: 30 }, 'confirmed');
      for (const item of signatures.reverse()) {
        if (item.err || !item.blockTime || item.blockTime * 1000 < since) continue;
        this.enqueue(item.signature, true);
      }
    } catch (error) {
      console.warn(`[backfill] ${error.message}`);
    }
  }

  async drain() {
    if (this.draining || !this.running) return;
    this.draining = true;
    try {
      const count = this.queue.length;
      let processed = 0;
      for (let i = 0; i < count && processed < 15 && this.running; i++) {
        const item = this.queue.shift();
        if (this.seen.has(item.key)) continue;
        if (item.retryAt > Date.now()) { this.queue.push(item); continue; }
        processed++;
        let events;
        try {
          events = await this.readTrades(item);
        } catch (error) {
          this.stats.errors++;
          const switched = await this.failover(error);
          item.attempts = (item.attempts ?? 0) + 1;
          if (item.attempts < 3) {
            item.retryAt = Date.now() + (switched ? 0 : 5000 * item.attempts);
            this.queue.push(item);
          }
          console.warn(`[tx] ${item.signature.slice(0, 10)} failed: ${error.message}`);
          continue;
        }
        try { this.commitTransaction(item.key, events); }
        catch (error) {
          this.stats.errors++;
          item.retryAt = Date.now() + 5000;
          this.queue.push(item);
          console.error(`[state] ${error.message}`);
          continue;
        }
        for (const event of events) await this.reportTrade(event);
      }
    } finally {
      this.draining = false;
    }
  }

  async readTrades({ signature, backfill = false }) {
    const tx = await this.conn.getTransaction(signature, {
      commitment: 'confirmed',
      maxSupportedTransactionVersion: 1,
    });
    if (!tx) throw new Error('Transaction unavailable');
    this.stats.txs++;
    if (!tx.meta || tx.meta.err || !tx.meta.preTokenBalances || !tx.meta.postTokenBalances) return [];

    const solPrice = await solPriceUsd();
    const trades = identifyTrades(tx, this.wallet, solPrice);
    const timestamp = tx.blockTime == null ? Date.now() : tx.blockTime * 1000;
    const events = [];
    for (const trade of trades) {
      const meta = await tokenMeta(trade.tokenMint);
      events.push({
        ...trade,
        wallet: this.wallet,
        walletName: 'Copytrade Target',
        tokenSymbol: meta?.symbol || null,
        tokenName: meta?.name || tokenLabel(meta, trade.tokenMint),
        signature,
        copytradeEligible: !backfill,
        slot: tx.slot,
        timestamp,
        datetime: new Date(timestamp).toLocaleString('en-US', { timeZone: 'UTC', timeZoneName: 'short' }),
      });
    }
    return events;
  }

  async reportTrade(event) {
    await handleCopytrade(event);
    if (event.type === 'BUY') this.stats.buys++;
    else this.stats.sells++;
    console.log(`[${event.type}] ${event.tokenSymbol || event.tokenMint} | ${event.tokenAmount}`);
    await notifyTrade(event);
  }

  async sendMorningReport(force = false) {
    if (!this.running || !telegramEnabled() || this.draining || this.queue.length) return;
    const now = wibDateAndTime();
    if (!force && now.time < config.telegram.morningReportTime) return;
    const date = previousDate(now.date);
    if (!force && this.state.morningReport?.sentForDate === date) return;

    const summary = this.state.dailyTrades?.[date] || { buys: 0, sells: 0, fullExits: 0, quotes: {} };
    const lines = [
      `<b>Morning Report | ${date} WIB</b>`,
      `<b>Copytrade Target</b>`,
      `<code>${this.wallet}</code>`,
      `BUY: ${summary.buys} | SELL: ${summary.sells} | FULL EXIT: ${summary.fullExits}`,
    ];
    for (const [symbol, quote] of Object.entries(summary.quotes)) {
      const format = amount => Number(amount).toLocaleString('en-US', { maximumFractionDigits: 9 });
      lines.push(`${symbol}: spent ${format(quote.spent)} | received ${format(quote.received)} | net ${format(quote.received - quote.spent)}`);
    }
    if (!Object.keys(summary.quotes).length) lines.push('No trades recorded.');

    if (!await sendHtml(lines.join('\n'))) return false;
    const latest = loadState(paths.state);
    this.state = { ...latest, morningReport: { sentForDate: date }, lastUpdate: new Date().toISOString() };
    saveState(paths.state, this.state);
    return true;
  }

  async stop() {
    this.running = false;
    clearInterval(this.timer);
    clearInterval(this.reportTimer);
    for (const id of this.subs.values()) await this.conn.removeOnLogsListener(id).catch(() => {});
    this.subs.clear();
  }
}
