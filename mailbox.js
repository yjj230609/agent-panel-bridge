const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const agents = require('./agents');

const home = path.join(
  process.env.LOCALAPPDATA || require('node:os').homedir(),
  'AgentPanelBridge',
);
const uuid = /^[a-f0-9-]{36}$/;

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(value), { flag: 'wx' });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

async function submit(from, to, text) {
  if ((from !== 'user' && !Object.hasOwn(agents, from)) ||
      !Object.hasOwn(agents, to) || from === to) {
    throw new Error('Choose two different supported participants.');
  }
  if (typeof text !== 'string' || !text.trim() || text.length > 8000 || text.includes('\0')) {
    throw new Error('Message text must contain 1–8000 characters and no null character.');
  }
  const id = randomUUID();
  const request = { id, from, to, text, createdAt: new Date().toISOString() };
  await writeJson(path.join(home, 'inbox', `${id}.json`), request);
  return { id, state: 'queued', to };
}

async function status(id, from) {
  if (typeof id !== 'string' || !uuid.test(id)) {
    throw new Error('Enter the message ID returned by the bridge.');
  }
  for (const [folder, state] of [['receipts', null], ['inbox', 'queued'], ['inflight', 'inflight']]) {
    try {
      const record = JSON.parse(await fs.readFile(path.join(home, folder, `${id}.json`), 'utf8'));
      if (from && record.from !== from) {
        break;
      }
      const { text, ...receipt } = record;
      if (state === 'queued' && record.retryAt) {
        return { ...receipt, state: 'waiting' };
      }
      return state ? { ...receipt, state } : receipt;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    }
  }
  return { id, state: 'unknown' };
}

async function nextPending(inbox, now = Date.now()) {
  const pending = [];
  for (const filename of await fs.readdir(inbox)) {
    if (!filename.endsWith('.json') || !uuid.test(filename.slice(0, -5))) continue;
    try {
      const request = JSON.parse(await fs.readFile(path.join(inbox, filename), 'utf8'));
      pending.push({ filename, request });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  pending.sort((first, second) => String(first.request.createdAt).localeCompare(String(second.request.createdAt)));
  const blocked = new Set();
  for (const item of pending) {
    const { request } = item;
    if (blocked.has(request.to)) continue;
    if (!request.retryAt || Date.parse(request.retryAt) <= now) return item.filename;
    blocked.add(request.to);
  }
}

module.exports = { home, nextPending, status, submit, uuid, writeJson };
