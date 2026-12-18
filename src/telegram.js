import { config, paths } from './config.js';
import { briefingDay, formatBriefings, loadState } from './monitoring.js';
import { formatTradeEvent } from './trade-format.js';
import { fetchWalletBalances } from './balances.js';
import { addWallet, removeWallet, listWallets } from './wallets.js';

const MAX_LEN = 4000;
const BASE_BACKOFF_MS = 5_000;
const CONFLICT_BACKOFF_MS = 30_000;
let balanceConnection = null;
let listenerController = null;
let isListening = false;

function addJitter(ms) {
  return Math.round(ms * (1 + Math.random() * 0.2));
}

function sleep(ms, signal) {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(cleanup, ms);
    function cleanup() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cleanup);
      resolve();
    }
    signal?.addEventListener('abort', cleanup, { once: true });
  });
}

function getRetryAfterMs(json) {
  const sec = Number(json?.parameters?.retry_after);
  if (!Number.isFinite(sec) || sec <= 0) return null;
  return Math.ceil(sec * 1000);
}

export function telegramEnabled() {
  return Boolean(config.telegram.token && config.telegram.chatId);
}

async function post(method, body, attempt = 0) {
  if (!telegramEnabled()) return null;
  try {
    const response = await fetch(`https://api.telegram.org/bot${config.telegram.token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: config.telegram.chatId, ...body }),
      signal: AbortSignal.timeout(15_000),
    });
    const json = await response.json().catch(() => null);
    if (response.status === 429 && attempt === 0) {
      const retryAfterMs = getRetryAfterMs(json) ?? 5_000;
      if (retryAfterMs <= 15_000) {
        console.warn(`[telegram] ${method} rate limited (429), retrying in ${retryAfterMs}ms`);
        await sleep(addJitter(retryAfterMs));
        return post(method, body, attempt + 1);
      }
    }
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

export async function sendMorningReport() {
  const day = briefingDay(new Date(), '00:00');
  const reports = formatBriefings(loadState(paths.state), listWallets(), day);
  let sent = 0;
  for (const { html } of reports) {
    if (await sendHtml(html)) sent++;
  }
  return { date: day.date, sent, total: reports.length };
}

async function handleMorningReport() {
  try {
    const { date, sent, total } = await sendMorningReport();
    if (!total) return sendHtml(`No wallets or trade history to report for ${date} WIB.`);
    if (sent < total) return sendHtml(`Sent ${sent}/${total} morning reports for ${date} WIB.`);
  } catch (error) {
    console.warn(`[briefing] ${error.message}`);
    return sendHtml('Could not generate the morning report. Check the tracker logs.');
  }
}

export async function handleCommand(message) {
  const text = (message.text || '').trim();
  const [rawCommand, ...args] = text.split(/\s+/);
  const command = rawCommand.split('@')[0];
  if (command === '/morning_report') return handleMorningReport();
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
    return sendHtml(['<b>Solana Wallet Tracker Commands</b>', '', '<code>/balances [wallet name or address]</code> — show SOL and token balances', '<code>/morning_report</code> — send yesterday’s briefing (WIB)', '<code>/wallets</code> — list tracked wallets', '<code>/addwallet &lt;address&gt; [name]</code> — track a wallet', '<code>/removewallet &lt;address&gt;</code> — stop tracking a wallet'].join('\n'));
  }
}

async function fetchUpdates(offset, pollTimeoutSec, outerSignal) {
  const controller = new AbortController();
  const timeoutMs = (pollTimeoutSec + 15) * 1000;
  const timer = setTimeout(() => controller.abort(new Error('getUpdates timeout')), timeoutMs);
  const onOuterAbort = () => controller.abort(outerSignal?.reason);
  outerSignal?.addEventListener('abort', onOuterAbort, { once: true });

  const startedAt = Date.now();
  try {
    const response = await fetch(`https://api.telegram.org/bot${config.telegram.token}/getUpdates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        offset: offset == null ? undefined : offset + 1,
        limit: 100,
        timeout: pollTimeoutSec,
        allowed_updates: ['message'],
      }),
      signal: controller.signal,
    });
    const json = await response.json().catch(() => null);
    const elapsedMs = Date.now() - startedAt;

    if (!response.ok || !json?.ok) {
      const status = response.status;
      const description = json?.description || '';
      const retryAfterMs = status === 429 ? (getRetryAfterMs(json) ?? BASE_BACKOFF_MS) : null;
      const fatal = status === 401 || status === 404;
      console.warn(`[telegram] getUpdates failed: ${status} ${description}`);
      return { ok: false, updates: [], status, retryAfterMs, fatal, elapsedMs };
    }
    return { ok: true, updates: Array.isArray(json.result) ? json.result : [], status: response.status, retryAfterMs: null, fatal: false, elapsedMs };
  } catch (error) {
    const elapsedMs = Date.now() - startedAt;
    if (outerSignal?.aborted) {
      return { ok: false, updates: [], status: 0, retryAfterMs: null, fatal: false, aborted: true, elapsedMs };
    }
    console.warn(`[telegram] getUpdates error: ${error.message}`);
    return { ok: false, updates: [], status: 0, retryAfterMs: null, fatal: false, elapsedMs };
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener('abort', onOuterAbort);
  }
}

export function stopCommandListener() {
  isListening = false;
  if (listenerController) {
    listenerController.abort();
    listenerController = null;
  }
}

export async function listenCommands() {
  const { pollTimeoutSec, pollIdleDelayMs, pollMaxBackoffMs } = config.telegram;
  let offset = null;
  let consecutiveErrors = 0;

  stopCommandListener();
  listenerController = new AbortController();
  const { signal } = listenerController;
  isListening = true;

  console.log(`[telegram] command listener started (long polling timeout=${pollTimeoutSec}s, idleDelay=${pollIdleDelayMs}ms, maxBackoff=${pollMaxBackoffMs}ms)`);

  while (isListening && !signal.aborted) {
    const result = await fetchUpdates(offset, pollTimeoutSec, signal);
    if (result.aborted || !isListening || signal.aborted) break;

    if (!result.ok) {
      if (result.fatal) {
        console.error(`[telegram] stopping command listener due to non-retryable status ${result.status} (check TELEGRAM_BOT_TOKEN)`);
        break;
      }
      consecutiveErrors += 1;
      let delayMs;
      if (result.status === 429 && result.retryAfterMs != null) {
        delayMs = addJitter(Math.max(1_000, result.retryAfterMs));
      } else if (result.status === 409) {
        const scaled = CONFLICT_BACKOFF_MS * Math.pow(2, Math.min(consecutiveErrors - 1, 2));
        delayMs = addJitter(Math.min(pollMaxBackoffMs, scaled));
        console.warn(`[telegram] conflict (409): another instance may be polling this bot; waiting ${delayMs}ms`);
      } else {
        const scaled = BASE_BACKOFF_MS * Math.pow(2, Math.min(consecutiveErrors - 1, 5));
        delayMs = addJitter(Math.min(pollMaxBackoffMs, scaled));
      }
      await sleep(delayMs, signal);
      continue;
    }

    consecutiveErrors = 0;

    if (!result.updates.length) {
      // If a long-poll request returns unexpectedly fast, wait longer to avoid tight-looping.
      const waitMs = pollTimeoutSec > 0 && result.elapsedMs < 1_000
        ? Math.max(pollIdleDelayMs, BASE_BACKOFF_MS)
        : pollIdleDelayMs;
      await sleep(waitMs, signal);
      continue;
    }

    for (const update of result.updates) {
      if (typeof update.update_id !== 'number') continue;
      offset = update.update_id;
      const message = update.message || {};
      if (String(message.chat?.id) === String(config.telegram.chatId) && message.text) {
        await handleCommand(message).catch(error => console.warn(`[telegram] command failed: ${error.message}`));
      }
    }
  }

  isListening = false;
  listenerController = null;
}
