#!/usr/bin/env node
'use strict';
// End-to-end checks with a mock Codex and a sample Claude Code payload.
// Uses a temporary data folder so your real data/ is never touched.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-test-'));
const PORT = 4799;
process.env.ACC_DATA_DIR = TMP;
process.env.ACC_NOTIFY = 'log'; // never show real toasts during tests
process.env.ACC_CONFIG_FILE = path.join(TMP, 'config.json');
fs.writeFileSync(process.env.ACC_CONFIG_FILE, JSON.stringify({
  port: PORT,
  debugRawResponses: true,
  codex: { command: process.execPath, args: [path.join(__dirname, 'mock-codex.js')], timeoutSeconds: 10 },
  statusPages: { chatgpt: '', claude: '', grok: '' }
}));

const results = [];
async function test(name, fn) {
  try { await fn(); results.push(['PASS', name]); }
  catch (e) { results.push(['FAIL', name, e.message]); }
}

function request(method, p, { host = `127.0.0.1:${PORT}`, origin, body } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { host };
    if (origin) headers.origin = origin;
    if (body) headers['content-type'] = 'application/json';
    const req = http.request({ host: '127.0.0.1', port: PORT, path: p, method, headers }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

(async () => {
  const { loadConfig } = require('../companion/lib/util');
  const { fetchCodex } = require('../companion/adapters/codex');
  const { validateSnapshot } = require('../companion/lib/contract');
  const config = loadConfig();

  for (const style of ['camel', 'snake', 'byid']) {
    await test(`Codex app-server parsing (${style} layout)`, async () => {
      process.env.MOCK_CODEX_STYLE = style;
      const r = await fetchCodex(config);
      assert.strictEqual(r.windows.length, 2);
      assert.strictEqual(r.windows[0].id, 'session');
      assert.strictEqual(r.windows[0].usedPercent, 37);
      assert.strictEqual(r.windows[0].label, '5-hour session');
      assert.strictEqual(r.windows[1].label, 'Weekly');
      assert.ok(Date.parse(r.windows[0].resetsAt) > Date.now());
      assert.strictEqual(r.plan, 'ChatGPT Plus');
    });
  }
  process.env.MOCK_CODEX_STYLE = 'camel';

  await test('Debug dump of Codex response has no email', () => {
    const dump = fs.readFileSync(path.join(TMP, 'debug-codex.json'), 'utf8');
    assert.ok(!dump.includes('someone@example.com'), 'email leaked into debug file');
  });

  await test('Claude status line hook saves only limits and prints a line', () => {
    const now = Math.floor(Date.now() / 1000);
    const payload = {
      cwd: '/secret/project', transcript_path: '/secret/t.jsonl', session_id: 'abc',
      version: '2.1.300', model: { display_name: 'Opus' },
      rate_limits: { five_hour: { used_percentage: 64.2, resets_at: now + 5400 }, seven_day: { used_percentage: 33, resets_at: now + 4 * 86400 } }
    };
    const out = execFileSync(process.execPath, [path.join(ROOT, 'hooks', 'claude-statusline.js')], { input: JSON.stringify(payload), env: process.env, encoding: 'utf8' });
    assert.match(out, /5h 64%/);
    assert.match(out, /7d 33%/);
    const saved = fs.readFileSync(path.join(TMP, 'claude-statusline.json'), 'utf8');
    assert.ok(!saved.includes('/secret'), 'paths leaked into snapshot');
    assert.ok(!saved.includes('abc'), 'session id leaked into snapshot');
  });

  await test('Hook keeps the last good reading when a payload has no limits', () => {
    execFileSync(process.execPath, [path.join(ROOT, 'hooks', 'claude-statusline.js')], { input: '{"model":{"display_name":"Opus"}}', env: process.env });
    const saved = JSON.parse(fs.readFileSync(path.join(TMP, 'claude-statusline.json'), 'utf8'));
    assert.strictEqual(saved.rateLimits.five_hour.used_percentage, 64.2);
  });

  const companion = require('../companion/server');
  await new Promise((r) => companion.server.listen(PORT, '127.0.0.1', r));

  await test('POST /api/refresh polls Codex and returns a contract-valid snapshot', async () => {
    const r = await request('POST', '/api/refresh', { origin: `http://127.0.0.1:${PORT}`, body: {} });
    assert.strictEqual(r.status, 200, r.body);
    const snap = JSON.parse(r.body);
    assert.deepStrictEqual(validateSnapshot(snap), []);
    const chat = snap.providers.find((p) => p.id === 'chatgpt');
    assert.strictEqual(chat.connection.state, 'live');
    assert.strictEqual(chat.plan.provenance, 'live');
    const claude = snap.providers.find((p) => p.id === 'claude');
    assert.strictEqual(claude.connection.state, 'live');
    assert.strictEqual(claude.windows[0].usedPercent, 64.2);
    assert.ok(!r.body.includes('example.com'), 'email leaked into snapshot');
    assert.strictEqual(snap.routing.recommendations.length, 8);
    assert.ok(snap.routing.recommendations.every((r) => r.size === 'normal'));
  });

  await test('Grok manual entry is stored and labelled manual', async () => {
    const resetsAt = new Date(Date.now() + 2 * 86400000).toISOString();
    const r = await request('POST', '/api/grok', { origin: `http://127.0.0.1:${PORT}`, body: { usedPercent: 45, resetsAt, creditUsd: 10 } });
    assert.strictEqual(r.status, 200, r.body);
    const grok = JSON.parse(r.body).providers.find((p) => p.id === 'grok');
    assert.strictEqual(grok.windows[0].usedPercent, 45);
    assert.strictEqual(grok.windows[0].provenance, 'manual');
    assert.strictEqual(grok.credits.value, '$10.00 prepaid');
  });

  await test('Bad Grok entry is rejected', async () => {
    const r = await request('POST', '/api/grok', { origin: `http://127.0.0.1:${PORT}`, body: { usedPercent: 140 } });
    assert.strictEqual(r.status, 400);
  });

  await test('History records each source', async () => {
    const snap = JSON.parse((await request('GET', '/api/snapshot')).body);
    const ids = new Set(snap.history.points.map((p) => p.providerId));
    assert.ok(ids.has('chatgpt') && ids.has('claude') && ids.has('grok'), [...ids].join(','));
  });

  await test('Foreign Host header is refused (DNS rebinding guard)', async () => {
    const r = await request('GET', '/api/snapshot', { host: 'evil.example:4799' });
    assert.strictEqual(r.status, 421);
  });

  await test('Cross-origin POST is refused', async () => {
    const r = await request('POST', '/api/grok', { origin: 'https://evil.example', body: { usedPercent: 1 } });
    assert.strictEqual(r.status, 403);
  });

  await test('Dashboard is served at /', async () => {
    const r = await request('GET', '/');
    assert.strictEqual(r.status, 200);
    assert.match(r.body, /AI Command Center/);
  });

  await test('Contract rejects a credential field', () => {
    const snap = companion.buildSnapshot();
    snap.providers[0].connection.accessToken = 'x';
    assert.ok(validateSnapshot(snap).some((e) => e.includes('forbidden key')));
  });

  const routing = require('../shared/routing');
  const { route } = routing;
  const mk = (id, session, weekly, prov = 'live', state = 'live', asOf = new Date().toISOString()) => ({
    id, name: id, availability: { indicator: 'operational' }, connection: { state },
    windows: [
      ...(session == null ? [] : [{ id: 'session', label: '5-hour session', usedPercent: session, resetsAt: new Date(Date.now() + 3600000).toISOString(), provenance: prov, asOf }]),
      { id: 'weekly', label: 'Weekly', usedPercent: weekly, resetsAt: new Date(Date.now() + 86400000 * 3).toISOString(), provenance: prov, asOf }
    ]
  });
  const pick = (recs, w) => recs.find((r) => r.workload === w);

  await test('Routing covers all eight tasks with alternatives and factors', () => {
    const recs = route([mk('chatgpt', 30, 40), mk('claude', 30, 40), mk('grok', null, 30, 'manual', 'manual')]);
    assert.deepStrictEqual(recs.map((r) => r.workload), ['agentic-coding', 'deep-reasoning', 'code-review', 'research', 'rapid-prototyping', 'personal-automation', 'daily-updates', 'routine-tasks']);
    for (const r of recs) { assert.ok('alternativeProviderId' in r && r.alternativeReason && r.factors.length === 3); }
  });

  await test('Suitability beats spare allowance (no pick on usage alone)', () => {
    const recs = route([mk('chatgpt', 60, 60), mk('claude', 50, 45), mk('grok', null, 0, 'manual', 'manual')]);
    assert.strictEqual(pick(recs, 'agentic-coding').providerId, 'claude', 'Grok has 100% left but a weak coding fit');
  });

  await test('A window at 90% rules a provider out and names the alternative', () => {
    const recs = route([mk('chatgpt', 20, 30), mk('claude', 99, 40), mk('grok', null, 10, 'manual', 'manual')]);
    const r = pick(recs, 'deep-reasoning');
    assert.strictEqual(r.providerId, 'chatgpt');
    assert.strictEqual(r.alternativeProviderId, 'grok');
    assert.match(r.reason, /claude fits better but is skipped/);
  });

  await test('Independent review avoids the provider that wrote the code', () => {
    const recs = route([mk('chatgpt', 20, 30), mk('claude', 20, 30), mk('grok', null, 10, 'manual', 'manual')]);
    assert.notStrictEqual(pick(recs, 'code-review').providerId, pick(recs, 'agentic-coding').providerId);
  });

  await test('A blocked best fit is offered as the after-reset alternative', () => {
    const recs = route([mk('chatgpt', 20, 30), mk('claude', 99, 40), mk('grok', null, 10, 'manual', 'manual')]);
    const r = pick(recs, 'agentic-coding');
    assert.strictEqual(r.providerId, 'chatgpt');
    assert.strictEqual(r.alternativeProviderId, 'claude');
    assert.match(r.alternativeReason, /once its 5-hour session resets/);
  });

  await test('Missing coding tool lowers a provider for agentic work', () => {
    const recs = route([mk('chatgpt', 20, 20), mk('claude', null, 0, 'unavailable', 'unavailable'), mk('grok', null, 10, 'manual', 'manual')]);
    assert.strictEqual(pick(recs, 'agentic-coding').providerId, 'chatgpt');
  });

  await test('Stale data lowers confidence', () => {
    const old = new Date(Date.now() - 3 * 3600000).toISOString();
    const recs = route([mk('chatgpt', 99.9, 99.9), mk('claude', 10, 10, 'stale', 'stale', old), mk('grok', null, 99.9, 'manual', 'manual')]);
    const r = pick(recs, 'deep-reasoning');
    assert.strictEqual(r.providerId, 'claude');
    assert.strictEqual(r.confidence, 'low');
    assert.match(r.reason, /stale/);
  });

  const priced = (p, price) => ({ ...p, priceUsdMonthly: price });
  const plans = (c, cl, g) => [priced(c, 20), priced(cl, 100), priced(g, 20)];
  const H = 3600000;
  const win = (id, used, resetMs, prov = 'live') => ({ id, label: id === 'session' ? '5-hour session' : 'Weekly', usedPercent: used, resetsAt: new Date(Date.now() + resetMs).toISOString(), windowMinutes: id === 'session' ? 300 : 10080, provenance: prov, asOf: new Date().toISOString() });
  const prov = (id, windows, extra = {}) => ({ id, name: id, availability: { indicator: 'operational' }, connection: { state: 'live' }, credits: { value: null }, priceUsdMonthly: 20, windows, ...extra });

  await test('Tier-aware capacity: the same % left fits a big job on Max but not on Plus', () => {
    const provs = plans(mk('chatgpt', 75, 30), mk('claude', 75, 30), mk('grok', null, 30, 'manual', 'manual'));
    const big = pick(route(provs, Date.now(), 'big'), 'agentic-coding');
    assert.strictEqual(big.providerId, 'claude', '25% of a Max session covers a big job (~20%); 25% of Plus does not (~40%)');
    assert.ok(big.factors.find((f) => f.providerId === 'chatgpt').note.includes('needs ~40%'));
  });

  await test('Fixed monthly fees do not change any score', () => {
    const a = route(plans(mk('chatgpt', 20, 30), mk('claude', 20, 30), mk('grok', null, 30, 'manual', 'manual')), Date.now(), 'quick');
    const b = route([priced(mk('chatgpt', 20, 30), 500), priced(mk('claude', 20, 30), 1), priced(mk('grok', null, 30, 'manual', 'manual'), 999)], Date.now(), 'quick');
    assert.deepStrictEqual(a.map((r) => r.factors.map((f) => f.score)), b.map((r) => r.factors.map((f) => f.score)));
  });

  await test('Opportunity cost: allowance that refills soon is cheaper to use', () => {
    const soon = prov('chatgpt', [win('session', 50, 0.3 * H), win('weekly', 85, 3 * H)]);
    const later = prov('grok', [win('weekly', 85, 6 * 24 * H)]);
    const claude = prov('claude', [win('session', 99.5, 4 * H), win('weekly', 99.5, 5 * 24 * H)]);
    const r = pick(route([soon, claude, later], Date.now(), 'normal'), 'routine-tasks');
    const f = (id) => r.factors.find((x) => x.providerId === id);
    assert.ok(f('chatgpt').opportunityScore > f('grok').opportunityScore, JSON.stringify(r.factors));
    assert.strictEqual(r.providerId, 'chatgpt');
  });

  await test('Extra usage: ruled out by default, allowed only when configured', () => {
    const chat = prov('chatgpt', [win('session', 95, 2 * H), win('weekly', 20, 3 * 24 * H)], { credits: { value: '125 credits' } });
    const claude = prov('claude', [win('session', 99.9, 4 * H), win('weekly', 99.9, 5 * 24 * H)]);
    const grok = prov('grok', [win('weekly', 10, 3 * 24 * H)]);
    let r = pick(route([chat, claude, grok], Date.now(), 'normal'), 'agentic-coding');
    assert.notStrictEqual(r.providerId, 'chatgpt');
    assert.match(r.factors[0].note, /paid extra usage is available but not allowed/);
    routing.configure({ allowExtraUsage: true });
    r = pick(route([chat, claude, grok], Date.now(), 'normal'), 'agentic-coding');
    routing.configure({});
    assert.strictEqual(r.providerId, 'chatgpt');
    assert.strictEqual(r.factors[0].extraCharges, 'likely');
  });

  await test('Spare allowance never rescues a poorly suited provider', () => {
    const provs = plans(mk('chatgpt', 99, 99), mk('claude', 20, 30), mk('grok', null, 0, 'manual', 'manual'));
    assert.strictEqual(pick(route(provs, Date.now(), 'quick'), 'agentic-coding').providerId, 'claude');
  });

  await test('Daily news goes to Grok when it has allowance', () => {
    const provs = plans(mk('chatgpt', 20, 30), mk('claude', 20, 30), mk('grok', null, 30, 'live', 'manual'));
    assert.strictEqual(pick(route(provs, Date.now(), 'quick'), 'daily-updates').providerId, 'grok');
  });

  await test('Heuristics are configurable and labelled as initial', async () => {
    routing.configure({ fitFloor: 99 });
    const none = pick(route(plans(mk('chatgpt', 10, 10), mk('claude', 10, 10), mk('grok', null, 10, 'manual', 'manual')), Date.now(), 'normal'), 'agentic-coding');
    routing.configure({});
    assert.strictEqual(none.providerId, null);
    const r = await request('GET', '/api/routing-config');
    assert.strictEqual(r.status, 200);
    assert.match(JSON.parse(r.body).label, /Initial heuristics/);
  });

  await test('Codex banked resets are reported as extra credits', async () => {
    const snap = JSON.parse((await request('GET', '/api/snapshot')).body);
    assert.match(snap.providers.find((p) => p.id === 'chatgpt').credits.value, /1 banked limit reset/);
  });


  await test('Windows launch quotes paths with spaces (no DEP0190)', () => {
    const { buildSpawn } = require('../companion/adapters/codex');
    const exe = buildSpawn('C:\\Program Files\\nodejs\\node.exe', ['C:\\x y\\m.js'], 'win32');
    assert.deepStrictEqual(exe, { file: 'C:\\Program Files\\nodejs\\node.exe', argv: ['C:\\x y\\m.js'], shell: false });
    const shim = buildSpawn('C:\\Program Files\\t\\codex.cmd', ['app-server'], 'win32');
    assert.strictEqual(shim.file, '"C:\\Program Files\\t\\codex.cmd" app-server');
    assert.deepStrictEqual(shim.argv, []);
  });

  const origin = { origin: `http://127.0.0.1:${PORT}` };
  await test('Add a model from settings: appears with its own colour and passes the contract', async () => {
    const r = await request('POST', '/api/providers', { ...origin, body: { id: 'gemini', name: 'Gemini', plan: 'Google AI Pro', priceUsdMonthly: 20, windows: ['session', 'weekly'], quality: 85, statusPage: '' } });
    assert.strictEqual(r.status, 200, r.body);
    const snap = JSON.parse(r.body).snapshot;
    assert.deepStrictEqual(validateSnapshot(snap), []);
    const g = snap.providers.find((p) => p.id === 'gemini');
    assert.strictEqual(g.interface, 'manual');
    assert.strictEqual(g.color.dark, '#9887ef');
    assert.strictEqual(g.windows.length, 2);
  });

  await test('Model settings are validated', async () => {
    let r = await request('POST', '/api/providers', { ...origin, body: { id: 'Bad Id', name: 'X', windows: ['weekly'] } });
    assert.strictEqual(r.status, 400);
    r = await request('POST', '/api/providers', { ...origin, body: { id: 'gemini', alerts: { warnAt: 96, critAt: 95 } } });
    assert.strictEqual(r.status, 400);
    assert.match(JSON.parse(r.body).error, /below the critical/);
    r = await request('POST', '/api/providers', { ...origin, body: { id: 'claude', windows: ['weekly'] } });
    assert.strictEqual(r.status, 400, 'built-in windows are fixed');
    r = await request('POST', '/api/providers/claude/delete', { ...origin, body: {} });
    assert.strictEqual(r.status, 400, 'built-ins cannot be removed');
  });

  await test('Per-model alert thresholds are saved', async () => {
    const r = await request('POST', '/api/providers', { ...origin, body: { id: 'claude', alerts: { warnAt: 70, critAt: 90, resetLeadMin: 20 } } });
    assert.strictEqual(r.status, 200, r.body);
    const list = JSON.parse((await request('GET', '/api/providers')).body).models;
    const c = list.find((m) => m.id === 'claude');
    assert.strictEqual(c.alerts.warnAt, 70);
    assert.strictEqual(c.alerts.resetLeadMin, 20);
    assert.strictEqual(list.find((m) => m.id === 'chatgpt').alerts.warnAt, 80, 'other models keep defaults');
  });

  await test('Manual entry works for an added model', async () => {
    const reset = new Date(Date.now() + 3 * 3600000).toISOString();
    const r = await request('POST', '/api/manual/gemini', { ...origin, body: { windows: { session: { usedPercent: 30, resetsAt: reset }, weekly: { usedPercent: 10, resetsAt: new Date(Date.now() + 4 * 86400000).toISOString() } } } });
    assert.strictEqual(r.status, 200, r.body);
    const g = JSON.parse(r.body).providers.find((p) => p.id === 'gemini');
    assert.strictEqual(g.windows.find((w) => w.id === 'session').usedPercent, 30);
    assert.strictEqual(g.windows[0].provenance, 'manual');
  });

  await test('Usage alert fires through the API and is logged (Grok at 85%)', async () => {
    await request('POST', '/api/manual/grok', { ...origin, body: { usedPercent: 85, resetsAt: new Date(Date.now() + 2 * 86400000).toISOString() } });
    const list = JSON.parse((await request('GET', '/api/alerts')).body);
    const a = list.alerts.find((x) => x.providerId === 'grok' && x.type === 'usage-warning');
    assert.ok(a, JSON.stringify(list.alerts.map((x) => x.title)));
    assert.match(a.title, /Grok: weekly pool at 85%/);
    assert.strictEqual(a.deliveryMode, 'log');
  });

  await test('A model you remove disappears', async () => {
    const r = await request('POST', '/api/providers/gemini/delete', { ...origin, body: {} });
    assert.strictEqual(r.status, 200, r.body);
    assert.ok(!JSON.parse(r.body).snapshot.providers.some((p) => p.id === 'gemini'));
  });

  // ---- alert engine rules ----
  const alertsLib = require('../companion/lib/alerts');
  const { DEFAULT_ALERTS } = require('../companion/lib/providers');
  const model = (id, alerts = {}) => ({ id, enabled: true, alerts: { ...DEFAULT_ALERTS, ...alerts } });
  const aw = (id, used, resetMs, minutes, prov = 'live', label) => ({ id, label: label || (id === 'session' ? '5-hour session' : 'Weekly'), usedPercent: used, resetsAt: new Date(Date.now() + resetMs).toISOString(), windowMinutes: minutes, provenance: prov });
  const ap = (id, name, windows) => ({ id, name, windows });

  await test('Alerts: 80% warns once, 95% escalates, and it re-arms after a reset', () => {
    const reset = 3 * H;
    let st = {};
    let r = alertsLib.evaluate([ap('claude', 'Claude', [aw('session', 82, reset, 300)])], [model('claude')], st);
    assert.deepStrictEqual(r.fired.map((a) => a.type), ['usage-warning']);
    assert.match(r.fired[0].title, /Claude: 5-hour session at 82%/);
    st = r.state;
    r = alertsLib.evaluate([ap('claude', 'Claude', [aw('session', 88, reset, 300)])], [model('claude')], st);
    assert.strictEqual(r.fired.length, 0, 'no repeat within the same cycle');
    // same window cycle: reuse the exact resetsAt
    const fixed = r.state; const key = Object.keys(fixed.usage)[0]; const resetsAt = key.split('|')[2];
    const same = (used) => ap('claude', 'Claude', [{ id: 'session', label: '5-hour session', usedPercent: used, resetsAt, windowMinutes: 300, provenance: 'live' }]);
    r = alertsLib.evaluate([same(96)], [model('claude')], fixed);
    assert.deepStrictEqual(r.fired.map((a) => a.type), ['usage-critical']);
    r = alertsLib.evaluate([ap('claude', 'Claude', [aw('session', 85, 5 * H, 300)])], [model('claude')], r.state);
    assert.deepStrictEqual(r.fired.map((a) => a.type), ['usage-warning'], 'new window cycle re-arms');
  });

  await test('Alerts: per-model thresholds apply', () => {
    const r = alertsLib.evaluate([ap('chatgpt', 'ChatGPT', [aw('weekly', 55, 3 * 86400000, 10080)]), ap('claude', 'Claude', [aw('weekly', 55, 3 * 86400000, 10080)])],
      [model('chatgpt', { warnAt: 50, critAt: 90 }), model('claude')], {});
    assert.deepStrictEqual(r.fired.map((a) => a.providerId), ['chatgpt']);
  });

  await test('Alerts: reset in 15 min names session vs weekly', () => {
    const r = alertsLib.evaluate([
      ap('chatgpt', 'ChatGPT', [aw('session', 40, 14 * 60000, 300), aw('weekly', 30, 12 * 60000, 10080)]),
      ap('claude', 'Claude', [aw('session', 40, 25 * 60000, 300)])
    ], [model('chatgpt'), model('claude')], {});
    const titles = r.fired.filter((a) => a.type === 'reset-soon').map((a) => a.title);
    assert.strictEqual(titles.length, 2, JSON.stringify(titles));
    assert.ok(titles.some((t) => /ChatGPT 5-hour session resets in 1[34] min/.test(t)), titles.join(' | '));
    assert.ok(titles.some((t) => /ChatGPT weekly limit resets in 1[12] min/.test(t)), titles.join(' | '));
  });

  await test('Alerts: use-it nudge for weekly windows only, when enough is left', () => {
    const r = alertsLib.evaluate([
      ap('grok', 'Grok', [aw('weekly', 45, 10 * H, 10080, 'manual', 'Weekly pool')]),
      ap('chatgpt', 'ChatGPT', [aw('session', 10, 2 * H, 300), aw('weekly', 80, 6 * H, 10080)])
    ], [model('grok'), model('chatgpt')], {});
    const useIt = r.fired.filter((a) => a.type === 'use-it');
    assert.deepStrictEqual(useIt.map((a) => a.providerId), ['grok']);
    assert.match(useIt[0].title, /Grok weekly pool: 55% unused/);
  });

  await test('Alerts: off for disabled models and never from simulated data', () => {
    const r = alertsLib.evaluate([
      ap('claude', 'Claude', [aw('session', 99, H, 300)]),
      ap('chatgpt', 'ChatGPT', [aw('session', 99, H, 300, 'simulated')])
    ], [model('claude', { enabled: false }), model('chatgpt')], {});
    assert.strictEqual(r.fired.length, 0);
  });

  await test('Routing scores an added model by its quality setting', () => {
    routing.configure({ providerFit: { gemini: 90, weak: 40 } });
    const extra = (id) => ({ id, name: id, availability: { indicator: 'operational' }, connection: { state: 'manual' }, credits: { value: null }, windows: [win('weekly', 5, 3 * 24 * H, 'manual')] });
    const recs = route([mk('chatgpt', 99.9, 99.9), mk('claude', 99.9, 99.9), mk('grok', null, 99.9, 'manual', 'manual'), extra('gemini'), extra('weak')], Date.now(), 'normal');
    routing.configure({});
    assert.strictEqual(pick(recs, 'research').providerId, 'gemini');
    assert.ok(recs.every((r) => r.providerId !== 'weak'), 'quality 40 is below the fit floor');
  });

  await test('Companion writes its own log file (for hidden autostart)', () => {
    const logText = fs.readFileSync(path.join(TMP, 'companion.log'), 'utf8');
    assert.match(logText, /Codex limits updated/);
  });

  await test('Claude card explains it is waiting for Claude Code before any data', () => {
    const { readClaude } = require('../companion/adapters/claude');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-claude-'));
    const out = execFileSync(process.execPath, ['-e', `process.env.ACC_DATA_DIR=${JSON.stringify(dir)};const {readClaude}=require(${JSON.stringify(path.join(ROOT, 'companion/adapters/claude'))});console.log(JSON.stringify(readClaude({providers:{claude:{plan:'Max'}},claudeStaleMinutes:15})))`], { encoding: 'utf8', env: { ...process.env, ACC_DATA_DIR: dir } });
    const r = JSON.parse(out);
    assert.match(r.windows[0].note, /Waiting for Claude Code/);
    assert.match(r.connection.message, /install-claude-hook/);
    fs.rmSync(dir, { recursive: true, force: true });
    void readClaude;
  });

  await test('Shared routing.js is served to the dashboard', async () => {
    const r = await request('GET', '/routing.js');
    assert.strictEqual(r.status, 200);
    assert.match(r.body, /ACCRouting/);
  });

  companion.server.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  for (const [s, n, e] of results) console.log(`${s}  ${n}${e ? `\n      ${e}` : ''}`);
  const failed = results.filter((r) => r[0] === 'FAIL').length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
