'use strict';
// Grok has no supported way to read the subscription usage pool, so values are
// entered by hand from grok.com Settings > Usage. Nothing here talks to xAI.
const path = require('path');
const { iso, toEpochMs, readJson, writeJsonAtomic, DATA_DIR } = require('../lib/util');

const MANUAL_FILE = path.join(DATA_DIR, 'grok-manual.json');

function readGrok(config, now = Date.now()) {
  const entry = readJson(MANUAL_FILE, null);
  const p = config.providers.grok;
  if (!entry) {
    return {
      planText: p.plan,
      connection: { state: 'manual', message: 'No manual entry yet. Copy the numbers from grok.com Settings > Usage.' },
      windows: [{
        id: 'weekly', label: 'Weekly pool', usedPercent: null, resetsAt: null, windowMinutes: 10080,
        provenance: 'unavailable', asOf: null, note: 'Enter it manually.'
      }],
      credits: { value: null, provenance: 'unavailable', asOf: null, note: 'Prepaid credit is only shown on grok.com.' },
      enteredMs: null
    };
  }
  const enteredMs = toEpochMs(entry.enteredAt);
  const resetsMs = toEpochMs(entry.resetsAt);
  const window = {
    id: 'weekly', label: 'Weekly pool',
    usedPercent: entry.usedPercent,
    resetsAt: iso(resetsMs),
    windowMinutes: 10080,
    provenance: 'manual',
    asOf: iso(enteredMs)
  };
  if (resetsMs && resetsMs <= now) {
    window.usedPercent = null;
    window.note = 'The reset date has passed. Update the entry.';
  }
  return {
    planText: p.plan,
    connection: { state: 'manual', message: `Entered by hand ${iso(enteredMs)}` },
    windows: [window],
    credits: entry.creditUsd != null
      ? { value: `$${Number(entry.creditUsd).toFixed(2)} prepaid`, provenance: 'manual', asOf: iso(enteredMs) }
      : { value: null, provenance: 'unavailable', asOf: null, note: 'Prepaid credit is only shown on grok.com.' },
    enteredMs
  };
}

// Validates and stores a manual entry. Returns an error string or null.
function saveGrok(body, now = Date.now()) {
  const used = Number(body.usedPercent);
  if (!Number.isFinite(used) || used < 0 || used > 100) return 'usedPercent must be 0-100';
  const resetsMs = toEpochMs(body.resetsAt);
  if (body.resetsAt && !resetsMs) return 'resetsAt is not a valid date';
  let creditUsd = null;
  if (body.creditUsd !== undefined && body.creditUsd !== null && body.creditUsd !== '') {
    creditUsd = Number(body.creditUsd);
    if (!Number.isFinite(creditUsd) || creditUsd < 0) return 'creditUsd must be a positive number';
  }
  writeJsonAtomic(MANUAL_FILE, { usedPercent: used, resetsAt: iso(resetsMs), creditUsd, enteredAt: iso(now) });
  return null;
}

module.exports = { readGrok, saveGrok };
