import fs from 'node:fs';
import { basename } from 'node:path';
import { paths } from './config.js';

function readLog(path) {
  let log;
  try {
    log = JSON.parse(fs.readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    log = { version: 1, entries: [] };
  }

  if (!Array.isArray(log?.entries)) throw new Error(`${basename(path)} must contain an entries array.`);
  return log;
}

function appendEntry(path, entry) {
  const log = readLog(path);
  const id = `${entry.mode}:${entry.targetSignature}:${entry.action}:${entry.tokenMint}`;
  if (log.entries.some(item => item.id === id)) return false;
  log.entries.push({ id, recordedAt: new Date().toISOString(), ...entry });
  fs.writeFileSync(`${path}.tmp`, JSON.stringify(log, null, 2), 'utf8');
  fs.renameSync(`${path}.tmp`, path);
  return true;
}

export function appendJournal(entry) {
  return appendEntry(paths.journal, entry);
}

export function appendHistory(entry) {
  return appendEntry(paths.history, entry);
}

export function readHistory() {
  return readLog(paths.history).entries;
}
