#!/usr/bin/env node
'use strict';
// Claude Code status line hook for AI Command Center.
// Claude Code pipes session JSON to this script on stdin. We keep ONLY the
// rate-limit numbers, model name and version, save them locally for the
// companion, and print a short status line. Paths, prompts and transcripts are
// never stored, and nothing is sent anywhere.
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const DATA_DIR = process.env.ACC_DATA_DIR || path.join(__dirname, '..', 'data');
const OUT = path.join(DATA_DIR, 'claude-statusline.json');
const INSTALL_INFO = path.join(DATA_DIR, 'claude-hook-install.json');

function pickWindow(w) {
  if (!w || typeof w !== 'object') return null;
  return {
    used_percentage: typeof w.used_percentage === 'number' ? w.used_percentage : null,
    resets_at: w.resets_at ?? null
  };
}

function until(resetsAt) {
  if (resetsAt == null) return '';
  const ms = (typeof resetsAt === 'number' ? resetsAt * 1000 : Date.parse(resetsAt)) - Date.now();
  if (!(ms > 0)) return '';
  const m = Math.round(ms / 60000);
  return m >= 1440 ? ` ${Math.floor(m / 1440)}d${Math.floor((m % 1440) / 60)}h` : ` ${Math.floor(m / 60)}h${m % 60}m`;
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (input += c));
process.stdin.on('end', () => {
  let data = {};
  try { data = JSON.parse(input); } catch {}
  const rl = data.rate_limits || {};
  const five = pickWindow(rl.five_hour);
  const seven = pickWindow(rl.seven_day);

  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const snapshot = {
      capturedAt: new Date().toISOString(),
      claudeCodeVersion: typeof data.version === 'string' ? data.version : null,
      model: data.model && typeof data.model.display_name === 'string' ? data.model.display_name : null,
      rateLimits: { five_hour: five, seven_day: seven }
    };
    // Only overwrite when this payload actually carries limits, so a session
    // without them does not erase the last good reading.
    if (five || seven || !fs.existsSync(OUT)) {
      const tmp = `${OUT}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2));
      fs.renameSync(tmp, OUT);
    }
  } catch {
    // Never break Claude Code's status line because of a disk problem.
  }

  // If the installer found an existing status line, run it and show its output first.
  let prefix = '';
  try {
    const info = JSON.parse(fs.readFileSync(INSTALL_INFO, 'utf8'));
    if (info.wrappedCommand) {
      prefix = execSync(info.wrappedCommand, { input, encoding: 'utf8', timeout: 3000, windowsHide: true }).trimEnd();
    }
  } catch {}

  const parts = [];
  if (!prefix && data.model && data.model.display_name) parts.push(data.model.display_name);
  if (five && five.used_percentage != null) parts.push(`5h ${Math.round(five.used_percentage)}%${until(five.resets_at)}`);
  if (seven && seven.used_percentage != null) parts.push(`7d ${Math.round(seven.used_percentage)}%${until(seven.resets_at)}`);
  const line = parts.join(' | ');
  process.stdout.write([prefix, line].filter(Boolean).join('\n') + '\n');
});
