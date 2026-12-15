import { config } from './config.js';
import { formatTradeEvent } from './trade-format.js';
import { fetchWalletBalances } from './balances.js';
import { addWallet, removeWallet, listWallets } from './wallets.js';

const MAX_LEN = 4000;
let balanceConnection = null;

export function telegramEnabled() {
  return Boolean(config.telegram.token && config.telegram.chatId);
}

async function post(method, body) {
  if (!telegramEnabled()) return null;
  try {
    const response = await fetch(`https://api.telegram.org/bot${config.telegram.token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: config.telegram.chatId, ...body }),
      signal: AbortSignal.timeout(15_000),
    });
    const json = await response.json().catch(() => null);
    if (!response.ok || json?.ok === false) {
      console.error(`[telegram] ${method} failed: ${response.status} ${json?.description || ''}`);
      return null;
    }
    return json.result;
  } catch (error) {
    console.error(`[telegram] ${method} error: ${error.message}`);
    return null;
  }
}

export async function sendHtml(html) {
  const text = html.length > MAX_LEN ? `${html.slice(0, MAX_LEN - 20)}\n[Message truncated]` : html;
  return post('sendMessage', { text, parse_mode: 'HTML', disable_web_page_preview: true });
}

function esc(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export async function notifyTrade(event) {
  return sendHtml(formatTradeEvent(event));
}

export function setBalanceConnection(connection) {
  balanceConnection = connection;
}

async function showBalances(argument) {
  if (!balanceConnection) return sendHtml('<b>Balance report is unavailable.</b>');
  const wallets = listWallets().filter(wallet => !argument || wallet.address === argument || wallet.name.toLowerCase() === argument.toLowerCase());
  if (!wallets.length) return sendHtml('No matching tracked wallet. Use <code>/wallets</code> to see tracked wallets.');
  const lines = ['<b>Tracked Wallet Balances</b>', ''];
  for (const wallet of wallets) {
    try {
      const result = await fetchWalletBalances(balanceConnection, wallet);
      lines.push(`<b>${esc(wallet.name)}</b> (<code>${esc(wallet.address)}</code>)`);
      lines.push(`SOL: ${result.sol.toLocaleString('en-US', { maximumFractionDigits: 6 })}`);
      for (const token of result.tokens.slice(0, 25)) {
        lines.push(`${esc(token.label)}: ${token.amount.toLocaleString('en-US', { maximumFractionDigits: 8 })} (<code>${esc(token.mint)}</code>)`);
      }
      if (!result.tokens.length) lines.push('No SPL token balances.');
    } catch (error) {
      lines.push(`Balance query failed: ${esc(error.message)}`);
    }
    lines.push('');
  }
  return sendHtml(lines.join('\n'));
}

export async function handleCommand(message) {
  const text = (message.text || '').trim();
  const [rawCommand, ...args] = text.split(/\s+/);
  const command = rawCommand.split('@')[0];
  if (command === '/balances') return showBalances(args.join(' ') || null);
  if (command === '/wallets') {
    const wallets = listWallets();
    if (!wallets.length) return sendHtml('No wallets are being tracked. Add one with <code>/addwallet &lt;address&gt; [name]</code>.');
    return sendHtml(['<b>Tracked Wallets</b>', '', ...wallets.map((wallet, index) => `${index + 1}. <b>${esc(wallet.name)}</b>\n<code>${esc(wallet.address)}</code>`)].join('\n'));
  }
  if (command === '/addwallet') {
    const [address, ...nameParts] = args;
    if (!address) return sendHtml('Usage: <code>/addwallet &lt;address&gt; [name]</code>');
    const result = addWallet({ address, name: nameParts.join(' ') });
    if (!result.ok) return sendHtml(`Could not add wallet: ${esc(result.error)}`);
    return sendHtml(`${result.updated ? 'Wallet updated' : 'Wallet added'}: <b>${esc(result.wallet.name)}</b>\n<code>${esc(result.wallet.address)}</code>`);
  }
  if (command === '/removewallet') {
    const [address] = args;
    if (!address) return sendHtml('Usage: <code>/removewallet &lt;address&gt;</code>');
    const result = removeWallet(address);
    return sendHtml(result.ok ? `Wallet removed: <code>${esc(address)}</code>` : `Could not remove wallet: ${esc(result.error)}`);
  }
  if (command === '/help' || command === '/start') {
    return sendHtml(['<b>Solana Wallet Tracker Commands</b>', '', '<code>/balances [wallet name or address]</code> — show SOL and token balances', '<code>/wallets</code> — list tracked wallets', '<code>/addwallet &lt;address&gt; [name]</code> — track a wallet', '<code>/removewallet &lt;address&gt;</code> — stop tracking a wallet'].join('\n'));
  }
}

async function fetchUpdates(offset) {
  try {
    const response = await fetch(`https://api.telegram.org/bot${config.telegram.token}/getUpdates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ offset: offset == null ? undefined : offset + 1, limit: 100, timeout: 0 }),
      signal: AbortSignal.timeout(10_000),
    });
    const json = await response.json().catch(() => null);
    if (!response.ok || !json?.ok) {
      console.warn(`[telegram] getUpdates failed: ${response.status} ${json?.description || ''}`);
      return [];
    }
    return Array.isArray(json.result) ? json.result : [];
  } catch (error) {
    console.warn(`[telegram] getUpdates error: ${error.message}`);
    return [];
  }
}

export async function listenCommands() {
  let offset = null;
  console.log('[telegram] command listener started');
  while (true) {
    const updates = await fetchUpdates(offset);
    if (!updates.length) {
      await new Promise(resolve => setTimeout(resolve, 3000));
      continue;
    }
    for (const update of updates) {
      if (typeof update.update_id !== 'number') continue;
      offset = update.update_id;
      const message = update.message || {};
      if (String(message.chat?.id) === String(config.telegram.chatId) && message.text) {
        await handleCommand(message).catch(error => console.warn(`[telegram] command failed: ${error.message}`));
      }
    }
  }
}
