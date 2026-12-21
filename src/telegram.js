import { config } from './config.js';
import { formatCopytradeEvent } from './trade-format.js';

let commandController;

export function telegramEnabled() {
  return Boolean(config.telegram.token && config.telegram.chatId);
}

export async function sendHtml(text) {
  if (!telegramEnabled()) return false;
  try {
    const response = await fetch(`https://api.telegram.org/bot${config.telegram.token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: config.telegram.chatId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || result?.ok === false) {
      console.error(`[telegram] sendMessage failed: ${response.status} ${result?.description || ''}`);
      return false;
    }
    return true;
  } catch (error) {
    console.error(`[telegram] sendMessage error: ${error.message}`);
    return false;
  }
}

export async function notifyCopytrade(trade) {
  if (!telegramEnabled()) return;
  return sendHtml(formatCopytradeEvent(trade));
}

export function stopCommandListener() {
  commandController?.abort();
  commandController = null;
}

export async function listenCommands(onMorningReport) {
  stopCommandListener();
  commandController = new AbortController();
  const { signal } = commandController;
  let offset;

  while (!signal.aborted && telegramEnabled()) {
    try {
      const response = await fetch(`https://api.telegram.org/bot${config.telegram.token}/getUpdates`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          offset,
          limit: 100,
          timeout: 30,
          allowed_updates: ['message'],
        }),
        signal,
      });
      const result = await response.json();
      if (!response.ok || !result.ok) throw new Error(result.description || `HTTP ${response.status}`);
      for (const update of result.result || []) {
        offset = update.update_id + 1;
        const message = update.message;
        if (String(message?.chat?.id) !== String(config.telegram.chatId)) continue;
        const command = (message.text || '').trim().split(/\s+/)[0].split('@')[0];
        if (command === '/morning_report') {
          const sent = await onMorningReport();
          if (!sent) await sendHtml('The report is not ready while trades are being processed. Try again shortly.');
        }
        else if (command === '/help' || command === '/start') {
          await sendHtml('<b>Copytrade commands</b>\n<code>/morning_report</code> - send yesterday\'s report.');
        }
      }
    } catch (error) {
      if (signal.aborted) break;
      console.warn(`[telegram] command polling failed: ${error.message}`);
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
  }
}
