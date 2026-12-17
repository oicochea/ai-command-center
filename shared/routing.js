/* AI Command Center: workload routing (shared).
 * One file used by both the companion (require) and the dashboard (<script src="routing.js">),
 * so routing decisions and their explanations can never drift apart.
 *
 * A decision depends on the task (workload) and the job size, and weighs:
 *   - Task fit: how well the provider's models and tools suit the task (largest weight).
 *   - Tool availability: whether the needed tool (e.g. a coding agent) is detected.
 *   - Capacity: whether this job fits in what is left. Percentages are NOT comparable across
 *     plans (40% of a Max session is more work than 40% of a Plus session), so each provider
 *     is judged by the share of ITS OWN allowance the job is expected to use.
 *   - Opportunity cost: how much of the remaining allowance the job eats, scaled by how long
 *     until that window refills. Allowance that resets soon is cheap to use; scarce allowance
 *     with a distant reset is expensive.
 *   - Extra usage charges: a job that would overrun the allowance and spill into paid credits
 *     or top-ups is ruled out unless you allow it.
 * Monthly fees are fixed costs and are deliberately NOT part of the score.
 *
 * Every number in DEFAULTS is an INITIAL HEURISTIC, not a measurement. Override any of them
 * in config.json under "routing" (the companion applies them and serves them to the dashboard).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ACCRouting = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DEFAULTS = {
    label: 'Initial heuristics (December 2026): estimates to be tuned against your own usage history',
    fitFloor: 55,                 // a provider below this task fit is never chosen
    toolPenalty: { detected: 0, 'not-needed': 0, unverified: 10, 'not-detected': 25 },
    reviewerSelfPenalty: 30,      // fit removed from the coding pick when it would review itself
    // Score weights per job size: task fit, capacity, opportunity cost.
    weights: {
      quick: { fit: 0.55, capacity: 0.15, opportunity: 0.30 },
      normal: { fit: 0.60, capacity: 0.20, opportunity: 0.20 },
      big: { fit: 0.70, capacity: 0.20, opportunity: 0.10 }
    },
    // Expected % of each window ONE job uses, per provider and size, before task scaling.
    // Different numbers per provider are how tiers are made comparable.
    expectedDraw: {
      chatgpt: { session: { quick: 3, normal: 12, big: 40 }, weekly: { quick: 0.5, normal: 2.5, big: 9 } },
      claude: { session: { quick: 1.5, normal: 6, big: 20 }, weekly: { quick: 0.2, normal: 1, big: 4 } },
      grok: { weekly: { quick: 1, normal: 5, big: 15 } }
    },
    // How heavy each task type is relative to writing code (1.0).
    drawFactor: {
      'agentic-coding': 1, 'deep-reasoning': 0.6, 'code-review': 0.6, research: 0.7,
      'rapid-prototyping': 0.6, 'personal-automation': 0.4, 'daily-updates': 0.2, 'routine-tasks': 0.15
    },
    tightMultiple: 2,             // "tight" when less than 2x the expected draw is left
    comfortMultiple: 3,           // capacity scores 100 once 3x the expected draw is left
    unknownScore: 50,             // capacity/opportunity score used when there is no reading
    freshness: { live: 1, simulated: 1, stale: 0.6, manualUnder24h: 0.9, manualUnder72h: 0.7, manualOlder: 0.5 },
    allowExtraUsage: false,       // route jobs that would spill into paid credits or top-ups?
    extraUsagePenalty: 25,        // score removed when extra charges are likely (if allowed)
    claudeExtraUsageEnabled: null, // Claude extra usage on/off is not reported; null = unknown
    providerFit: {}               // task fit for models you added (their routing quality), by id
  };
  let CFG = JSON.parse(JSON.stringify(DEFAULTS));

  function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }
  function merge(base, over) {
    const out = Array.isArray(base) ? base.slice() : { ...base };
    for (const [k, v] of Object.entries(over || {})) out[k] = isObj(v) && isObj(base[k]) ? merge(base[k], v) : v;
    return out;
  }
  // Applies overrides (from config.json "routing") on top of the defaults.
  function configure(overrides) { CFG = merge(JSON.parse(JSON.stringify(DEFAULTS)), overrides || {}); return CFG; }
  function getConfig() { return JSON.parse(JSON.stringify(CFG)); }

  const SIZES = {
    quick: { id: 'quick', label: 'Quick', noun: 'quick job', hint: 'A one-page fix, a short email, a quick question' },
    normal: { id: 'normal', label: 'Normal', noun: 'normal job', hint: 'A typical task of up to an hour' },
    big: { id: 'big', label: 'Big job', noun: 'big job', hint: 'A multi-hour session, a large refactor, a long report' }
  };

  // Tools each provider brings to each kind of work.
  const TOOLS = {
    chatgpt: { agent: 'Codex', web: 'ChatGPT search and deep research', build: 'Canvas', automate: 'ChatGPT tasks and agent mode', chat: 'ChatGPT', news: 'ChatGPT search' },
    claude: { agent: 'Claude Code', web: 'Claude web search and research', build: 'Artifacts', automate: 'Connectors, scheduled tasks and Claude Code hooks', chat: 'Claude', news: 'Claude web search' },
    grok: { agent: 'Grok Build', web: 'Grok web and live X search', build: 'Grok Build', automate: 'Grok tasks', chat: 'Grok', news: 'Grok with live X and web search' }
  };

  // Tool names for a model you added: generic, since its features are not known here.
  function toolsOf(p) {
    return TOOLS[p.id] || { agent: `${p.name}'s coding tool`, web: `${p.name} search`, build: p.name, automate: p.name, chat: p.name, news: p.name };
  }

  const WORKLOADS = [
    {
      id: 'agentic-coding', phrase: 'writing code', label: 'Write code', defaultSize: 'normal',
      definition: 'An AI agent works inside your repository: it reads code, edits files, runs commands and tests, and iterates until the change works.',
      examples: ['Add a feature end to end, such as a new API endpoint with validation, tests and docs.', 'Migrate a codebase to a new library version and fix every breaking change.', 'Reproduce a bug from an issue report, write a failing test, then fix it.'],
      capabilities: ['Local agent that edits files and runs shell commands', 'Long context to hold many files at once', 'Reliable tool use over long multi-step sessions', 'Sandboxing or approval prompts for commands'],
      effort: { quick: 'Low to medium: a one-file fix rarely needs deep thinking.', normal: 'Medium: raise it if the agent goes in circles.', big: 'High: multi-file changes in unfamiliar code repay the extra thinking.' },
      needsAgent: true, tool: 'agent',
      fit: { claude: 95, chatgpt: 90, grok: 62 },
      highlights: {
        claude: ['Claude Code is built for long, multi-step agent sessions', 'Strong at keeping many files consistent in a large change'],
        chatgpt: ['Codex runs commands in a sandbox with approval prompts', 'Fast and reliable on well-scoped changes'],
        grok: ['Grok Build is newer and not tracked by this dashboard', 'Fine for small edits if the others are out of allowance']
      }
    },
    {
      id: 'deep-reasoning', phrase: 'architecture and design', label: 'Architecture and design', defaultSize: 'normal',
      definition: 'Hard problems that need careful thinking more than tools: system design, planning, trade-offs and decisions.',
      examples: ['Design a system architecture and compare three options on cost, risk and scale.', 'Work through a pricing model or financial scenario with explicit assumptions.', 'Find the flaw in an algorithm, a plan or a contract clause.'],
      capabilities: ['Strongest reasoning model on the plan', 'Extended thinking or a high reasoning setting', 'Long context for source material', 'Clear, structured long-form writing'],
      effort: { quick: 'Medium: even short design questions benefit from some thinking.', normal: 'High.', big: 'Maximum: use the highest setting your plan allows.' },
      needsAgent: false, tool: null,
      fit: { claude: 93, chatgpt: 92, grok: 78 },
      highlights: {
        claude: ['Extended thinking for long, careful analysis', 'Clear, well-structured long documents'],
        chatgpt: ['High reasoning settings on its strongest models', 'Good at step-by-step quantitative work'],
        grok: ['Solid reasoning, plus live context when current events matter', 'A useful second opinion on a design']
      }
    },
    {
      id: 'code-review', phrase: 'reviewing code', label: 'Review code', defaultSize: 'normal', independentOf: 'agentic-coding',
      definition: 'A second model reviews code, ideally one that did not write it, so its blind spots differ from the author\'s.',
      examples: ['Review a pull request for bugs, security issues and missing tests before merging.', 'Audit an agent-generated change set against the original requirements.', 'Check a database migration for data-loss and locking risks.'],
      capabilities: ['Reads diffs and whole repositories', 'Careful, skeptical reasoning', 'Can run tests or linters to confirm findings', 'Different provider from the one that wrote the code'],
      effort: { quick: 'Medium: even small diffs hide bugs.', normal: 'High.', big: 'High, and split very large diffs into parts.' },
      needsAgent: true, tool: 'agent',
      fit: { chatgpt: 91, claude: 91, grok: 66 },
      highlights: {
        claude: ['Careful reading of large diffs in context', 'Can run the tests to confirm what it finds'],
        chatgpt: ['Codex can review a branch and run checks in its sandbox', 'A different model family from Claude, so different blind spots'],
        grok: ['An independent third opinion', 'Its coding tool is not verified here']
      }
    },
    {
      id: 'research', phrase: 'research', label: 'Research', defaultSize: 'normal',
      definition: 'Gathering and checking information from the web or documents, then summarising it with sources.',
      examples: ['Compare five vendors\' pricing, limits and security certifications with citations.', 'Summarise regulation changes that affect a product launch.', 'Collect benchmarks and reviews before choosing a tool.'],
      capabilities: ['Web search with citations', 'Multi-step research mode for long reports', 'Large context for reading many sources', 'Clear separation of facts and opinions'],
      effort: { quick: 'Low: one or two lookups.', normal: 'Medium.', big: 'High, using a deep research mode.' },
      needsAgent: false, tool: 'web',
      fit: { chatgpt: 90, grok: 86, claude: 84 },
      highlights: {
        chatgpt: ['Deep research mode writes long cited reports', 'Broad web search coverage'],
        claude: ['Careful synthesis of many sources into a clear summary', 'Research mode with citations'],
        grok: ['Live web and X results for anything recent', 'Quick at surfacing current discussion']
      }
    },
    {
      id: 'rapid-prototyping', phrase: 'prototyping', label: 'Prototype', defaultSize: 'normal',
      definition: 'Turning an idea into something clickable fast: a mock-up, a small web app or a proof of concept.',
      examples: ['Build a clickable landing page to test a product idea.', 'Make an internal calculator or form for a team process.', 'Spike a proof of concept to check an API does what its docs claim.'],
      capabilities: ['Live preview of generated apps', 'Fast iterations', 'Good front-end code generation', 'Easy sharing of the result'],
      effort: { quick: 'Low.', normal: 'Low to medium.', big: 'Medium: raise it for tricky logic.' },
      needsAgent: false, tool: 'build',
      fit: { claude: 91, chatgpt: 86, grok: 72 },
      highlights: {
        claude: ['Artifacts give a live, shareable preview', 'Strong front-end code'],
        chatgpt: ['Canvas for editing code and text side by side', 'Quick iterations'],
        grok: ['Workable for simple mock-ups', 'Less polished preview tooling']
      }
    },
    {
      id: 'personal-automation', phrase: 'automation', label: 'Automate', defaultSize: 'normal',
      definition: 'Small recurring jobs that save you time: scripts, scheduled checks, file chores, glue between your apps.',
      examples: ['Write a script that renames and sorts downloaded invoices into folders.', 'Schedule a weekday summary of calendar and tasks.', 'Connect a form to a spreadsheet and send a message when a row is added.'],
      capabilities: ['Connectors to your email, calendar and files', 'Scheduled or recurring tasks', 'Writes and runs small scripts', 'Asks before acting on your accounts'],
      effort: { quick: 'Low.', normal: 'Low to medium.', big: 'Medium: for scripts that handle messy real data.' },
      needsAgent: false, tool: 'automate',
      fit: { claude: 87, chatgpt: 86, grok: 66 },
      highlights: {
        claude: ['Connectors and scheduled tasks reach your apps', 'Writes and runs scripts reliably'],
        chatgpt: ['Scheduled tasks and agent mode', 'Good at small utility scripts'],
        grok: ['Basic tasks support', 'Fewer app connections']
      }
    },
    {
      id: 'daily-updates', phrase: 'daily news and updates', label: 'Daily news and updates', defaultSize: 'quick',
      definition: 'Regular check-ins on what is happening: news relevant to you, your industry, and what people are saying right now.',
      examples: ['A morning roundup of AI and tech news that matters to your projects.', 'What people on X are saying about a product launch today.', 'Price, release or policy changes from vendors you rely on.'],
      capabilities: ['Live web search', 'Access to real-time social posts', 'Short, scannable summaries with links', 'Can run on a schedule'],
      effort: { quick: 'Low: speed matters more than depth.', normal: 'Low to medium.', big: 'Medium, for a weekly digest across many topics.' },
      needsAgent: false, tool: 'news',
      fit: { grok: 92, chatgpt: 86, claude: 78 },
      highlights: {
        grok: ['Live X posts plus web search: the freshest view of breaking news', 'Fast, short summaries'],
        chatgpt: ['Broad web search with sources', 'Scheduled tasks can deliver a daily digest'],
        claude: ['Clear summaries with web search', 'Better saved for coding and design on the Max plan']
      }
    },
    {
      id: 'routine-tasks', phrase: 'emails and everyday writing', label: 'Emails and everyday writing', defaultSize: 'quick',
      definition: 'Everyday quick work any capable model handles well: emails, replies, summaries, notes.',
      examples: ['Draft a polite follow-up email to a supplier.', 'Summarise meeting notes into action items.', 'Turn a messy list into a clean table.'],
      capabilities: ['Fast responses', 'Good everyday writing', 'Phone and desktop apps', 'Low use of your allowance'],
      effort: { quick: 'Low.', normal: 'Low.', big: 'Medium, for long or sensitive documents.' },
      needsAgent: false, tool: 'chat',
      fit: { grok: 86, chatgpt: 86, claude: 82 },
      highlights: {
        chatgpt: ['Natural everyday writing', 'Apps on every device'],
        grok: ['Quick, conversational drafts', 'Its weekly pool is shared, so watch it if you also generate images'],
        claude: ['Polished, careful tone for sensitive messages', 'Uses your premium Max allowance']
      }
    }
  ];

  function minutesAgo(iso, now) {
    const t = Date.parse(iso);
    return Number.isNaN(t) ? null : Math.max(0, Math.round((now - t) / 60000));
  }
  function until(iso, now) {
    const mins = Math.max(0, Math.round((Date.parse(iso) - now) / 60000));
    if (mins >= 1440) return `${Math.floor(mins / 1440)}d ${Math.floor((mins % 1440) / 60)}h`;
    return `${Math.floor(mins / 60)}h ${mins % 60}m`;
  }
  function agoText(mins) {
    if (mins == null) return 'an unknown time ago';
    if (mins < 60) return `${mins} min ago`;
    if (mins < 2880) return `${Math.round(mins / 60)} h ago`;
    return `${Math.round(mins / 1440)} days ago`;
  }

  // How much a reading can be trusted, by provenance and age. Returns a factor 0..1.
  function freshnessFactor(provenance, asOf, now) {
    const F = CFG.freshness;
    if (provenance === 'live') return F.live;
    if (provenance === 'simulated') return F.simulated;
    if (provenance === 'stale') return F.stale;
    if (provenance === 'manual') {
      const m = minutesAgo(asOf, now);
      if (m == null) return F.manualOlder;
      return m < 1440 ? F.manualUnder24h : m < 4320 ? F.manualUnder72h : F.manualOlder;
    }
    return 0;
  }

  function toolStatus(p, wl) {
    if (!wl.needsAgent) return 'not-needed';
    if (p.id !== 'chatgpt' && p.id !== 'claude') return 'unverified'; // only Codex and Claude Code can be detected
    if (p.connection.state === 'simulated') return 'detected';
    return ['live', 'stale'].includes(p.connection.state) ? 'detected' : 'not-detected';
  }

  // Whether running past the allowance would spill into paid extra usage: 'yes', 'no' or 'unknown'.
  function extraUsagePath(p) {
    const v = (p.credits && p.credits.value) || '';
    if (p.id === 'claude') return CFG.claudeExtraUsageEnabled == null ? 'unknown' : CFG.claudeExtraUsageEnabled ? 'yes' : 'no';
    if (/unlimited/i.test(v)) return 'yes';
    const n = v.match(/\$?(\d+(?:\.\d+)?)\s*(credits|prepaid)/i);
    return n && Number(n[1]) > 0 ? 'yes' : 'no';
  }

  function drawFor(p, windowId, wl, size) {
    const d = CFG.expectedDraw[p.id] && CFG.expectedDraw[p.id][windowId];
    if (!d || typeof d[size.id] !== 'number') return null;
    return Math.round(d[size.id] * (CFG.drawFactor[wl.id] ?? 1) * 10) / 10;
  }

  function capacityOf(p, wl, size, now) {
    const rows = ['session', 'weekly'].map((id) => {
      const w = p.windows.find((x) => x.id === id);
      if (!w) return null;
      const draw = drawFor(p, id, wl, size);
      const has = typeof w.usedPercent === 'number';
      const left = has ? Math.max(0, 100 - w.usedPercent) : null;
      const resetMs = w.resetsAt ? Date.parse(w.resetsAt) - now : null;
      const length = (w.windowMinutes || (id === 'session' ? 300 : 10080)) * 60000;
      // Share of the window still to wait before it refills: 0 = resetting now, 1 = just reset.
      const refill = resetMs == null || resetMs < 0 ? 1 : Math.min(1, resetMs / length);
      return { id, w, draw, left, refill, minutesToReset: resetMs == null ? null : Math.max(0, Math.round(resetMs / 60000)) };
    }).filter(Boolean);
    const known = rows.filter((r) => r.left != null && r.draw != null);
    const order = ['live', 'simulated', 'manual', 'stale', 'unavailable'];
    const readings = rows.filter((r) => r.left != null);
    const provenance = readings.length ? readings.map((r) => r.w.provenance).sort((a, b) => order.indexOf(b) - order.indexOf(a))[0] : 'unavailable';
    const asOf = readings.map((r) => r.w.asOf).filter(Boolean).sort()[0] || null;
    const f = freshnessFactor(provenance, asOf, now);
    const short = known.filter((r) => r.left < r.draw).sort((a, b) => a.left / a.draw - b.left / b.draw)[0] || null;
    const tight = !short && known.some((r) => r.left < r.draw * CFG.tightMultiple);
    const capRaw = known.length ? Math.min(...known.map((r) => Math.min(1, r.left / (r.draw * CFG.comfortMultiple)))) * 100 : null;
    const ocRaw = known.length ? Math.max(...known.map((r) => Math.min(1, r.draw / Math.max(r.left, 0.1)) * r.refill)) : null;
    const U = CFG.unknownScore;
    const blend = (raw) => (raw == null ? U : raw * f + U * (1 - f));
    const get = (id) => rows.find((r) => r.id === id);
    return {
      rows, known, provenance, asOf, factor: f, short,
      verdict: !known.length ? 'unknown' : short ? 'short' : tight ? 'tight' : 'enough',
      capacityScore: Math.round(blend(capRaw)),
      opportunityScore: Math.round(blend(ocRaw == null ? null : 100 * (1 - ocRaw))),
      opportunityRaw: ocRaw,
      sessionLeft: get('session') && get('session').left != null ? Math.round(get('session').left) : null,
      weeklyLeft: get('weekly') && get('weekly').left != null ? Math.round(get('weekly').left) : null,
      hasSession: !!get('session'),
      draw: { session: get('session') ? get('session').draw : null, weekly: get('weekly') ? get('weekly').draw : null }
    };
  }

  function capacityText(c) {
    const parts = [];
    if (c.hasSession) parts.push(c.sessionLeft == null ? 'session unknown' : `session ${c.sessionLeft}% left`);
    parts.push(c.weeklyLeft == null ? 'weekly unknown' : `weekly ${c.weeklyLeft}% left`);
    return parts.join(', ');
  }

  function drawText(p, c) {
    const parts = c.rows.filter((r) => r.draw != null).map((r) => `~${r.draw}% of its ${r.id === 'session' ? '5-hour session' : 'weekly allowance'}`);
    return parts.length ? `This job should use ${parts.join(' and ')}` : 'Expected use unknown';
  }

  function opportunityText(c) {
    if (c.opportunityRaw == null) return 'opportunity cost unknown';
    const level = c.opportunityRaw < 0.05 ? 'low' : c.opportunityRaw < 0.2 ? 'moderate' : 'high';
    const soon = c.known.filter((r) => r.minutesToReset != null && r.refill < 0.25).sort((a, b) => a.minutesToReset - b.minutesToReset)[0];
    return `opportunity cost is ${level}${soon && level !== 'high' ? ` (${soon.id === 'session' ? 'session' : 'weekly allowance'} refills in ${until(new Date(Date.now() + soon.minutesToReset * 60000).toISOString(), Date.now())})` : ''}`;
  }

  function freshnessText(c, now) {
    switch (c.provenance) {
      case 'live': return 'Live data.';
      case 'simulated': return 'Sample data.';
      case 'manual': return `Manual entry from ${agoText(minutesAgo(c.asOf, now))}${c.factor < 0.9 ? ', so it counts for less' : ''}.`;
      case 'stale': return `Data is stale (last reading ${agoText(minutesAgo(c.asOf, now))}), so it counts for less.`;
      default: return 'No usable reading, so capacity is treated as uncertain.';
    }
  }

  function evaluate(p, wl, size, codingPick, now) {
    let fit = wl.fit[p.id] ?? CFG.providerFit[p.id] ?? 50;
    const notes = [];
    if (wl.independentOf && codingPick === p.id) {
      fit -= CFG.reviewerSelfPenalty;
      notes.push('recommended for writing the code, so it is ranked lower as its own reviewer');
    }
    const tool = toolStatus(p, wl);
    const fitAdj = fit - (CFG.toolPenalty[tool] || 0);
    if (tool === 'not-detected') notes.push(`${toolsOf(p).agent} not detected`);
    if (tool === 'unverified') notes.push(`${toolsOf(p).agent} is not verified by this dashboard`);
    const cap = capacityOf(p, wl, size, now);
    const path = extraUsagePath(p);
    let extraCharges = 'none';
    if (cap.verdict === 'short') extraCharges = path === 'yes' ? 'likely' : path === 'unknown' ? 'unknown' : 'none';
    else if (cap.verdict === 'tight' && path !== 'no') extraCharges = path === 'yes' ? 'possible' : 'unknown';
    const outage = p.availability.indicator === 'outage';
    const degraded = p.availability.indicator === 'degraded';
    let blockReason = null;
    if (outage) blockReason = `${p.name} reports an outage`;
    else if (cap.short && !(CFG.allowExtraUsage && path === 'yes')) {
      const r = cap.short;
      const reset = r.minutesToReset != null ? `, resets in ${until(r.w.resetsAt, now)}` : '';
      blockReason = `${p.name} has ${Math.round(r.left)}% of its ${r.id === 'session' ? '5-hour session' : 'weekly allowance'} left but a ${size.noun} needs ~${r.draw}%${reset}`;
      if (path === 'yes') blockReason += ' (paid extra usage is available but not allowed in settings)';
    } else if (fitAdj < CFG.fitFloor) blockReason = `${p.name} is not well suited (fit ${fitAdj}/100)`;
    if (cap.short && CFG.allowExtraUsage && path === 'yes') notes.push('would likely use paid extra usage');
    const W = CFG.weights[size.id];
    const score = W.fit * fitAdj + W.capacity * cap.capacityScore + W.opportunity * cap.opportunityScore
      - (degraded ? 10 : 0) - (extraCharges === 'likely' ? CFG.extraUsagePenalty : 0);
    if (degraded) notes.push('service degraded');
    return { p, fit: fitAdj, tool, cap, extraCharges, score, eligible: !blockReason, blockReason, notes };
  }

  function confidenceOf(best, second) {
    if (best.cap.provenance === 'stale' || best.cap.provenance === 'unavailable') return 'low';
    const margin = second ? best.score - second.score : 99;
    if (best.cap.provenance === 'manual' || margin < 4 || best.cap.verdict !== 'enough' || best.extraCharges !== 'none') return 'medium';
    return 'high';
  }

  function decide(wl, size, providers, codingPick, now) {
    const evals = providers.map((p) => evaluate(p, wl, size, codingPick, now));
    const eligible = evals.filter((e) => e.eligible).sort((a, b) => b.score - a.score);
    const topFit = [...evals].sort((a, b) => b.fit - a.fit)[0];
    const factors = evals.map((e) => ({
      providerId: e.p.id,
      suitability: Math.round(e.fit),
      sessionLeft: e.cap.sessionLeft,
      weeklyLeft: e.cap.weeklyLeft,
      expectedDraw: e.cap.draw,
      allowance: e.cap.verdict,
      capacityScore: e.cap.capacityScore,
      opportunityScore: e.cap.opportunityScore,
      extraCharges: e.extraCharges,
      freshness: e.cap.provenance,
      toolStatus: e.tool,
      eligible: e.eligible,
      score: e.eligible ? Math.round(e.score) : null,
      note: [e.blockReason, ...e.notes].filter(Boolean).join('; ')
    }));
    const base = { workload: wl.id, label: wl.label, size: size.id, factors };
    const waitingFor = (exclude) => evals.filter((e) => e !== exclude && !e.eligible && e.cap.short && e.p.availability.indicator !== 'outage' && e.fit >= CFG.fitFloor)
      .sort((a, b) => (a.cap.short.minutesToReset ?? 1e9) - (b.cap.short.minutesToReset ?? 1e9) || b.fit - a.fit)[0];
    if (!eligible.length) {
      const waiting = waitingFor(null);
      return {
        ...base, providerId: null, basis: 'unavailable', confidence: 'low',
        reason: `No provider is suitable with enough allowance for a ${size.noun} right now. ` + evals.map((e) => e.blockReason || `${e.p.name}: ${capacityText(e.cap)}`).join('; ') + '.',
        alternativeProviderId: waiting ? waiting.p.id : null,
        alternativeReason: waiting
          ? `${waiting.p.name} is the first to refill${waiting.cap.short.minutesToReset != null ? `, in ${until(waiting.cap.short.w.resetsAt, now)}` : ''}. Or split the work into smaller jobs.`
          : 'Wait for the next reset, or split the work into smaller jobs.'
      };
    }
    const best = eligible[0];
    const fitWord = (f) => (f >= 85 ? 'a strong fit' : f >= 70 ? 'a good fit' : 'an acceptable fit');
    const toolName = wl.tool && wl.tool !== 'agent' ? toolsOf(best.p)[wl.tool] : null;
    const why = [];
    why.push(`${best.p.name} is ${best.fit >= topFit.fit ? 'the best fit' : fitWord(best.fit)} for ${wl.phrase} (fit ${Math.round(best.fit)}/100${toolName ? `, using ${toolName}` : ''}).`);
    if (best.tool === 'detected') why.push(`${toolsOf(best.p).agent} is detected on this PC.`);
    if (best.tool === 'unverified') why.push(`${toolsOf(best.p).agent} can't be checked by this dashboard, so make sure it is installed.`);
    why.push(`${drawText(best.p, best.cap)} (${capacityText(best.cap)}), so ${opportunityText(best.cap)}.`);
    why.push(freshnessText(best.cap, now));
    if (best.extraCharges === 'likely') why.push('This job will probably overrun the allowance and use paid extra usage, which you have allowed in settings.');
    if (best.extraCharges === 'possible') why.push('It is close enough to the limit that it might spill into paid extra usage.');
    for (const e of evals) {
      if (e === best || e.fit < best.fit) continue;
      if (!e.eligible) why.push(`${e.p.name} ${e.fit > best.fit ? 'fits better' : 'fits equally well'} but is skipped: ${e.blockReason}.`);
      else why.push(`${e.p.name} fits ${e.fit > best.fit ? 'a little better' : 'equally well'}, but using it now costs more of its remaining allowance: ${opportunityText(e.cap)}.`);
    }
    if (wl.independentOf && codingPick === best.p.id) {
      const indep = eligible.find((e) => e.p.id !== best.p.id);
      why.push(`${best.p.name} is also the pick for writing the code, so this is not a fully independent review: the other providers are blocked or less suited right now.${indep ? ` For a truly independent check, use ${indep.p.name} (below).` : ' Review its changes with extra care, or wait for another provider\'s reset.'}`);
    }
    let altId = null, altReason;
    const alt = eligible[1];
    if (alt) {
      altId = alt.p.id;
      altReason = `${alt.p.name}: fit ${Math.round(alt.fit)}/100. ${drawText(alt.p, alt.cap)} (${capacityText(alt.cap)}). ${freshnessText(alt.cap, now)}`;
    } else {
      const waiting = waitingFor(best);
      if (waiting) {
        altId = waiting.p.id;
        const r = waiting.cap.short;
        altReason = `${waiting.p.name} once its ${r.id === 'session' ? '5-hour session' : 'weekly allowance'} resets${r.minutesToReset != null ? ` in ${until(r.w.resetsAt, now)}` : ''} (fit ${Math.round(waiting.fit)}/100). No other provider is suitable with enough allowance right now.`;
      } else {
        altReason = `No other provider is suitable with enough allowance: ${evals.filter((e) => e !== best).map((e) => e.blockReason || e.notes.join('; ') || e.p.name).join('; ')}.`;
      }
    }
    return {
      ...base,
      providerId: best.p.id,
      basis: best.cap.provenance,
      confidence: confidenceOf(best, alt),
      reason: why.join(' '),
      alternativeProviderId: altId,
      alternativeReason: altReason
    };
  }

  // Routes every workload for one job size (default: normal).
  function route(providers, now, sizeId) {
    now = now || Date.now();
    const size = SIZES[sizeId] || SIZES.normal;
    const out = [];
    let codingPick = null;
    for (const wl of WORKLOADS) {
      const rec = decide(wl, size, providers, codingPick, now);
      if (wl.id === 'agentic-coding') codingPick = rec.providerId;
      out.push(rec);
    }
    return out;
  }

  return { route, configure, getConfig, DEFAULTS, WORKLOADS, SIZES, TOOLS, toolsOf };
});
