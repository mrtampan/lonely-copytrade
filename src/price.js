import { config } from './config.js';

let cache = { at: 0, price: 0 };

export async function solPriceUsd() {
  if (Date.now() - cache.at < 60_000 && cache.price > 0) return cache.price;
  try {
    const headers = config.jupiterApiKey ? { 'x-api-key': config.jupiterApiKey } : {};
    const res = await fetch(`https://api.jup.ag/price/v3?ids=${config.solMint}`, {
      headers,
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      const data = await res.json();
      const price = Number(data?.[config.solMint]?.usdPrice);
      if (price > 0) { cache = { at: Date.now(), price }; return price; }
    }
  } catch { /* fallback below */ }
  // Fallback: CoinGecko simple price
  try {
    const res = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd', {
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      const data = await res.json();
      const price = Number(data?.solana?.usd);
      if (price > 0) { cache = { at: Date.now(), price }; return price; }
    }
  } catch { /* give up */ }
  return cache.price || 0;
}

// Convert a raw token amount into its UI amount.
export function rawToUi(raw, decimals) {
  const s = raw.toString();
  const neg = s.startsWith('-');
  const digits = (neg ? s.slice(1) : s).padStart(decimals + 1, '0');
  const int = digits.slice(0, digits.length - decimals);
  const frac = digits.slice(digits.length - decimals).replace(/0+$/, '');
  const val = Number(`${int}${frac ? '.' + frac : ''}`);
  return neg ? -val : val;
}

// Token metadata (symbol and name).
const metaCache = new Map();

export async function tokenMeta(mint) {
  if (!mint) return null;
  const hit = metaCache.get(mint);
  if (hit && Date.now() - hit.at < 30 * 60_000) return hit.meta;
  try {
    const res = await fetch(`https://datapi.jup.ag/v1/assets/search?query=${mint}`, {
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      const data = await res.json();
      const list = Array.isArray(data) ? data : (data.data || []);
      const exact = list.find(x => x.id === mint) || list[0];
      if (exact) {
        const meta = { symbol: exact.symbol || null, name: exact.name || null };
        metaCache.set(mint, { at: Date.now(), meta });
        return meta;
      }
    }
  } catch { /* fallback below */ }
  // Token metadata is optional; use the mint address when no metadata is found.
  metaCache.set(mint, { at: Date.now(), meta: null });
  return null;
}

export async function largestTokenPool(mint) {
  try {
    const response = await fetch(`https://api.dexscreener.com/token-pairs/v1/solana/${encodeURIComponent(mint)}`, {
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) return null;
    const pairs = await response.json();
    if (!Array.isArray(pairs)) return null;
    let largest = null;
    for (const pair of pairs) {
      const tvlUsd = pair?.liquidity?.usd;
      if (!pair?.pairAddress || !Number.isFinite(tvlUsd) || tvlUsd < 0) continue;
      if (pair.baseToken?.address !== mint && pair.quoteToken?.address !== mint) continue;
      if (!largest || tvlUsd > largest.tvlUsd) largest = { address: pair.pairAddress, dex: pair.dexId ?? null, tvlUsd };
    }
    return largest;
  } catch {
    return null;
  }
}

export function tokenLabel(meta, mint) {
  if (meta?.symbol && meta?.name && meta.name !== meta.symbol) return `${meta.symbol} (${meta.name})`;
  if (meta?.symbol) return meta.symbol;
  if (meta?.name) return meta.name;
  return mint ? `${mint.slice(0, 4)}…${mint.slice(-4)}` : 'Unknown';
}
