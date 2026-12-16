'use strict';
// Usage history is our own log of snapshots: no provider offers subscription
// usage history. One JSON object per line in data/history.jsonl.
const fs = require('fs');
const path = require('path');
const { DATA_DIR, ensureDataDir, iso, toEpochMs } = require('./util');

const FILE = path.join(DATA_DIR, 'history.jsonl');

function record(providerId, windows, provenance, now = Date.now()) {
  ensureDataDir();
  const lines = windows
    .filter((w) => typeof w.usedPercent === 'number')
    .map((w) => JSON.stringify({ t: iso(now), providerId, windowId: w.id, usedPercent: w.usedPercent, provenance }));
  if (lines.length) fs.appendFileSync(FILE, lines.join('\n') + '\n');
}

function readAll() {
  if (!fs.existsSync(FILE)) return [];
  const out = [];
  for (const line of fs.readFileSync(FILE, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch {}
  }
  return out;
}

function prune(retentionDays, now = Date.now()) {
  const cutoff = now - retentionDays * 86400000;
  const kept = readAll().filter((p) => toEpochMs(p.t) >= cutoff);
  ensureDataDir();
  fs.writeFileSync(FILE, kept.map((p) => JSON.stringify(p)).join('\n') + (kept.length ? '\n' : ''));
}

// Last N days, reduced to the highest reading per provider, window and hour.
function recent(days, now = Date.now()) {
  const cutoff = now - days * 86400000;
  const buckets = new Map();
  for (const p of readAll()) {
    const t = toEpochMs(p.t);
    if (t == null || t < cutoff) continue;
    const hour = Math.floor(t / 3600000) * 3600000;
    const key = `${p.providerId}|${p.windowId}|${hour}`;
    const prev = buckets.get(key);
    if (!prev || p.usedPercent > prev.usedPercent) {
      buckets.set(key, { t: iso(hour), providerId: p.providerId, windowId: p.windowId, usedPercent: p.usedPercent, provenance: p.provenance });
    }
  }
  return [...buckets.values()].sort((a, b) => a.t.localeCompare(b.t));
}

module.exports = { record, recent, prune, FILE };
