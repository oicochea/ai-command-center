'use strict';
// Alert engine. Three kinds, each naming the model and whether it is the 5-hour
// session or the weekly limit:
//   usage      warning at warnAt% used, critical at critAt% used (per model)
//   reset-soon resetLeadMin minutes before a window resets
//   use-it     a long (weekly) window still has useItLeftPct% left within
//              useItHoursBefore hours of its reset
// Each alert fires once per window cycle (identified by its reset time) and re-arms
// after the window resets. State survives restarts in data/alert-state.json; every
// alert is appended to data/alerts.jsonl.
const fs = require('fs');
const path = require('path');
const { DATA_DIR, readJson, writeJsonAtomic, ensureDataDir } = require('./util');

const STATE_FILE = () => path.join(DATA_DIR, 'alert-state.json');
const LOG_FILE = () => path.join(DATA_DIR, 'alerts.jsonl');
const TRUSTED = new Set(['live', 'stale', 'manual']);
const LEVEL = { none: 0, warning: 1, critical: 2 };

function windowName(w) {
  if (w.id === 'session') return '5-hour session';
  return /pool/i.test(w.label) ? 'weekly pool' : 'weekly limit';
}
function clock(ms) {
  const d = new Date(ms);
  const sameDay = new Date().toDateString() === d.toDateString();
  return d.toLocaleString([], sameDay ? { hour: 'numeric', minute: '2-digit' } : { weekday: 'short', hour: 'numeric', minute: '2-digit' });
}
function inText(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m >= 1440) return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
  if (m >= 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return `${m} min`;
}

// A window cycle is identified by its reset time. Providers can report the same reset
// a little differently between readings, so a known reset within 2 minutes counts as
// the same cycle; otherwise this is a new cycle and its alerts re-arm.
function cycleKey(state, pid, wid, resetsAt) {
  const fresh = `${pid}|${wid}|${resetsAt || 'unknown'}`;
  const t = Date.parse(resetsAt);
  if (Number.isNaN(t)) return fresh;
  for (const bucket of Object.values(state)) {
    for (const key of Object.keys(bucket)) {
      const [kp, kw, kr] = key.split('|');
      if (kp === pid && kw === wid && Math.abs(Date.parse(kr) - t) <= 120000) return key;
    }
  }
  return fresh;
}

// providers: snapshot providers; models: registry entries (for thresholds).
// Returns { fired: [alert], state } without side effects.
function evaluate(providers, models, state, now = Date.now()) {
  const next = { usage: { ...(state.usage || {}) }, resetSoon: { ...(state.resetSoon || {}) }, useIt: { ...(state.useIt || {}) } };
  const fired = [];
  const byId = Object.fromEntries(models.map((m) => [m.id, m]));
  for (const p of providers) {
    const m = byId[p.id];
    if (!m || !m.enabled || !m.alerts || !m.alerts.enabled) continue;
    const a = m.alerts;
    for (const w of p.windows) {
      if (typeof w.usedPercent !== 'number' || !TRUSTED.has(w.provenance)) continue;
      const resetMs = w.resetsAt ? Date.parse(w.resetsAt) : null;
      const cycle = cycleKey(next, p.id, w.id, w.resetsAt);
      const used = Math.round(w.usedPercent);
      const left = Math.max(0, 100 - used);
      const until = resetMs ? resetMs - now : null;
      const resetText = until != null && until > 0 ? ` Resets in ${inText(until)} (${clock(resetMs)}).` : '';
      const staleText = w.provenance === 'stale' ? ' (last reading, may be higher now)' : w.provenance === 'manual' ? ' (manual entry)' : '';
      const base = { providerId: p.id, providerName: p.name, windowId: w.id, windowLabel: windowName(w), usedPercent: used, resetsAt: w.resetsAt || null };

      if (a.usage) {
        const level = used >= a.critAt ? 'critical' : used >= a.warnAt ? 'warning' : 'none';
        if (LEVEL[level] > LEVEL[next.usage[cycle] || 'none']) {
          next.usage[cycle] = level;
          fired.push({
            ...base, type: level === 'critical' ? 'usage-critical' : 'usage-warning', severity: level,
            title: `${p.name}: ${windowName(w)} at ${used}%${level === 'critical' ? ', nearly out' : ''}`,
            body: `${left}% left${staleText}.${resetText}${level === 'critical' ? ' Consider switching new work to another model.' : ''}`
          });
        }
      }
      if (a.resetSoon && until != null && until > 0 && until <= a.resetLeadMin * 60000 && !next.resetSoon[cycle]) {
        next.resetSoon[cycle] = now;
        fired.push({
          ...base, type: 'reset-soon', severity: 'info',
          title: `${p.name} ${windowName(w)} resets in ${inText(until)}`,
          body: left >= 20
            ? `${left}% still unused${staleText}. Fire off more work before ${clock(resetMs)}.`
            : `${used}% used${staleText}. Capacity refills at ${clock(resetMs)}.`
        });
      }
      const longWindow = (w.windowMinutes || 0) >= 1440;
      if (a.useIt && longWindow && until != null && until > 0 && until <= a.useItHoursBefore * 3600000 && left >= a.useItLeftPct && !next.useIt[cycle]) {
        next.useIt[cycle] = now;
        fired.push({
          ...base, type: 'use-it', severity: 'info',
          title: `${p.name} ${windowName(w)}: ${left}% unused, resets in ${inText(until)}`,
          body: `A good time for bigger jobs before it resets at ${clock(resetMs)}${staleText}.`
        });
      }
    }
  }
  // Forget cycles that reset more than 8 days ago.
  const cutoff = now - 8 * 86400000;
  for (const bucket of Object.values(next)) {
    for (const key of Object.keys(bucket)) {
      const t = Date.parse(key.split('|')[2]);
      if (!Number.isNaN(t) && t < cutoff) delete bucket[key];
    }
  }
  return { fired, state: next };
}

function loadState() { return readJson(STATE_FILE(), {}); }
function saveState(state) { writeJsonAtomic(STATE_FILE(), state); }

function record(alert, delivery, now = Date.now()) {
  ensureDataDir();
  const entry = { t: new Date(now).toISOString(), ...alert, delivered: delivery.delivered, deliveryMode: delivery.mode };
  if (delivery.error) entry.deliveryError = String(delivery.error).slice(0, 200);
  fs.appendFileSync(LOG_FILE(), JSON.stringify(entry) + '\n');
  return entry;
}

function recent(limit = 50) {
  if (!fs.existsSync(LOG_FILE())) return [];
  const lines = fs.readFileSync(LOG_FILE(), 'utf8').trim().split('\n').filter(Boolean);
  return lines.slice(-limit).reverse().map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

module.exports = { evaluate, loadState, saveState, record, recent, windowName };
