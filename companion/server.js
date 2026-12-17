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
const { readManual, saveManual } = require('./adapters/manual');
const { fetchStatus } = require('./adapters/status');
const providers = require('./lib/providers');
const alerts = require('./lib/alerts');
const notifier = require('./lib/notifier');

const VERSION = '0.2.0';
const config = loadConfig();
// Routing thresholds are initial heuristics; config.json "routing" overrides them.
// Added models get a routing fit (their "quality") and default expected draws.
function applyRouting() {
  const custom = providers.list(config).filter((m) => !m.builtin);
  const fit = {}, draw = {};
  for (const m of custom) {
    fit[m.id] = m.quality;
    draw[m.id] = {};
    if (m.windows.includes('session')) draw[m.id].session = { quick: 3, normal: 12, big: 40 };
    if (m.windows.includes('weekly')) draw[m.id].weekly = { quick: 1, normal: 5, big: 15 };
  }
  const base = config.routing || {};
  routing.configure({ ...base, providerFit: { ...fit, ...(base.providerFit || {}) }, expectedDraw: { ...draw, ...(base.expectedDraw || {}) } });
}
applyRouting();
const startedAt = Date.now();
const DASHBOARD = path.join(ROOT, 'dashboard', 'index.html');
const ROUTING_JS = path.join(ROOT, 'shared', 'routing.js');

const state = {
  codex: { result: null, error: null, lastSuccessMs: null, lastAttemptMs: null, running: false },
  claudeLastCaptured: null,
  status: {}
};

// Logs to the console and to data/companion.log (rotated at 1 MB to companion.log.1),
// so the companion keeps a log even when it runs hidden at login.
const { DATA_DIR } = require('./lib/util');
const LOG_FILE = path.join(DATA_DIR, 'companion.log');
function log(...a) {
  const line = [new Date().toLocaleString(), ...a].join(' ');
  console.log(line);
  try {
    ensureDataDir();
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 1024 * 1024) fs.renameSync(LOG_FILE, LOG_FILE + '.1');
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch {}
}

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
    runAlerts();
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
    runAlerts();
  }
}

async function pollStatus() {
  await Promise.all(
    providers.list(config).filter((m) => m.enabled).map((m) => [m.id, m.statusPage]).map(async ([id, url]) => {
      state.status[id] = url
        ? await fetchStatus(url)
        : { indicator: 'unknown', description: 'No status page configured', provenance: 'unavailable', asOf: null };
    })
  );
}

const unknownStatus = { indicator: 'unknown', description: 'Not checked yet', provenance: 'unavailable', asOf: null };

function buildChatGPT(m) {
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
    id: m.id,
    name: m.name,
    color: m.color,
    plan: planLive
      ? { value: s.result.plan, provenance: stale ? 'stale' : 'live', asOf: iso(s.lastSuccessMs) }
      : { value: m.plan, provenance: 'manual', asOf: null, note: 'From settings until Codex reports the plan type.' },
    priceUsdMonthly: m.priceUsdMonthly,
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

function buildClaude(m) {
  const c = readClaude(config);
  return {
    id: m.id,
    name: m.name,
    color: m.color,
    plan: { value: m.plan, provenance: 'manual', asOf: null, note: 'Claude Code does not report the plan name; set in settings.' },
    priceUsdMonthly: m.priceUsdMonthly,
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

function buildManual(m) {
  const g = readManual(m);
  const grok = m.id === 'grok';
  return {
    id: m.id,
    name: m.name,
    color: m.color,
    plan: { value: m.plan || null, provenance: 'manual', asOf: null },
    priceUsdMonthly: m.priceUsdMonthly,
    interface: 'manual',
    connection: { ...g.connection, lastSuccessAt: iso(g.enteredMs), lastAttemptAt: iso(g.enteredMs) },
    windows: g.windows,
    credits: g.credits,
    availability: state.status[m.id] || (m.statusPage ? unknownStatus : { ...unknownStatus, description: 'No status page set' }),
    unavailableMetrics: grok
      ? [
          { metric: 'Automatic usage pool reading', reason: 'xAI offers no supported API or CLI output for the subscription pool. It is only shown at grok.com Settings > Usage.' },
          { metric: 'Session (short-window) limit', reason: 'Paid Grok plans use one weekly pool, not a short session window.' },
          { metric: 'xAI API figures as subscription usage', reason: 'Deliberately not used: API usage is billed separately from the plan pool.' }
        ]
      : [
          { metric: 'Automatic usage reading', reason: `No supported interface is built in for ${m.name}, so usage is entered by hand from its own usage page.` },
          { metric: 'API billing as subscription usage', reason: 'Deliberately not used: API usage is usually billed separately from a subscription.' }
        ]
  };
}

function buildProviders() {
  return providers.list(config).filter((m) => m.enabled).map((m) =>
    m.source === 'codex-app-server' ? buildChatGPT(m) : m.source === 'claude-code-statusline' ? buildClaude(m) : buildManual(m));
}

// Checks every model's windows against its alert thresholds and notifies once per cycle.
let alertsRunning = false;
async function runAlerts() {
  if (alertsRunning) return [];
  alertsRunning = true;
  try {
    const { fired, state: next } = alerts.evaluate(buildProviders(), providers.list(config), alerts.loadState());
    alerts.saveState(next);
    const out = [];
    for (const a of fired) {
      const delivery = await notifier.notify(config, a.title, a.body);
      out.push(alerts.record(a, delivery));
      log(`Alert: ${a.title}. ${a.body}${delivery.delivered ? '' : ` [${delivery.mode}${delivery.error ? ': ' + delivery.error : ''}]`}`);
    }
    return out;
  } catch (e) {
    log('Alert check failed:', e.message);
    return [];
  } finally {
    alertsRunning = false;
  }
}

function buildSnapshot() {
  const list = buildProviders();
  const snapshot = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    source: 'companion',
    companion: { version: VERSION, uptimeSec: Math.round((Date.now() - startedAt) / 1000), pollIntervalSec: config.codexPollSeconds },
    providers: list,
    routing: { recommendations: route(list, Date.now(), 'normal') },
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

function readBody(req, limit = 8192) {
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
    if (req.method === 'GET' && url.pathname === '/favicon.ico') { res.writeHead(204, SECURITY_HEADERS); return res.end(); }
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
    if (req.method === 'GET' && url.pathname === '/api/providers') {
      return send(res, 200, { models: providers.list(config), notify: notifier.mode(config) });
    }
    if (req.method === 'POST' && url.pathname === '/api/providers') {
      const result = providers.save(config, await readBody(req));
      if (result.errors) return send(res, 400, { error: result.errors.join('. ') });
      applyRouting();
      checkClaude();
      runAlerts();
      return send(res, 200, { model: result.model, snapshot: buildSnapshot() });
    }
    const del = url.pathname.match(/^\/api\/providers\/([a-z0-9-]+)\/delete$/);
    if (req.method === 'POST' && del) {
      const result = providers.remove(config, del[1]);
      if (result.errors) return send(res, 400, { error: result.errors.join('. ') });
      applyRouting();
      return send(res, 200, { snapshot: buildSnapshot() });
    }
    const manual = url.pathname.match(/^\/api\/manual\/([a-z0-9-]+)$/);
    if (req.method === 'POST' && (manual || url.pathname === '/api/grok')) {
      const id = manual ? manual[1] : 'grok';
      const m = providers.list(config).find((x) => x.id === id);
      if (!m || m.source !== 'manual') return send(res, 404, { error: 'No manually entered model with that id' });
      const err = saveManual(m, await readBody(req));
      if (err) return send(res, 400, { error: err });
      history.record(id, readManual(m).windows, 'manual');
      await runAlerts();
      return send(res, 200, buildSnapshot());
    }
    if (req.method === 'GET' && url.pathname === '/api/alerts') return send(res, 200, { notify: notifier.mode(config), alerts: alerts.recent(50) });
    if (req.method === 'POST' && url.pathname === '/api/alerts/test') {
      const delivery = await notifier.notify(config, 'AI Command Center test alert', 'Notifications are working. You will see alerts like this for usage, resets and unused allowance.');
      return send(res, 200, delivery);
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
  // Only one companion at a time: if the port is taken by a running companion, exit quietly.
  server.on('error', (e) => {
    if (e.code !== 'EADDRINUSE') { log('Server error:', e.message); process.exit(1); }
    http.get({ host: '127.0.0.1', port: config.port, path: '/api/health', headers: { host: `127.0.0.1:${config.port}` }, timeout: 3000 }, (res) => {
      log(res.statusCode === 200 ? `The companion is already running at http://127.0.0.1:${config.port}. Nothing to do.` : `Port ${config.port} is used by another program. Set "port" in config.json.`);
      process.exit(res.statusCode === 200 ? 0 : 1);
    }).on('error', () => { log(`Port ${config.port} is used by another program. Set "port" in config.json.`); process.exit(1); });
  });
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
  // Reset countdowns move without new readings, so check alerts every minute too.
  setTimeout(runAlerts, 5000);
  setInterval(runAlerts, 60000);
}

if (require.main === module) start();
module.exports = { buildSnapshot, buildProviders, runAlerts, server, start, state };
