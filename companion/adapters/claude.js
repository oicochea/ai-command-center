'use strict';
// Claude subscription limits from the Claude Code status line hook.
// hooks/claude-statusline.js writes data/claude-statusline.json whenever Claude
// Code refreshes its status line. This adapter only reads that file. It never
// touches ~/.claude/.credentials.json or calls any Anthropic endpoint.
const fs = require('fs');
const path = require('path');
const { iso, toEpochMs, readJson, DATA_DIR } = require('../lib/util');

const SNAPSHOT_FILE = path.join(DATA_DIR, 'claude-statusline.json');

function windowFrom(raw, id, label, minutes, capturedMs, stale, now) {
  if (!raw) {
    return {
      id, label, usedPercent: null, resetsAt: null, windowMinutes: minutes,
      provenance: 'unavailable', asOf: null,
      note: capturedMs
        ? 'Not in the last status line payload (Claude Code drops a window after it resets).'
        : 'Waiting for Claude Code: send one message in Claude Code to report this.'
    };
  }
  const resetsMs = toEpochMs(raw.resets_at);
  const used = typeof raw.used_percentage === 'number' ? raw.used_percentage : null;
  const w = {
    id, label,
    usedPercent: used,
    resetsAt: iso(resetsMs),
    windowMinutes: minutes,
    provenance: stale ? 'stale' : 'live',
    asOf: iso(capturedMs)
  };
  if (resetsMs && resetsMs <= now) {
    w.usedPercent = null;
    w.provenance = 'stale';
    w.note = 'This window has reset since the last capture. Send a message in Claude Code to refresh.';
  }
  return w;
}

function readClaude(config, now = Date.now()) {
  const p = config.providers.claude;
  const base = {
    planText: p.plan,
    credits: { value: null, provenance: 'unavailable', asOf: null, note: 'Extra usage balance is not exposed to Claude Code status lines.' }
  };
  if (!fs.existsSync(SNAPSHOT_FILE)) {
    return {
      ...base,
      connection: {
        state: 'unavailable',
        message: fs.existsSync(path.join(DATA_DIR, 'claude-hook-install.json'))
          ? 'Hook installed. Waiting for Claude Code: open Claude Code (the terminal tool, not the desktop chat) and send one message.'
          : 'Not connected. Double-click install-claude-hook, then send one message in Claude Code.'
      },
      windows: [
        windowFrom(null, 'session', '5-hour session', 300, null, true, now),
        windowFrom(null, 'weekly', 'Weekly', 10080, null, true, now)
      ],
      capturedMs: null
    };
  }
  const snap = readJson(SNAPSHOT_FILE, {});
  const capturedMs = toEpochMs(snap.capturedAt);
  const ageMin = capturedMs ? (now - capturedMs) / 60000 : Infinity;
  const stale = ageMin > config.claudeStaleMinutes;
  const rl = snap.rateLimits || {};
  const hasAny = rl.five_hour || rl.seven_day;
  return {
    ...base,
    connection: {
      state: !hasAny ? 'unavailable' : stale ? 'stale' : 'live',
      message: !hasAny
        ? 'Claude Code ran, but sent no rate limits (needs a Pro/Max login and one reply in the session).'
        : stale
          ? `Last update ${Math.round(ageMin)} min ago. Claude Code only reports limits while a session is active.`
          : `Live from Claude Code ${snap.claudeCodeVersion || ''}`.trim()
    },
    windows: [
      windowFrom(rl.five_hour, 'session', '5-hour session', 300, capturedMs, stale, now),
      windowFrom(rl.seven_day, 'weekly', 'Weekly', 10080, capturedMs, stale, now)
    ],
    capturedMs
  };
}

module.exports = { readClaude, SNAPSHOT_FILE };
