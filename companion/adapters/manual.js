'use strict';
// Manual entry for any model without a supported automatic interface (Grok, and any
// model you add). You copy the numbers from the provider's own usage page.
// Stored per model in data/manual-<id>.json (Grok keeps its original data/grok-manual.json).
const path = require('path');
const { iso, toEpochMs, readJson, writeJsonAtomic, DATA_DIR } = require('../lib/util');

const LABELS = { session: '5-hour session', weekly: 'Weekly' };
const MINUTES = { session: 300, weekly: 10080 };

function fileFor(id) {
  return path.join(DATA_DIR, id === 'grok' ? 'grok-manual.json' : `manual-${id}.json`);
}

// Accepts the original Grok format ({ usedPercent, resetsAt }) as a weekly entry.
function normalise(entry) {
  if (!entry) return null;
  if (entry.windows) return entry;
  return { windows: { weekly: { usedPercent: entry.usedPercent, resetsAt: entry.resetsAt } }, creditUsd: entry.creditUsd ?? null, enteredAt: entry.enteredAt };
}

function readManual(model, now = Date.now()) {
  const entry = normalise(readJson(fileFor(model.id), null));
  const enteredMs = entry ? toEpochMs(entry.enteredAt) : null;
  const label = (id) => (model.id === 'grok' && id === 'weekly' ? 'Weekly pool' : LABELS[id]);
  const windows = model.windows.map((id) => {
    const w = entry && entry.windows[id];
    if (!w || typeof w.usedPercent !== 'number') {
      return { id, label: label(id), usedPercent: null, resetsAt: null, windowMinutes: MINUTES[id], provenance: 'unavailable', asOf: null, note: 'Enter it manually.' };
    }
    const resetsMs = toEpochMs(w.resetsAt);
    const out = { id, label: label(id), usedPercent: w.usedPercent, resetsAt: iso(resetsMs), windowMinutes: MINUTES[id], provenance: 'manual', asOf: iso(enteredMs) };
    if (resetsMs && resetsMs <= now) {
      out.usedPercent = null;
      out.note = 'The reset time has passed. Update the entry.';
    }
    return out;
  });
  const creditUsd = entry && entry.creditUsd;
  return {
    connection: entry
      ? { state: 'manual', message: `Entered by hand ${iso(enteredMs)}` }
      : { state: 'manual', message: `No manual entry yet. Copy the numbers from ${model.name}'s usage page.` },
    windows,
    credits: creditUsd != null
      ? { value: `$${Number(creditUsd).toFixed(2)} prepaid`, provenance: 'manual', asOf: iso(enteredMs) }
      : { value: null, provenance: 'unavailable', asOf: null, note: 'Only shown on the provider\'s own site; you can enter it manually.' },
    enteredMs
  };
}

// body: { windows: { session?: {usedPercent, resetsAt}, weekly?: {...} }, creditUsd? }
// The original Grok body ({ usedPercent, resetsAt, creditUsd }) is accepted too.
function saveManual(model, body, now = Date.now()) {
  if (!body || typeof body !== 'object') return 'Body must be a JSON object';
  const input = body.windows ? body.windows : { [model.windows.includes('weekly') ? 'weekly' : model.windows[0]]: { usedPercent: body.usedPercent, resetsAt: body.resetsAt } };
  const windows = {};
  for (const [id, w] of Object.entries(input)) {
    if (!model.windows.includes(id)) return `${model.name} has no ${id} window`;
    if (!w || w.usedPercent === '' || w.usedPercent == null) continue;
    const used = Number(w.usedPercent);
    if (!Number.isFinite(used) || used < 0 || used > 100) return 'usedPercent must be 0-100';
    const resetsMs = toEpochMs(w.resetsAt);
    if (w.resetsAt && !resetsMs) return 'resetsAt is not a valid date';
    windows[id] = { usedPercent: used, resetsAt: iso(resetsMs) };
  }
  if (!Object.keys(windows).length) return 'Enter at least one usage figure';
  let creditUsd = null;
  if (body.creditUsd !== undefined && body.creditUsd !== null && body.creditUsd !== '') {
    creditUsd = Number(body.creditUsd);
    if (!Number.isFinite(creditUsd) || creditUsd < 0) return 'creditUsd must be a positive number';
  }
  const prev = normalise(readJson(fileFor(model.id), null));
  writeJsonAtomic(fileFor(model.id), {
    windows: { ...((prev && prev.windows) || {}), ...windows },
    creditUsd: creditUsd ?? (prev ? prev.creditUsd ?? null : null),
    enteredAt: iso(now)
  });
  return null;
}

module.exports = { readManual, saveManual, fileFor };
