'use strict';
// Provider availability from public status pages (Statuspage JSON format).
// Plain unauthenticated GETs: no cookies, no credentials, nothing about you is sent.
const INDICATORS = { none: 'operational', minor: 'degraded', major: 'outage', critical: 'outage', maintenance: 'degraded' };

async function fetchStatus(url, timeoutMs = 10000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { accept: 'application/json' }, credentials: 'omit' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    const s = body.status || {};
    return {
      indicator: INDICATORS[s.indicator] || 'unknown',
      description: s.description || 'No description',
      provenance: 'live',
      asOf: new Date().toISOString()
    };
  } catch (e) {
    return {
      indicator: 'unknown',
      description: `Status page unreachable (${e.name === 'AbortError' ? 'timeout' : e.message})`,
      provenance: 'unavailable',
      asOf: new Date().toISOString()
    };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { fetchStatus };
