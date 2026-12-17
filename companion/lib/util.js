'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const DATA_DIR = process.env.ACC_DATA_DIR || path.join(ROOT, 'data');

function iso(ms) {
  return ms == null || Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

// Accepts epoch seconds, epoch ms or an ISO string; returns epoch ms or null.
function toEpochMs(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return v > 1e12 ? v : v * 1000;
  if (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v)) return toEpochMs(Number(v));
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

const SENSITIVE_KEY = /token|cookie|secret|password|authorization|api[_-]?key|email|account[_-]?id|user[_-]?id/i;
const EMAIL = /[^\s@"]+@[^\s@"]+\.[^\s@"]+/g;

// Deep copy with anything credential-like or personal removed. Used before any
// provider response is written to disk for debugging.
function sanitize(value) {
  if (Array.isArray(value)) return value.map(sanitize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEY.test(k) ? '[removed]' : sanitize(v);
    }
    return out;
  }
  if (typeof value === 'string') return value.replace(EMAIL, '[email removed]');
  return value;
}

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, obj) {
  ensureDataDir();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

function loadConfig() {
  const defaults = readJson(path.join(ROOT, 'config.default.json'), {});
  const local = readJson(process.env.ACC_CONFIG_FILE || path.join(ROOT, 'config.json'), {});
  const merged = { ...defaults, ...local };
  for (const key of ['providers', 'statusPages', 'codex', 'alerts']) {
    merged[key] = { ...(defaults[key] || {}), ...(local[key] || {}) };
  }
  return merged;
}

module.exports = { ROOT, DATA_DIR, iso, toEpochMs, sanitize, ensureDataDir, readJson, writeJsonAtomic, loadConfig };
