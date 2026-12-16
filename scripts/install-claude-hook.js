#!/usr/bin/env node
'use strict';
// Adds the AI Command Center status line to Claude Code's user settings.
// - Backs up ~/.claude/settings.json first.
// - Never deletes an existing status line: it is wrapped and keeps showing.
// - Undo with: npm run uninstall-claude-hook
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const SETTINGS = path.join(CLAUDE_DIR, 'settings.json');
const INSTALL_INFO = path.join(ROOT, 'data', 'claude-hook-install.json');
const HOOK = path.join(ROOT, 'hooks', 'claude-statusline.js').replace(/\\/g, '/');
const COMMAND = `node "${HOOK}"`;

if (!fs.existsSync(CLAUDE_DIR)) {
  console.log(`Note: ${CLAUDE_DIR} does not exist yet. Claude Code may not be installed or has not been run on this PC.`);
  console.log('Creating it so the status line is ready when you first start Claude Code.');
  fs.mkdirSync(CLAUDE_DIR, { recursive: true });
}

let settings = {};
if (fs.existsSync(SETTINGS)) {
  const text = fs.readFileSync(SETTINGS, 'utf8');
  try {
    settings = text.trim() ? JSON.parse(text) : {};
  } catch {
    console.error(`Could not parse ${SETTINGS}. Fix the JSON first; nothing was changed.`);
    process.exit(1);
  }
  const backup = `${SETTINGS}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  fs.copyFileSync(SETTINGS, backup);
  console.log(`Backed up settings to ${backup}`);
}

const existing = settings.statusLine;
if (existing && existing.command === COMMAND) {
  console.log('The AI Command Center status line is already installed.');
  process.exit(0);
}

fs.mkdirSync(path.dirname(INSTALL_INFO), { recursive: true });
fs.writeFileSync(
  INSTALL_INFO,
  JSON.stringify({
    installedAt: new Date().toISOString(),
    previousStatusLine: existing || null,
    wrappedCommand: existing && existing.type === 'command' ? existing.command : null
  }, null, 2)
);

settings.statusLine = { type: 'command', command: COMMAND, padding: 0 };
fs.writeFileSync(SETTINGS, JSON.stringify(settings, null, 2) + '\n');

console.log(`Installed. Claude Code will run: ${COMMAND}`);
if (existing) console.log('Your previous status line is wrapped and still shows above the usage line.');
console.log('Next: start Claude Code (or keep it open) and send one message so it reports your limits.');
