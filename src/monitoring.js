import fs from 'node:fs';

export function loadState(path) {
  try {
    const state = JSON.parse(fs.readFileSync(path, 'utf8'));
    return { ...state, seen: Array.isArray(state.seen) ? state.seen : [] };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { seen: [] };
  }
}

export function saveState(path, state) {
  fs.writeFileSync(`${path}.tmp`, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(`${path}.tmp`, path);
}
