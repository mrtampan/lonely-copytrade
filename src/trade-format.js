import { config } from './config.js';

function esc(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function short(value) {
  return value ? `${value.slice(0, 5)}…${value.slice(-5)}` : 'Unknown';
}

export function formatTradeEvent(event) {
  const isBuy = event.type === 'BUY';
  const amount = Number(event.tokenAmount || 0).toLocaleString('en-US', { maximumFractionDigits: 8 });
  const quote = event.quoteAmount == null ? '' : `${Number(event.quoteAmount).toLocaleString('en-US', { maximumFractionDigits: 6 })} ${event.quoteSymbol || ''}`;
  const percent = event.type === 'SELL' && event.soldPercent != null ? `\nSold: ${event.soldPercent.toFixed(2)}% of pre-trade balance${event.soldAll ? ' (FULL EXIT)' : ''}` : '';
  const lines = [
    `<b>${isBuy ? 'BUY' : 'SELL'} ${esc(event.tokenSymbol || short(event.tokenMint))}</b>`,
    `Wallet: ${esc(event.walletName)} (${esc(short(event.wallet))})`,
    `Token: ${esc(event.tokenName || event.tokenSymbol || 'Unknown')}`,
    `Amount: ${amount} ${esc(event.tokenSymbol || '')}`,
    ...(quote ? [`Value: ${esc(quote)}`] : []),
    ...(event.amountUsd != null ? [`Value (USD): $${Number(event.amountUsd).toLocaleString('en-US', { maximumFractionDigits: 2 })}`] : []),
    ...(event.type === 'SELL' ? [percent.trim()] : []),
    `Token mint: <code>${esc(event.tokenMint)}</code>`,
    `Time: ${esc(event.datetime)}`,
    `<a href="https://solscan.io/tx/${encodeURIComponent(event.signature)}">View transaction</a>`,
  ].filter(Boolean);
  return lines.join('\n');
}

export function isQuoteMint(mint) {
  return mint === config.solMint || mint === config.usdcMint || mint === config.usdtMint;
}
