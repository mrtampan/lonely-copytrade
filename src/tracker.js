import { Connection, PublicKey } from '@solana/web3.js';
import { config, paths } from './config.js';
import { identifyTrades } from './trade.js';
import { listWallets } from './wallets.js';
import { solPriceUsd, tokenMeta, tokenLabel } from './price.js';
import { notifyTrade, sendHtml, setBalanceConnection } from './telegram.js';
import { loadState, saveState, buildPositions, briefingDay, formatBriefings } from './monitoring.js';

export class TradeTracker {
  constructor() {
    this.state = loadState(paths.state);
    this.seen = new Set(this.state.seen);
    this.recorded = new Set(
      Object.entries(this.state.trades).flatMap(([wallet, trades]) =>
        trades.map(trade => this.key(wallet, trade.signature))),
    );
    this.sendingBriefing = false;
    this.subs = new Map();
    this.queue = [];
    this.draining = false;
    this.running = false;
    this.rpcUrls = [...new Set([config.rpcUrl, config.fallbackRpcUrl].filter(Boolean))];
    this.rpcIndex = 0;
    this.conn = this.createConnection();
    setBalanceConnection(this.conn);
    this.stats = { txs: 0, buys: 0, sells: 0, errors: 0, skipped: 0 };
  }

  createConnection() {
    const rpcUrl = this.rpcUrls[this.rpcIndex];
    const wsUrl = this.rpcIndex === 0 ? config.wsUrl : config.fallbackWsUrl;
    return new Connection(rpcUrl, {
      commitment: 'confirmed',
      ...(wsUrl ? { wsEndpoint: wsUrl } : {}),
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
    setBalanceConnection(this.conn);
    for (const wallet of this.wallets) this.subscribe(wallet);
    return true;
  }

  get wallets() {
    return listWallets();
  }

  key(wallet, signature) {
    return `${wallet}:${signature}`;
  }

  enqueue(wallet, signature) {
    if (!this.running) return;
    const k = this.key(wallet, signature);
    if (this.seen.has(k) || this.recorded.has(k) || this.queue.some(q => q.k === k)) return;
    this.queue.push({ k, wallet, signature, retryAt: 0 });
  }

  commitState(changes) {
    const next = { ...this.state, ...changes, lastUpdate: new Date().toISOString() };
    saveState(paths.state, next);
    this.state = next;
  }

  recordTransaction({ k, wallet }, events) {
    const seen = [...this.state.seen, k].slice(-5000);
    if (events.length) {
      const history = [...(this.state.trades[wallet] ?? []), ...events]
        .sort((a, b) => a.slot - b.slot || a.timestamp - b.timestamp);
      this.commitState({
        seen,
        trades: { ...this.state.trades, [wallet]: history },
        positions: { ...this.state.positions, [wallet]: buildPositions(history) },
      });
      this.recorded.add(k);
    } else {
      this.commitState({ seen });
    }
    this.seen.add(k);
    if (this.seen.size > seen.length) this.seen.delete(this.seen.values().next().value);
  }

  async sendMorningBriefing() {
    if (!this.running || this.sendingBriefing || this.draining || this.queue.length) return;
    const day = briefingDay(new Date(), config.telegram.morningBriefingTime);
    if (!day) return;
    const sent = new Set(this.state.morningBriefing?.date === day.date
      ? this.state.morningBriefing.wallets : []);
    this.sendingBriefing = true;
    try {
      const reports = formatBriefings(this.state, this.wallets, day);
      for (const { address, html } of reports) {
        if (!this.running) break;
        if (sent.has(address) || !await sendHtml(html)) continue;
        sent.add(address);
        this.commitState({ morningBriefing: { date: day.date, wallets: [...sent] } });
      }
    } catch (error) {
      console.warn(`[briefing] ${error.message}`);
    } finally {
      this.sendingBriefing = false;
    }
  }

  async start() {
    this.running = true;
    const wallets = this.wallets;
    if (!wallets.length) throw new Error('Belum ada wallet. Tambahkan dulu: node src/cli.js add <address> <nama>');
    console.log(`[tracker] monitoring ${wallets.length} wallets via ${this.rpcUrls[this.rpcIndex]}`);
    for (const w of wallets) this.subscribe(w);
    this.timer = setInterval(() => this.drain(), 1500);
    this.reconcileTimer = setInterval(() => this.reconcile(), 90_000);
    await this.backfill();
    this.briefingTimer = setInterval(() => void this.sendMorningBriefing(), 60_000);
  }

  subscribe(w) {
    if (this.subs.has(w.address)) return;
    const id = this.conn.onLogs(new PublicKey(w.address), (event) => {
      if (event.err) return;
      this.enqueue(w.address, event.signature);
    }, 'confirmed');
    this.subs.set(w.address, id);
  }

  // Tangkap tx yang terlewat saat downtime/WS putus.
  async backfill() {
    const since = Date.now() - config.backfillMinutes * 60_000;
    for (const w of this.wallets) {
      try {
        const sigs = await this.conn.getSignaturesForAddress(new PublicKey(w.address), { limit: 30 }, 'confirmed');
        for (const s of sigs.reverse()) {
          if (!s.blockTime || s.blockTime * 1000 < since) continue;
          if (s.err) continue;
          this.enqueue(w.address, s.signature);
        }
      } catch (e) {
        console.warn(`[backfill] ${w.name}: ${e.message}`);
      }
    }
  }

  async reconcile() {
    const current = new Set(this.wallets.map(w => w.address));
    for (const [addr, id] of [...this.subs]) {
      if (current.has(addr)) continue;
      await this.conn.removeOnLogsListener(id).catch(() => {});
      this.subs.delete(addr);
      console.log(`[tracker] stop memantau ${addr.slice(0, 8)}`);
    }
    for (const w of this.wallets) this.subscribe(w);
    await this.backfill();
  }

  async drain() {
    if (this.draining || !this.running) return;
    this.draining = true;
    try {
      const count = this.queue.length;
      let processed = 0;
      for (let i = 0; i < count && processed < 15 && this.running; i++) {
        const item = this.queue.shift();
        if (this.seen.has(item.k) || this.recorded.has(item.k)) continue;
        if (item.retryAt > Date.now()) {
          this.queue.push(item);
          continue;
        }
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
        try {
          this.recordTransaction(item, events);
        } catch (error) {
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

  async readTrades({ wallet, signature }) {
    const tx = await this.conn.getTransaction(signature, {
      commitment: 'confirmed',
      maxSupportedTransactionVersion: 1,
    });
    if (!tx) throw new Error('Transaction unavailable');
    this.stats.txs++;
    if (!tx.meta || tx.meta.err || !tx.meta.preTokenBalances || !tx.meta.postTokenBalances) return [];

    const walletName = this.wallets.find(w => w.address === wallet)?.name || wallet.slice(0, 6);
    const solPrice = await solPriceUsd();
    const trades = identifyTrades(tx, wallet, solPrice);
    const timestamp = tx.blockTime == null ? Date.now() : tx.blockTime * 1000;
    const events = [];
    for (const trade of trades) {
      const meta = await tokenMeta(trade.tokenMint);
      events.push({
        ...trade,
        wallet,
        walletName,
        tokenSymbol: meta?.symbol || null,
        tokenName: meta?.name || tokenLabel(meta, trade.tokenMint),
        signature,
        slot: tx.slot,
        timestamp,
        datetime: new Date(timestamp).toLocaleString('en-US', { timeZone: 'UTC', timeZoneName: 'short' }),
      });
    }
    return events;
  }

  async reportTrade(event) {
    if (config.minTradeUsd > 0 && (event.amountUsd ?? 0) < config.minTradeUsd) {
      this.stats.skipped++;
      return;
    }
    if (event.type === 'BUY') this.stats.buys++;
    else this.stats.sells++;
    console.log(`[${event.type}] ${event.walletName} | ${event.tokenSymbol || event.tokenMint} | ${event.tokenAmount} | ${event.type === 'SELL' ? `${event.soldPercent?.toFixed(2)}% sold` : ''}`);
    await notifyTrade(event);
  }

  async stop() {
    this.running = false;
    clearInterval(this.timer);
    clearInterval(this.reconcileTimer);
    clearInterval(this.briefingTimer);
    for (const id of this.subs.values()) {
      await this.conn.removeOnLogsListener(id).catch(() => {});
    }
    this.subs.clear();
  }
}
