#!/usr/bin/env node
'use strict';
// Removes the AI Command Center status line and restores any previous one.
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SETTINGS = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json');
const INSTALL_INFO = path.join(ROOT, 'data', 'claude-hook-install.json');

if (!fs.existsSync(SETTINGS)) {
  console.log('No Claude Code settings file found; nothing to undo.');
  process.exit(0);
}
const settings = JSON.parse(fs.readFileSync(SETTINGS, 'utf8') || '{}');
let info = {};
try { info = JSON.parse(fs.readFileSync(INSTALL_INFO, 'utf8')); } catch {}

const ours = settings.statusLine && String(settings.statusLine.command || '').includes('claude-statusline.js');
if (!ours) {
  console.log('The current status line is not ours; leaving it alone.');
  process.exit(0);
}
fs.copyFileSync(SETTINGS, `${SETTINGS}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`);
if (info.previousStatusLine) settings.statusLine = info.previousStatusLine;
else delete settings.statusLine;
fs.writeFileSync(SETTINGS, JSON.stringify(settings, null, 2) + '\n');
try { fs.unlinkSync(INSTALL_INFO); } catch {}
console.log(info.previousStatusLine ? 'Restored your previous status line.' : 'Removed the AI Command Center status line.');
