import fs from 'node:fs';
import { Connection, PublicKey } from '@solana/web3.js';
import { config, paths } from './config.js';
import { identifyTrades } from './trade.js';
import { listWallets } from './wallets.js';
import { solPriceUsd, tokenMeta, tokenLabel } from './price.js';
import { notifyTrade, setBalanceConnection } from './telegram.js';

function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(paths.state, 'utf8'));
    if (Array.isArray(s.seen)) return s;
  } catch { /* fresh */ }
  return { seen: [], cursors: {} };
}

function saveState(state) {
  try { fs.writeFileSync(paths.state, JSON.stringify(state, null, 2)); } catch { /* ignore */ }
}

function fmtDateTime(ms) {
  // Waktu Indonesia Barat (UTC+7)
  const d = new Date(ms + 7 * 3600_000);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} WIB`;
}

export class TradeTracker {
  constructor() {
    this.state = loadState();
    this.seen = new Set(this.state.seen);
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
    if (this.seen.has(k) || this.queue.some(q => q.k === k)) return;
    this.queue.push({ k, wallet, signature, at: Date.now() });
  }

  markSeen(k) {
    this.seen.add(k);
    this.state.seen.push(k);
    // Batasi histori: simpan 5000 terakhir saja
    if (this.state.seen.length > 5000) {
      const drop = this.state.seen.splice(0, this.state.seen.length - 5000);
      for (const d of drop) this.seen.delete(d);
    }
    this.state.lastUpdate = new Date().toISOString();
    saveState(this.state);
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
        for (const s of sigs) {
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
      const batch = this.queue.splice(0, 15);
      for (const item of batch) {
        if (this.seen.has(item.k)) continue;
        try {
          await this.processTx(item);
        } catch (e) {
          this.stats.errors++;
          if (await this.failover(e)) this.queue.unshift(item);
          else {
            console.warn(`[tx] ${item.signature.slice(0, 10)} failed: ${e.message}`);
            this.markSeen(item.k);
          }
          continue;
        }
        this.markSeen(item.k);
      }
    } finally {
      this.draining = false;
    }
  }

  async processTx({ wallet, signature }) {
    const tx = await this.conn.getTransaction(signature, {
      commitment: 'confirmed',
      maxSupportedTransactionVersion: 1,
    });
    if (!tx || tx.meta?.err) return;
    this.stats.txs++;

    if (!tx.meta.preTokenBalances || !tx.meta.postTokenBalances) return;
    const walletMeta = this.wallets.find(w => w.address === wallet);
    const walletName = walletMeta?.name || wallet.slice(0, 6);
    const solPrice = await solPriceUsd();
    const trades = identifyTrades(tx, wallet, solPrice);
    for (const trade of trades) {
      if (config.minTradeUsd > 0 && (trade.amountUsd ?? 0) < config.minTradeUsd) {
        this.stats.skipped++;
        continue;
      }
      const meta = await tokenMeta(trade.tokenMint);
      const event = {
        ...trade,
        wallet,
        walletName,
        tokenSymbol: meta?.symbol || null,
        tokenName: meta?.name || tokenLabel(meta, trade.tokenMint),
        signature,
        datetime: new Date((tx.blockTime || Date.now() / 1000) * 1000).toLocaleString('en-US', { timeZone: 'UTC', timeZoneName: 'short' }),
      };
      if (trade.type === 'BUY') this.stats.buys++;
      else this.stats.sells++;
      console.log(`[${trade.type}] ${walletName} | ${event.tokenSymbol || trade.tokenMint} | ${trade.tokenAmount} | ${trade.type === 'SELL' ? `${trade.soldPercent?.toFixed(2)}% sold` : ''}`);
      await notifyTrade(event);
    }
  }

  async stop() {
    this.running = false;
    clearInterval(this.timer);
    clearInterval(this.reconcileTimer);
    for (const id of this.subs.values()) {
      await this.conn.removeOnLogsListener(id).catch(() => {});
    }
    this.subs.clear();
  }
}
