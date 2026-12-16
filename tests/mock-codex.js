#!/usr/bin/env node
'use strict';
// Stand-in for `codex app-server` used by the tests. Speaks the same
// newline-delimited JSON-RPC and answers with a realistic Plus-plan payload.
// MOCK_CODEX_STYLE=snake|byid switches the field layout to test parser tolerance.
const style = process.env.MOCK_CODEX_STYLE || 'camel';
const now = Math.floor(Date.now() / 1000);
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => {
  buf += c;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    const reply = (result) => process.stdout.write(JSON.stringify({ id: msg.id, result }) + '\n');
    if (msg.method === 'initialized') { if (!msg.params) process.stderr.write('initialized sent without params\n'); continue; }
    if (msg.method === 'initialize') reply({ userAgent: 'mock-codex/0.0' });
    else if (msg.method === 'account/read') reply({ account: { type: 'chatgpt', email: 'someone@example.com', planType: 'plus' }, requiresOpenaiAuth: true });
    else if (msg.method === 'account/rateLimits/read') {
      const camel = {
        primary: { usedPercent: 37, windowDurationMins: 300, resetsAt: now + 7200 },
        secondary: { usedPercent: 58, windowDurationMins: 10080, resetsAt: now + 3 * 86400 },
        credits: { hasCredits: true, unlimited: false, balance: '125' },
        planType: 'plus'
      };
      if (style === 'snake') {
        reply({ rate_limits: {
          primary: { used_percent: 37, window_duration_mins: 300, resets_at: now + 7200 },
          secondary: { used_percent: 58, window_duration_mins: 10080, resets_at: now + 3 * 86400 }
        } });
      } else if (style === 'byid') reply({ rateLimitsByLimitId: { codex: camel } });
      else reply({ rateLimits: { limitId: 'codex', ...camel }, rateLimitResetCredits: { availableCount: 1, credits: null } });
    }
  }
});
