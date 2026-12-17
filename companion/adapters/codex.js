'use strict';
// ChatGPT subscription limits via the local Codex app-server (JSON-RPC over stdio).
// Codex keeps its own sign-in; this adapter never reads ~/.codex/auth.json and
// never sees a token. It only receives plan type and rate-limit numbers.
const { spawn } = require('child_process');
const path = require('path');
const { iso, toEpochMs, sanitize, writeJsonAtomic, DATA_DIR } = require('../lib/util');

const PLAN_NAMES = {
  free: 'ChatGPT Free', go: 'ChatGPT Go', plus: 'ChatGPT Plus', pro: 'ChatGPT Pro',
  team: 'ChatGPT Team', business: 'ChatGPT Business', enterprise: 'ChatGPT Enterprise', edu: 'ChatGPT Edu'
};

// On Windows "codex" is a .cmd shim, which needs cmd.exe. Passing args with shell:true
// is deprecated (DEP0190) and breaks on paths with spaces such as C:\Program Files,
// so build one quoted command line instead. An .exe path runs directly, without a shell.
function buildSpawn(command, args, platform) {
  if (platform !== 'win32' || /\.exe$/i.test(command)) return { file: command, argv: args, shell: false };
  const q = (a) => (/[\s"&|<>^()]/.test(a) ? `"${String(a).replace(/"/g, '""')}"` : a);
  return { file: [q(command), ...args.map(q)].join(' '), argv: [], shell: true };
}

function rpcSession(config) {
  const { command, args, timeoutSeconds } = config.codex;
  return new Promise((resolve, reject) => {
    const { file, argv, shell } = buildSpawn(command, args, process.platform);
    const child = spawn(file, argv, { stdio: ['pipe', 'pipe', 'pipe'], shell, windowsHide: true });
    const pending = new Map();
    const notifications = [];
    let buffer = '';
    let stderr = '';
    let nextId = 0;
    let settled = false;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.stdin.end(); } catch {}
      try { child.kill(); } catch {}
      err ? reject(err) : resolve(value);
    };
    const timer = setTimeout(
      () => finish(new Error(`codex app-server did not answer within ${timeoutSeconds}s`)),
      timeoutSeconds * 1000
    );

    child.on('error', (e) =>
      finish(new Error(e.code === 'ENOENT' ? 'Codex CLI not found on PATH (install it or set codex.command in config.json)' : e.message))
    );
    child.on('exit', (code) => {
      if (!settled) finish(new Error(`codex app-server exited (code ${code}). ${stderr.trim().slice(0, 200)}`));
    });
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id != null && pending.has(msg.id)) {
          const { res, rej } = pending.get(msg.id);
          pending.delete(msg.id);
          msg.error ? rej(new Error(msg.error.message || 'RPC error')) : res(msg.result);
        } else if (msg.method) {
          notifications.push(msg);
        }
      }
    });

    const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
    const request = (method, params = {}) =>
      new Promise((res, rej) => {
        const id = nextId++;
        pending.set(id, { res, rej });
        send({ method, id, params });
      });

    (async () => {
      await request('initialize', {
        clientInfo: { name: 'ai_command_center', title: 'AI Command Center', version: '0.1.0' }
      });
      send({ method: 'initialized', params: {} });
      const account = await request('account/read', { refreshToken: false }).catch((e) => ({ __error: e.message }));
      const limits = await request('account/rateLimits/read', {});
      finish(null, { account, limits, notifications });
    })().catch((e) => finish(e));
  });
}

function pick(obj, ...keys) {
  for (const k of keys) if (obj && obj[k] !== undefined) return obj[k];
  return undefined;
}

function parseWindow(raw, id, fallbackLabel, nowIso) {
  if (!raw) return null;
  const used = pick(raw, 'usedPercent', 'used_percent');
  const mins = pick(raw, 'windowDurationMins', 'window_duration_mins', 'windowMinutes', 'window_minutes');
  const resetsMs = toEpochMs(pick(raw, 'resetsAt', 'resets_at'));
  let label = fallbackLabel;
  if (mins === 300) label = '5-hour session';
  else if (mins === 10080) label = 'Weekly';
  else if (typeof mins === 'number') label = mins % 1440 === 0 ? `${mins / 1440}-day` : `${Math.round(mins / 60)}-hour`;
  return {
    id,
    label,
    usedPercent: typeof used === 'number' ? used : null,
    resetsAt: iso(resetsMs),
    windowMinutes: typeof mins === 'number' ? mins : null,
    provenance: 'live',
    asOf: nowIso
  };
}

// Turns raw app-server results into contract fields. Tolerates camelCase,
// snake_case and the per-limit-id layout newer Codex versions use.
function parse(raw, nowIso) {
  let rl = pick(raw.limits || {}, 'rateLimits', 'rate_limits') || raw.limits || {};
  if (!rl.primary && !rl.secondary) {
    const byId = pick(raw.limits || {}, 'rateLimitsByLimitId', 'rate_limits_by_limit_id');
    if (byId) rl = byId.codex || Object.values(byId)[0] || rl;
  }
  // Assign session/weekly by window length when known (the docs show windows of
  // other lengths), falling back to position: primary = session, secondary = weekly.
  const dur = (w) => (w ? pick(w, 'windowDurationMins', 'window_duration_mins', 'windowMinutes', 'window_minutes') : undefined);
  let first = rl.primary, second = rl.secondary;
  if (typeof dur(first) === 'number' && typeof dur(second) === 'number' && dur(first) > dur(second)) [first, second] = [second, first];
  if (!second && typeof dur(first) === 'number' && dur(first) >= 1440) [first, second] = [null, first];
  const windows = [
    parseWindow(first, 'session', '5-hour session', nowIso),
    parseWindow(second, 'weekly', 'Weekly', nowIso)
  ].filter(Boolean);
  const reached = pick(rl, 'rateLimitReachedType', 'rate_limit_reached_type');

  const acct = (raw.account && (raw.account.account || raw.account)) || {};
  const planType = pick(rl, 'planType', 'plan_type') || pick(acct, 'planType', 'plan_type');
  const plan = planType ? PLAN_NAMES[String(planType).toLowerCase()] || `ChatGPT ${planType}` : null;

  const parts = [];
  let extraUsageAvailable = false;
  const c = rl.credits;
  if (c) {
    if (pick(c, 'unlimited')) { parts.push('Unlimited credits'); extraUsageAvailable = true; }
    else if (pick(c, 'hasCredits', 'has_credits') === false) parts.push('No credits');
    else if (pick(c, 'balance') != null) {
      parts.push(`${pick(c, 'balance')} credits`);
      extraUsageAvailable = Number(pick(c, 'balance')) > 0;
    }
  }
  // Banked limit resets (documented as rateLimitResetCredits.availableCount).
  const resets = pick(raw.limits || {}, 'rateLimitResetCredits', 'rate_limit_reset_credits');
  const resetCount = resets ? pick(resets, 'availableCount', 'available_count') : null;
  if (typeof resetCount === 'number') parts.push(`${resetCount} banked limit reset${resetCount === 1 ? '' : 's'}`);
  return { windows, plan, credits: parts.length ? parts.join(' · ') : null, extraUsageAvailable, limitReached: reached || null };
}

async function fetchCodex(config) {
  const raw = await rpcSession(config);
  if (config.debugRawResponses) {
    writeJsonAtomic(path.join(DATA_DIR, 'debug-codex.json'), sanitize(raw));
  }
  return parse(raw, new Date().toISOString());
}

module.exports = { fetchCodex, parse, buildSpawn };
