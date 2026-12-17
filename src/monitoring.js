import fs from 'node:fs';

export function loadState(path) {
  let state;
  try {
    state = JSON.parse(fs.readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    state = {};
  }
  return {
    ...state,
    seen: state.seen ?? [],
    cursors: state.cursors ?? {},
    trades: state.trades ?? {},
    positions: state.positions ?? {},
    morningBriefing: state.morningBriefing ?? null,
  };
}

export function saveState(path, state) {
  fs.writeFileSync(`${path}.tmp`, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(`${path}.tmp`, path);
}

export function buildPositions(trades) {
  const positions = Object.create(null);
  for (const trade of trades) {
    const cycles = (positions[trade.tokenMint] ??= []);
    let position = cycles.at(-1);
    if (!position || position.closedAt) {
      position = { firstTradeAt: trade.timestamp, closedAt: null, trades: [] };
      cycles.push(position);
    }
    position.trades.push(trade.signature);
    position.lastBalance = trade.balanceAfter;
    if (trade.soldAll) position.closedAt = trade.timestamp;
  }
  return positions;
}

const timeZone = 'Asia/Bangkok';
const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function briefingDay(now, time) {
  const parts = Object.fromEntries(clock.formatToParts(now).map(({ type, value }) => [type, value]));
  if (`${parts.hour}:${parts.minute}` < time) return null;
  const start = Date.parse(`${parts.year}-${parts.month}-${parts.day}T00:00:00+07:00`);
  const yesterday = start - 86_400_000;
  return { date: new Date(yesterday + 7 * 3600_000).toISOString().slice(0, 10), from: yesterday, until: start };
}

function escapeHtml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function formatBriefings(state, wallets, { date, from, until }) {
  const reports = new Map(wallets.map(({ address, name }) => [address, { name, trades: [] }]));
  for (const [address, history] of Object.entries(state.trades)) {
    const trades = history.filter(({ timestamp }) => timestamp >= from && timestamp < until);
    if (!trades.length) continue;
    const name = reports.get(address)?.name || trades.at(-1).walletName;
    reports.set(address, { name, trades });
  }

  return [...reports].map(([address, { name, trades }]) => {
    let buys = 0;
    let exits = 0;
    const totals = new Map();
    for (const trade of trades) {
      const quote = totals.get(trade.quoteSymbol) ?? { spent: 0, received: 0 };
      if (trade.type === 'BUY') {
        buys++;
        quote.spent += trade.quoteAmount;
      } else {
        quote.received += trade.quoteAmount;
        if (trade.soldAll) exits++;
      }
      totals.set(trade.quoteSymbol, quote);
    }

    const format = value => value.toLocaleString('en-US', { maximumFractionDigits: 9 });
    const lines = [
      `<b>Morning Briefing | ${date} WIB</b>`,
      `<b>${escapeHtml(Array.from(name).slice(0, 100).join(''))}</b>`,
      `<code>${escapeHtml(address)}</code>`,
      trades.length ? `BUY: ${buys} | SELL: ${trades.length - buys} | FULL EXIT: ${exits}`
        : 'No buys or sells recorded.',
    ];
    for (const [symbol, { spent, received }] of totals) {
      lines.push(`${symbol}: spent ${format(spent)} | received ${format(received)} | net cash flow ${format(received - spent)}`);
    }
    return { address, html: lines.join('\n') };
  });
}
