import bs58 from 'bs58';
import { Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import { config, paths } from './config.js';
import { loadState, saveState } from './monitoring.js';
import { appendHistory, appendJournal } from './journal.js';
import { largestTokenPool, rawToUi, solPriceUsd } from './price.js';

const SOL = config.solMint;
const LAMPORTS = 1_000_000_000;
const state = loadState(paths.state);
state.copytrade ??= { cooldowns: {}, positions: {}, smartwalletBuys: {} };
const cfg = config.copytrade;
const headers = () => ({ 'Content-Type': 'application/json', ...(config.jupiterApiKey ? { 'x-api-key': config.jupiterApiKey } : {}) });

function save() {
  const latest = loadState(paths.state);
  latest.copytrade = state.copytrade;
  saveState(paths.state, latest);
}
function trader() {
  if (!config.privateSecretKey) throw new Error('PRIVATE_SECRET_KEY is required in live mode.');
  const raw = config.privateSecretKey.trim();
  let secret;
  try { secret = raw.startsWith('[') ? Uint8Array.from(JSON.parse(raw)) : bs58.decode(raw); }
  catch { throw new Error('PRIVATE_SECRET_KEY must be base58 or a Solana JSON byte array.'); }
  return Keypair.fromSecretKey(secret);
}

async function quote(inputMint, outputMint, amount, taker = '') {
  const url = new URL('https://api.jup.ag/swap/v2/order');
  url.search = new URLSearchParams({ inputMint, outputMint, amount: String(amount), ...(taker ? { taker } : {}) });
  const response = await fetch(url, { headers: headers(), signal: AbortSignal.timeout(12_000) });
  if (!response.ok) throw new Error(`Jupiter order ${response.status}: ${await response.text()}`);
  const result = await response.json();
  if (!result.outAmount || result.error || (taker && !result.transaction)) throw new Error(result.errorMessage || result.error || 'No swap route is available.');
  return result;
}

async function executeSwap(inputMint, outputMint, amount) {
  const signer = trader();
  const order = await quote(inputMint, outputMint, amount, signer.publicKey.toBase58());
  const tx = VersionedTransaction.deserialize(Buffer.from(order.transaction, 'base64'));
  tx.sign([signer]);
  const response = await fetch('https://api.jup.ag/swap/v2/execute', {
    method: 'POST', headers: headers(), signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({ signedTransaction: Buffer.from(tx.serialize()).toString('base64'), requestId: order.requestId }),
  });
  if (!response.ok) throw new Error(`Jupiter execute ${response.status}: ${await response.text()}`);
  const result = await response.json();
  if (result.status !== 'Success') throw new Error(result.error || `Swap failed (${result.status || 'unknown'}).`);
  return { signature: result.signature, outAmount: result.outputAmountResult || order.outAmount };
}

let connection;
export function setCopytradeConnection(conn) { connection = conn; }

async function jupiterToken(mint, timeout = 8_000) {
  const url = new URL('https://api.jup.ag/tokens/v2/search');
  url.searchParams.set('query', mint);
  const response = await fetch(url, { headers: headers(), signal: AbortSignal.timeout(timeout) });
  if (!response.ok) throw new Error(`Jupiter token age check ${response.status}`);
  const tokens = await response.json();
  return Array.isArray(tokens) ? tokens.find(item => item?.id === mint) : undefined;
}

function tokenAgeMinutes(token) {
  const createdAt = Date.parse(token?.firstPool?.createdAt);
  if (!Number.isFinite(createdAt) || createdAt <= 0) throw new Error('First pool creation time is unavailable from Jupiter.');
  return Math.max(0, (Date.now() - createdAt) / 60_000);
}

function buyCount(mint) {
  const cutoff = Date.now() - cfg.screening.smartwalletBuyWindowMinutes * 60_000;
  const buys = (state.copytrade.smartwalletBuys[mint] || []).filter(at => at >= cutoff);
  state.copytrade.smartwalletBuys[mint] = buys;
  return buys.length;
}

function screenBuy(mint, token) {
  const age = tokenAgeMinutes(token);
  if (age < cfg.screening.minTokenAgeMinutes) return `token is too young (${age.toFixed(1)} minutes)`;
  if (age > cfg.screening.maxTokenAgeHours * 60) return `token exceeds the maximum age (${(age / 60).toFixed(1)} hours)`;
  const count = buyCount(mint);
  if (count < cfg.screening.minSmartwalletBuys) return `smartwallet buys ${count}/${cfg.screening.minSmartwalletBuys} in the configured window`;
  return null;
}

function cooldownRemaining(mint) {
  const until = Number(state.copytrade.cooldowns[mint] || 0);
  return Math.max(0, until - Date.now());
}

async function buy(event) {
  const mint = event.tokenMint;
  if (cooldownRemaining(mint)) return { status: 'skipped', reason: 'cooldown is active' };
  const token = await jupiterToken(mint);
  const reason = screenBuy(mint, token);
  if (reason) return { status: 'skipped', reason };
  if (!(cfg.minSolDeployPerToken > 0)) return { status: 'skipped', reason: 'minSolDeployPerToken must be greater than zero' };
  const spend = Math.floor(cfg.minSolDeployPerToken * LAMPORTS);
  const amountSol = spend / LAMPORTS;
  if (cfg.mode === 'dryrun') {
    const route = await quote(SOL, mint, spend);
    console.log(`[copytrade][DRYRUN] BUY ${amountSol} SOL -> ${mint}; estimated output=${route.outAmount} raw units`);
    const position = state.copytrade.positions[mint];
    const priorAmount = position?.dryrun ? BigInt(position.tokenAmountOut ?? 0) : 0n;
    state.copytrade.positions[mint] = {
      openedAt: position?.dryrun ? position.openedAt : Date.now(),
      dryrun: true,
      tokenAmountOut: (priorAmount + BigInt(route.outAmount)).toString(),
    };
    save();
    return { status: 'dryrun_quoted', solAmountIn: amountSol, tokenAmountOut: route.outAmount, token };
  }
  const owner = trader();
  const balance = await connection.getBalance(owner.publicKey, 'confirmed');
  const reserve = (cfg.minSolOpen + cfg.gasReserve) * LAMPORTS;
  if (balance - spend < reserve) throw new Error(`Insufficient SOL balance: ${(reserve / LAMPORTS).toFixed(4)} SOL must remain`);
  const result = await executeSwap(SOL, mint, spend);
  state.copytrade.positions[mint] = { openedAt: Date.now(), signature: result.signature };
  save();
  console.log(`[copytrade][LIVE] BUY ${mint} tx=${result.signature}`);
  return { status: 'executed', solAmountIn: amountSol, tokenAmountOut: result.outAmount, botSignature: result.signature, token };
}

async function sellAll(event) {
  const mint = event.tokenMint;
  if (!state.copytrade.positions[mint]) return { status: 'skipped', reason: 'no bot position exists' };
  if (cfg.mode === 'dryrun') {
    console.log(`[copytrade][DRYRUN] SELL ALL ${mint}`);
    const position = state.copytrade.positions[mint];
    delete state.copytrade.positions[mint];
    state.copytrade.cooldowns[mint] = Date.now() + cfg.cooldownHours * 3_600_000;
    save();
    const tokenAmountIn = position.tokenAmountOut || null;
    let solAmountOut = null;
    if (tokenAmountIn != null && BigInt(tokenAmountIn) > 0n) {
      try {
        const route = await quote(mint, SOL, tokenAmountIn);
        solAmountOut = route.outAmount;
      } catch (error) {
        console.warn(`[copytrade][DRYRUN] SELL quote unavailable for ${mint}: ${error.message}`);
      }
    }
    return { status: 'dryrun_simulated', tokenAmountIn, solAmountOut };
  }
  const owner = trader();
  const accounts = await connection.getParsedTokenAccountsByOwner(owner.publicKey, { mint: new PublicKey(mint) }, 'confirmed');
  const amount = accounts.value.reduce((sum, account) => sum + BigInt(account.account.data.parsed.info.tokenAmount.amount), 0n);
  if (amount <= 0n) {
    delete state.copytrade.positions[mint];
    state.copytrade.cooldowns[mint] = Date.now() + cfg.cooldownHours * 3_600_000;
    save();
    console.log(`[copytrade][LIVE] SELL ${mint}: token balance is already zero`);
    return { status: 'empty_balance', tokenAmountIn: '0' };
  }
  const result = await executeSwap(mint, SOL, amount.toString());
  delete state.copytrade.positions[mint];
  state.copytrade.cooldowns[mint] = Date.now() + cfg.cooldownHours * 3_600_000;
  save();
  console.log(`[copytrade][LIVE] SELL ALL ${mint} tx=${result.signature}`);
  return { status: 'executed', tokenAmountIn: amount.toString(), solAmountOut: result.outAmount, botSignature: result.signature };
}

async function copytradeHistory(base, result, token, tokenDecimals) {
  const recordedAt = new Date().toISOString();
  const solReceived = result.solAmountOut != null ? rawToUi(result.solAmountOut, 9) : null;
  const valueSol = result.solAmountIn ?? solReceived;
  const [metadata, pool, solUsd] = await Promise.all([
    token ?? jupiterToken(base.tokenMint, 3_000).catch(() => null),
    largestTokenPool(base.tokenMint),
    valueSol != null ? solPriceUsd() : null,
  ]);
  const decimals = tokenDecimals ?? metadata?.decimals ?? null;
  const rawAmount = result.tokenAmountOut ?? result.tokenAmountIn ?? null;
  const tokenAmount = rawAmount != null && decimals != null ? rawToUi(rawAmount, decimals) : null;
  return {
    mode: base.mode,
    action: base.action,
    status: result.status,
    targetSignature: base.targetSignature,
    botSignature: result.botSignature ?? null,
    recordedAt,
    tokenMint: base.tokenMint,
    tokenSymbol: metadata?.symbol ?? base.tokenSymbol ?? null,
    tokenName: metadata?.name ?? base.tokenName ?? null,
    tokenDecimals: decimals,
    tokenAmount,
    tokenAmountRaw: rawAmount,
    solSpent: result.solAmountIn ?? null,
    solReceived,
    valueUsd: Number.isFinite(solUsd) && solUsd > 0 ? valueSol * solUsd : null,
    entryPriceSol: tokenAmount > 0 && result.solAmountIn != null ? result.solAmountIn / tokenAmount : null,
    marketPriceUsd: metadata?.usdPrice ?? null,
    marketCapUsd: metadata?.mcap ?? null,
    liquidityUsd: metadata?.liquidity ?? null,
    tvlUsd: pool?.tvlUsd ?? null,
    tvlPoolAddress: pool?.address ?? null,
    tvlDex: pool?.dex ?? null,
    firstPoolCreatedAt: metadata?.firstPool?.createdAt ?? null,
  };
}

export async function handleCopytrade(event) {
  if (!cfg.monitorWallet || event.wallet !== cfg.monitorWallet) return;
  const base = {
    mode: cfg.mode,
    targetWallet: event.wallet,
    targetSignature: event.signature,
    action: event.type,
    tokenMint: event.tokenMint,
    tokenSymbol: event.tokenSymbol,
    tokenName: event.tokenName,
    targetTokenAmount: event.tokenAmount,
    targetQuoteAmount: event.quoteAmount,
    targetQuoteSymbol: event.quoteSymbol,
    targetSoldPercent: event.soldPercent,
    tradeTime: new Date(event.timestamp).toISOString(),
  };
  if (event.copytradeEligible === false) {
    try { appendJournal({ ...base, status: 'ignored_backfill' }); }
    catch (error) { console.error(`[journal] Could not write backfill ${event.tokenMint}: ${error.message}`); }
    return;
  }

  let result;
  if (event.type === 'BUY') {
    const buys = state.copytrade.smartwalletBuys[event.tokenMint] ||= [];
    buys.push(Date.now());
    save();
    try { result = await buy(event); }
    catch (error) { result = { status: 'failed', error: error.message }; }
  } else if (event.type === 'SELL') {
    try { result = await sellAll(event); }
    catch (error) { result = { status: 'failed', error: error.message }; }
  } else {
    return;
  }
  const { token, ...outcome } = result;
  try { appendJournal({ ...base, ...outcome }); }
  catch (error) { console.error(`[journal] Could not write ${event.type} ${event.tokenMint}: ${error.message}`); }

  if (!['executed', 'dryrun_quoted', 'dryrun_simulated'].includes(outcome.status)) return;
  const history = await copytradeHistory(base, outcome, token, event.tokenDecimals);
  try { appendHistory(history); }
  catch (error) { console.error(`[history] Could not write ${event.type} ${event.tokenMint}: ${error.message}`); }
  return history;
}

export function copytradeStatus() {
  return { mode: cfg.mode, monitorWallet: cfg.monitorWallet, positions: Object.keys(state.copytrade.positions).length };
}
