import fs from 'node:fs';
import { paths } from './config.js';

export function appendJournal(entry) {
  let journal;
  try {
    journal = JSON.parse(fs.readFileSync(paths.journal, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    journal = { version: 1, entries: [] };
  }

  if (!Array.isArray(journal.entries)) throw new Error('journal.json must contain an entries array.');
  const id = `${entry.mode}:${entry.targetSignature}:${entry.action}:${entry.tokenMint}`;
  if (journal.entries.some(item => item.id === id)) return false;
  journal.entries.push({ id, ...entry, recordedAt: new Date().toISOString() });
  fs.writeFileSync(`${paths.journal}.tmp`, JSON.stringify(journal, null, 2), 'utf8');
  fs.renameSync(`${paths.journal}.tmp`, paths.journal);
  return true;
}
