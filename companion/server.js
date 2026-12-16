'use strict';
// AI Command Center companion service.
// Binds to 127.0.0.1 only. Serves the dashboard and GET /api/snapshot, which
// follows contracts/snapshot.schema.json. Holds no credentials of any kind.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { ROOT, iso, loadConfig, ensureDataDir } = require('./lib/util');
const { validateSnapshot, SCHEMA_VERSION } = require('./lib/contract');
const history = require('./lib/history');
const routing = require('../shared/routing');
const { route } = routing;
const { fetchCodex } = require('./adapters/codex');
const { readClaude } = require('./adapters/claude');
const { readGrok, saveGrok } = require('./adapters/grok');
const { fetchStatus } = require('./adapters/status');

const VERSION = '0.1.0';
const config = loadConfig();
// Routing thresholds are initial heuristics; config.json "routing" overrides them.
routing.configure(config.routing || {});
const startedAt = Date.now();
const DASHBOARD = path.join(ROOT, 'dashboard', 'index.html');
const ROUTING_JS = path.join(ROOT, 'shared', 'routing.js');

const state = {
  codex: { result: null, error: null, lastSuccessMs: null, lastAttemptMs: null, running: false },
  claudeLastCaptured: null,
  status: {}
};

const log = (...a) => console.log(new Date().toLocaleTimeString(), ...a);

async function pollCodex() {
  if (state.codex.running) return;
  state.codex.running = true;
  state.codex.lastAttemptMs = Date.now();
  try {
    const result = await fetchCodex(config);
    state.codex.result = result;
    state.codex.error = null;
    state.codex.lastSuccessMs = Date.now();
    history.record('chatgpt', result.windows, 'live');
    log('Codex limits updated:', result.windows.map((w) => `${w.label} ${w.usedPercent}%`).join(', ') || 'no windows');
  } catch (e) {
    state.codex.error = e.message;
    log('Codex poll failed:', e.message);
  } finally {
    state.codex.running = false;
  }
}

function checkClaude() {
  const c = readClaude(config);
  if (c.capturedMs && c.capturedMs !== state.claudeLastCaptured) {
    state.claudeLastCaptured = c.capturedMs;
    history.record('claude', c.windows.filter((w) => w.provenance === 'live'), 'live', c.capturedMs);
  }
}

async function pollStatus() {
  await Promise.all(
    Object.entries(config.statusPages).map(async ([id, url]) => {
      state.status[id] = url
        ? await fetchStatus(url)
        : { indicator: 'unknown', description: 'No status page configured', provenance: 'unavailable', asOf: null };
    })
  );
}

const unknownStatus = { indicator: 'unknown', description: 'Not checked yet', provenance: 'unavailable', asOf: null };

function buildChatGPT() {
  const p = config.providers.chatgpt;
  const s = state.codex;
  const stale = s.result && s.lastSuccessMs < Date.now() - 3 * config.codexPollSeconds * 1000;
  const windows = s.result
    ? s.result.windows.map((w) => (stale ? { ...w, provenance: 'stale' } : w))
    : [
        { id: 'session', label: '5-hour session', usedPercent: null, resetsAt: null, windowMinutes: 300, provenance: 'unavailable', asOf: null },
        { id: 'weekly', label: 'Weekly', usedPercent: null, resetsAt: null, windowMinutes: 10080, provenance: 'unavailable', asOf: null }
      ];
  let connection;
  if (s.result && !s.error && !stale) connection = { state: 'live', message: 'Live from codex app-server (account/rateLimits/read)' };
  else if (s.result) connection = { state: 'stale', message: `Showing last good reading. ${s.error || 'Refresh overdue.'}` };
  else if (s.error) connection = { state: 'error', message: s.error };
  else connection = { state: 'unavailable', message: 'First poll in progress' };
  const planLive = s.result && s.result.plan;
  return {
    id: 'chatgpt',
    name: p.name,
    plan: planLive
      ? { value: s.result.plan, provenance: stale ? 'stale' : 'live', asOf: iso(s.lastSuccessMs) }
      : { value: p.planFallback, provenance: 'manual', asOf: null, note: 'From config until Codex reports the plan type.' },
    priceUsdMonthly: p.priceUsdMonthly,
    interface: 'codex-app-server',
    connection: { ...connection, lastSuccessAt: iso(s.lastSuccessMs), lastAttemptAt: iso(s.lastAttemptMs) },
    windows,
    credits: s.result && s.result.credits
      ? { value: s.result.credits, provenance: stale ? 'stale' : 'live', asOf: iso(s.lastSuccessMs) }
      : { value: null, provenance: 'unavailable', asOf: null, note: 'Codex did not report a credit balance.' },
    availability: state.status.chatgpt || unknownStatus,
    unavailableMetrics: [
      { metric: 'ChatGPT web/app message caps', reason: 'Not exposed by any official interface. The limits shown are your Codex limits on the Plus plan.' },
      { metric: 'Usage history from OpenAI', reason: 'No history endpoint. History here is the companion\'s own log.' }
    ]
  };
}

function buildClaude() {
  const p = config.providers.claude;
  const c = readClaude(config);
  return {
    id: 'claude',
    name: p.name,
    plan: { value: c.planText, provenance: 'manual', asOf: null, note: 'Claude Code does not report the plan name; set in config.' },
    priceUsdMonthly: p.priceUsdMonthly,
    interface: 'claude-code-statusline',
    connection: { ...c.connection, lastSuccessAt: iso(c.capturedMs), lastAttemptAt: iso(c.capturedMs) },
    windows: c.windows,
    credits: c.credits,
    availability: state.status.claude || unknownStatus,
    unavailableMetrics: [
      { metric: 'Limits while Claude Code is closed', reason: 'Claude Code only reports limits to its status line during an active session.' },
      { metric: 'Extra usage balance', reason: 'Not included in the status line data.' },
      { metric: 'Usage history from Anthropic', reason: 'No history interface. History here is the companion\'s own log.' }
    ]
  };
}

function buildGrok() {
  const p = config.providers.grok;
  const g = readGrok(config);
  return {
    id: 'grok',
    name: p.name,
    plan: { value: g.planText, provenance: 'manual', asOf: null },
    priceUsdMonthly: p.priceUsdMonthly,
    interface: 'manual',
    connection: { ...g.connection, lastSuccessAt: iso(g.enteredMs), lastAttemptAt: iso(g.enteredMs) },
    windows: g.windows,
    credits: g.credits,
    availability: state.status.grok || unknownStatus,
    unavailableMetrics: [
      { metric: 'Automatic usage pool reading', reason: 'xAI offers no supported API or CLI output for the subscription pool. It is only shown at grok.com Settings > Usage.' },
      { metric: 'Session (short-window) limit', reason: 'Paid Grok plans use one weekly pool, not a short session window.' },
      { metric: 'xAI API figures as subscription usage', reason: 'Deliberately not used: API usage is billed separately from the plan pool.' }
    ]
  };
}

function buildSnapshot() {
  const providers = [buildChatGPT(), buildClaude(), buildGrok()];
  const snapshot = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    source: 'companion',
    companion: { version: VERSION, uptimeSec: Math.round((Date.now() - startedAt) / 1000), pollIntervalSec: config.codexPollSeconds },
    providers,
    routing: { recommendations: route(providers, Date.now(), 'normal') },
    history: { windowDays: config.historyDays, points: history.recent(config.historyDays) }
  };
  const errors = validateSnapshot(snapshot);
  if (errors.length) {
    // The contract is binding: never serve a payload that breaks it.
    const err = new Error('Snapshot failed contract validation');
    err.details = errors;
    throw err;
  }
  return snapshot;
}

// ---------- HTTP ----------
const allowedHosts = new Set([`127.0.0.1:${config.port}`, `localhost:${config.port}`]);
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self'; frame-ancestors 'none'; form-action 'none'"
};

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { ...SECURITY_HEADERS, 'Content-Type': `${type}; charset=utf-8` });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

function readBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > limit) { reject(new Error('Body too large')); req.destroy(); }
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('Invalid JSON')); }
    });
  });
}

const server = http.createServer(async (req, res) => {
  // DNS-rebinding guard: only answer requests addressed to this machine.
  if (!allowedHosts.has(req.headers.host)) return send(res, 421, { error: 'Unexpected Host header' });
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === 'POST') {
    // Only the dashboard served from this same origin may change anything.
    if (req.headers.origin !== `http://${req.headers.host}`) return send(res, 403, { error: 'Cross-origin request refused' });
    if (!String(req.headers['content-type'] || '').startsWith('application/json')) return send(res, 415, { error: 'JSON only' });
  }

  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return send(res, 200, fs.readFileSync(DASHBOARD, 'utf8'), 'text/html');
    }
    if (req.method === 'GET' && url.pathname === '/routing.js') {
      return send(res, 200, fs.readFileSync(ROUTING_JS, 'utf8'), 'text/javascript');
    }
    if (req.method === 'GET' && url.pathname === '/api/snapshot') return send(res, 200, buildSnapshot());
    if (req.method === 'GET' && url.pathname === '/api/routing-config') return send(res, 200, routing.getConfig());
    if (req.method === 'GET' && url.pathname === '/api/health') return send(res, 200, { ok: true, version: VERSION });
    if (req.method === 'POST' && url.pathname === '/api/refresh') {
      checkClaude();
      await Promise.all([pollCodex(), pollStatus()]);
      return send(res, 200, buildSnapshot());
    }
    if (req.method === 'POST' && url.pathname === '/api/grok') {
      const body = await readBody(req);
      const err = saveGrok(body);
      if (err) return send(res, 400, { error: err });
      history.record('grok', readGrok(config).windows, 'manual');
      return send(res, 200, buildSnapshot());
    }
    return send(res, 404, { error: 'Not found' });
  } catch (e) {
    log('Request error:', e.message, e.details ? e.details.slice(0, 5) : '');
    return send(res, 500, { error: e.message, details: e.details || undefined });
  }
});

function start() {
  ensureDataDir();
  history.prune(config.historyRetentionDays);
  // Always loopback, whatever config says: this service must never be reachable from the network.
  server.listen(config.port, '127.0.0.1', () => {
    log(`AI Command Center companion ${VERSION} running at http://127.0.0.1:${config.port}`);
    log('Press Ctrl+C to stop.');
  });
  checkClaude();
  pollCodex();
  pollStatus();
  setInterval(pollCodex, config.codexPollSeconds * 1000);
  setInterval(checkClaude, config.claudeCheckSeconds * 1000);
  setInterval(pollStatus, config.statusPollSeconds * 1000);
}

if (require.main === module) start();
module.exports = { buildSnapshot, server, start, state };
