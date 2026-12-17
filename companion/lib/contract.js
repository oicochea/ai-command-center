'use strict';
// Validates a snapshot against contracts/snapshot.schema.json (the single source
// of truth). Small built-in validator so the project needs no npm packages.
const fs = require('fs');
const path = require('path');

const SCHEMA = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', '..', 'contracts', 'snapshot.schema.json'), 'utf8')
);

// Keys that must never appear anywhere in a snapshot (security rule of the contract).
const FORBIDDEN_KEY = /token|cookie|secret|password|authorization|api[_-]?key|email|session[_-]?key/i;

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isFinite(v) ? 'number' : 'nan';
  return typeof v;
}

function resolve(node) {
  while (node && node.$ref) {
    const name = node.$ref.replace('#/definitions/', '');
    node = SCHEMA.definitions[name];
  }
  return node;
}

function check(value, node, at, errors) {
  node = resolve(node);
  if (!node) return;
  const t = typeOf(value);
  if (node.type) {
    const allowed = Array.isArray(node.type) ? node.type : [node.type];
    if (!allowed.includes(t)) {
      errors.push(`${at}: expected ${allowed.join('|')}, got ${t}`);
      return;
    }
  }
  if (node.enum && !node.enum.includes(value)) {
    errors.push(`${at}: ${JSON.stringify(value)} is not one of ${JSON.stringify(node.enum)}`);
  }
  if (node.pattern && t === 'string' && !new RegExp(node.pattern).test(value)) {
    errors.push(`${at}: ${JSON.stringify(value)} does not match ${node.pattern}`);
  }
  if (node.format === 'date-time' && t === 'string' && Number.isNaN(Date.parse(value))) {
    errors.push(`${at}: not a date-time`);
  }
  if (t === 'object') {
    for (const key of node.required || []) {
      if (!(key in value)) errors.push(`${at}: missing "${key}"`);
    }
    for (const [key, v] of Object.entries(value)) {
      if (FORBIDDEN_KEY.test(key)) errors.push(`${at}.${key}: forbidden key (credentials/PII never allowed)`);
      const sub = node.properties && node.properties[key];
      if (sub) check(v, sub, `${at}.${key}`, errors);
      else if (node.additionalProperties === false) errors.push(`${at}.${key}: not in contract`);
    }
  }
  if (t === 'array' && node.items) {
    value.forEach((v, i) => check(v, node.items, `${at}[${i}]`, errors));
  }
}

function validateSnapshot(snapshot) {
  const errors = [];
  check(snapshot, SCHEMA, '$', errors);
  return errors;
}

module.exports = { validateSnapshot, SCHEMA_VERSION: SCHEMA.properties.schemaVersion.enum[0] };
