'use strict';
// Model registry: the AI models the command center tracks.
// ChatGPT (Codex), Claude (Claude Code) and Grok are built in. You can edit their
// plan, price and alert thresholds, or turn them off, but not delete them. Models you
// add from the dashboard are read by manual entry, because there is no supported
// automatic interface for an arbitrary provider. Stored in data/providers.json.
const path = require('path');
const { DATA_DIR, readJson, writeJsonAtomic } = require('./util');

const FILE = () => path.join(process.env.ACC_DATA_DIR || DATA_DIR, 'providers.json');

const ID = /^[a-z0-9][a-z0-9-]{1,31}$/;
const HEX = /^#[0-9a-fA-F]{6}$/;
const WINDOW_IDS = ['session', 'weekly'];

// Categorical palette slots validated for colour-vision deficiency. Slots 1-3 belong
// to the built-ins; added models take violet, magenta, yellow, then neutral grey.
const BUILTIN_COLORS = {
  chatgpt: { dark: '#00a888', light: '#00a07f' },
  claude: { dark: '#e76624', light: '#e0601f' },
  grok: { dark: '#338ced', light: '#257de0' }
};
const EXTRA_COLORS = [
  { dark: '#9887ef', light: '#6a4ce2' },
  { dark: '#e24d8b', light: '#ee7fac' },
  { dark: '#d28e05', light: '#f2a600' }
];
const OVERFLOW_COLOR = { dark: '#9c9c9c', light: '#666666' };

const DEFAULT_ALERTS = {
  enabled: true,
  usage: true, warnAt: 80, critAt: 95,       // % used in any window
  resetSoon: true, resetLeadMin: 15,         // minutes before a window resets
  useIt: true, useItLeftPct: 40, useItHoursBefore: 12 // long windows only
};

function builtins(config) {
  const p = config.providers || {};
  return [
    {
      id: 'chatgpt', builtin: true, enabled: true, source: 'codex-app-server',
      name: (p.chatgpt && p.chatgpt.name) || 'ChatGPT', plan: (p.chatgpt && p.chatgpt.planFallback) || 'ChatGPT Plus',
      priceUsdMonthly: (p.chatgpt && p.chatgpt.priceUsdMonthly) ?? 20, windows: ['session', 'weekly'],
      statusPage: (config.statusPages || {}).chatgpt || '', color: BUILTIN_COLORS.chatgpt, alerts: { ...DEFAULT_ALERTS }
    },
    {
      id: 'claude', builtin: true, enabled: true, source: 'claude-code-statusline',
      name: (p.claude && p.claude.name) || 'Claude', plan: (p.claude && p.claude.plan) || 'Claude Max',
      priceUsdMonthly: (p.claude && p.claude.priceUsdMonthly) ?? 100, windows: ['session', 'weekly'],
      statusPage: (config.statusPages || {}).claude || '', color: BUILTIN_COLORS.claude, alerts: { ...DEFAULT_ALERTS }
    },
    {
      id: 'grok', builtin: true, enabled: true, source: 'manual',
      name: (p.grok && p.grok.name) || 'Grok', plan: (p.grok && p.grok.plan) || 'X Premium / Premium+',
      priceUsdMonthly: (p.grok && p.grok.priceUsdMonthly) ?? 20, windows: ['weekly'],
      statusPage: (config.statusPages || {}).grok || '', color: BUILTIN_COLORS.grok, alerts: { ...DEFAULT_ALERTS }
    }
  ];
}

function readStore() {
  const s = readJson(FILE(), null);
  return s && Array.isArray(s.models) ? s : { version: 1, models: [] };
}

// Effective list: built-ins (with your edits applied) followed by models you added.
function list(config) {
  const store = readStore();
  const byId = Object.fromEntries(store.models.map((m) => [m.id, m]));
  const out = builtins(config).map((b) => {
    const o = byId[b.id] || {};
    return {
      ...b,
      name: o.name ?? b.name, plan: o.plan ?? b.plan, priceUsdMonthly: o.priceUsdMonthly ?? b.priceUsdMonthly,
      enabled: o.enabled ?? b.enabled, alerts: { ...b.alerts, ...(o.alerts || {}) }
    };
  });
  let extra = 0;
  for (const m of store.models) {
    if (BUILTIN_COLORS[m.id]) continue;
    const color = m.color && HEX.test(m.color.dark || '') && HEX.test(m.color.light || '') ? m.color : (EXTRA_COLORS[extra] || OVERFLOW_COLOR);
    extra++;
    out.push({
      id: m.id, builtin: false, enabled: m.enabled !== false, source: 'manual',
      name: m.name, plan: m.plan || '', priceUsdMonthly: m.priceUsdMonthly ?? 0,
      windows: (m.windows || ['weekly']).filter((w) => WINDOW_IDS.includes(w)),
      statusPage: m.statusPage || '', color,
      quality: m.quality ?? 70,
      alerts: { ...DEFAULT_ALERTS, ...(m.alerts || {}) }
    });
  }
  return out;
}

function num(v, lo, hi, name, errors) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < lo || n > hi) { errors.push(`${name} must be between ${lo} and ${hi}`); return null; }
  return n;
}

function cleanAlerts(a, errors) {
  if (a == null) return undefined;
  if (typeof a !== 'object') { errors.push('alerts must be an object'); return undefined; }
  const out = {};
  for (const k of ['enabled', 'usage', 'resetSoon', 'useIt']) if (k in a) out[k] = !!a[k];
  if ('warnAt' in a) out.warnAt = num(a.warnAt, 1, 99, 'Warning level', errors);
  if ('critAt' in a) out.critAt = num(a.critAt, 2, 100, 'Critical level', errors);
  if ('resetLeadMin' in a) out.resetLeadMin = num(a.resetLeadMin, 1, 240, 'Minutes before reset', errors);
  if ('useItLeftPct' in a) out.useItLeftPct = num(a.useItLeftPct, 5, 95, 'Use-it % left', errors);
  if ('useItHoursBefore' in a) out.useItHoursBefore = num(a.useItHoursBefore, 1, 168, 'Use-it hours before reset', errors);
  return out;
}

// Adds or updates a model. Returns { errors } or { model }.
function save(config, body) {
  const errors = [];
  if (!body || typeof body !== 'object') return { errors: ['Body must be a JSON object'] };
  const id = String(body.id || '').trim().toLowerCase();
  if (!ID.test(id)) errors.push('Id must be 2-32 lowercase letters, digits or dashes');
  const current = list(config).find((m) => m.id === id);
  const isBuiltin = !!BUILTIN_COLORS[id];
  const entry = {};
  if ('name' in body || !current) {
    const name = String(body.name || '').trim();
    if (!name || name.length > 40) errors.push('Name is required (up to 40 characters)');
    entry.name = name;
  }
  if ('plan' in body) {
    const plan = String(body.plan || '').trim();
    if (plan.length > 60) errors.push('Plan name is too long (60 characters max)');
    entry.plan = plan;
  }
  if ('priceUsdMonthly' in body) entry.priceUsdMonthly = num(body.priceUsdMonthly, 0, 10000, 'Monthly price', errors);
  if ('enabled' in body) entry.enabled = !!body.enabled;
  const alerts = cleanAlerts(body.alerts, errors);
  if (alerts) {
    const merged = { ...((current && current.alerts) || DEFAULT_ALERTS), ...alerts };
    if (merged.warnAt >= merged.critAt) errors.push('Warning level must be below the critical level');
    entry.alerts = alerts;
  }
  if (!isBuiltin) {
    if ('windows' in body || !current) {
      const w = Array.isArray(body.windows) ? body.windows.filter((x) => WINDOW_IDS.includes(x)) : [];
      if (!w.length) errors.push('Pick at least one window: session and/or weekly');
      entry.windows = [...new Set(w)];
    }
    if ('statusPage' in body) {
      const u = String(body.statusPage || '').trim();
      if (u && !/^https:\/\/[^\s]+$/.test(u)) errors.push('Status page must be an https:// address');
      entry.statusPage = u;
    }
    if ('quality' in body || !current) entry.quality = num(body.quality ?? 70, 0, 100, 'Routing quality', errors);
  } else if (['windows', 'statusPage', 'quality', 'source'].some((k) => k in body)) {
    errors.push('Built-in models only allow name, plan, price, on/off and alert changes');
  }
  if (!isBuiltin && !current && list(config).length >= 12) errors.push('Up to 12 models are supported');
  if (errors.length) return { errors };

  const store = readStore();
  const i = store.models.findIndex((m) => m.id === id);
  const prev = i >= 0 ? store.models[i] : { id };
  const next = { ...prev, ...entry, alerts: { ...(prev.alerts || {}), ...(entry.alerts || {}) } };
  if (!Object.keys(next.alerts).length) delete next.alerts;
  if (i >= 0) store.models[i] = next; else store.models.push(next);
  writeJsonAtomic(FILE(), store);
  return { model: list(config).find((m) => m.id === id) };
}

function remove(config, id) {
  if (BUILTIN_COLORS[id]) return { errors: ['Built-in models can be turned off but not removed'] };
  const store = readStore();
  const before = store.models.length;
  store.models = store.models.filter((m) => m.id !== id);
  if (store.models.length === before) return { errors: ['No such model'] };
  writeJsonAtomic(FILE(), store);
  return { ok: true };
}

module.exports = { list, save, remove, DEFAULT_ALERTS, BUILTIN_COLORS, EXTRA_COLORS };
