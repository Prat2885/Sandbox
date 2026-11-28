// A small stand-in for WireMock: answers HTTP requests from WireMock-format stub files.
// No dependencies, so it runs on a stock node:20-alpine image with this folder mounted.
//
// Supported stub fields (a subset of WireMock's):
//   request:  method, url, urlPath, urlPattern, urlPathPattern, queryParameters, headers, bodyPatterns
//   matchers: equalTo, contains, matches, doesNotMatch, absent, caseInsensitive,
//             equalToJson (+ ignoreExtraElements), matchesJsonPath ("$.a.b" or { expression, <matcher> })
//   response: status, headers, body, jsonBody, fixedDelayMilliseconds,
//             transformers: ["response-template"] with {{randomValue}}, {{jsonPath request.body '$.x'}},
//             {{request.path}}, {{request.method}}, {{now}}
//   priority (lower wins, default 5), name
// Admin API (same paths as WireMock): GET /__admin/health, GET /__admin/mappings,
//   GET|DELETE /__admin/requests

import { randomBytes, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const STUBS_DIR = process.env.STUBS_DIR ?? '/stubs';
const PORT = Number(process.env.PORT ?? 8080);
const MOCK_NAME = process.env.MOCK_NAME ?? 'http-mock';
const JOURNAL_SIZE = 100;
const RELOAD_MS = 1000;

const log = (message, fields = {}) =>
  process.stdout.write(JSON.stringify({ time: new Date().toISOString(), mock: MOCK_NAME, message, ...fields }) + '\n');

// ---------------------------------------------------------------- stubs

let stubs = [];
let problems = [];
let loadedAt = 0;
let fingerprint = '';

function stubFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...stubFiles(full));
    else if (entry.name.endsWith('.json')) files.push(full);
  }
  return files.sort();
}

/** Re-reads the stub folder at most once a second; bind mounts on Windows don't deliver file events. */
function loadStubs() {
  if (Date.now() - loadedAt < RELOAD_MS) return;
  loadedAt = Date.now();
  let files;
  try {
    files = stubFiles(STUBS_DIR);
  } catch (err) {
    stubs = [];
    problems = [`can't read ${STUBS_DIR}: ${err.message}`];
    return;
  }
  const texts = files.map((f) => {
    try {
      return readFileSync(f, 'utf8');
    } catch {
      return '';
    }
  });
  const next = files.map((f, i) => `${f}\n${texts[i]}`).join('\n');
  if (next === fingerprint) return;
  fingerprint = next;

  const loaded = [];
  const found = [];
  files.forEach((file, i) => {
    const rel = path.relative(STUBS_DIR, file);
    let json;
    try {
      json = JSON.parse(texts[i]);
    } catch (err) {
      found.push(`${rel}: not valid JSON (${err.message})`);
      return;
    }
    const list = Array.isArray(json.mappings) ? json.mappings : [json];
    list.forEach((stub, j) => {
      if (!stub || typeof stub.request !== 'object' || typeof stub.response !== 'object') {
        found.push(`${rel}${list.length > 1 ? ` #${j + 1}` : ''}: needs a request and a response`);
        return;
      }
      loaded.push({ ...stub, id: stub.id ?? randomUUID(), file: rel, order: loaded.length });
    });
  });
  // Lower priority wins; among equals the stub loaded last wins, like WireMock's most-recently-added rule.
  loaded.sort((a, b) => (a.priority ?? 5) - (b.priority ?? 5) || b.order - a.order);
  stubs = loaded;
  problems = found;
  log('stubs loaded', { stubs: stubs.length, problems });
}

// ---------------------------------------------------------------- matching

function matchString(matcher, value) {
  if (matcher === undefined || matcher === null) return true;
  if (typeof matcher !== 'object') return value === String(matcher);
  if (matcher.absent !== undefined) return matcher.absent ? value === undefined : value !== undefined;
  if (value === undefined) return false;
  const ci = matcher.caseInsensitive === true;
  const v = ci ? value.toLowerCase() : value;
  const norm = (s) => (ci ? String(s).toLowerCase() : String(s));
  if (matcher.equalTo !== undefined) return v === norm(matcher.equalTo);
  if (matcher.contains !== undefined) return v.includes(norm(matcher.contains));
  if (matcher.matches !== undefined) return new RegExp(`^(?:${matcher.matches})$`, ci ? 'i' : '').test(value);
  if (matcher.doesNotMatch !== undefined) return !new RegExp(`^(?:${matcher.doesNotMatch})$`, ci ? 'i' : '').test(value);
  if (matcher.equalToJson !== undefined || matcher.matchesJsonPath !== undefined) return matchBody(matcher, value);
  return true;
}

/** Evaluates simple JSON paths like $.a.b, $.items[0].id or $['key']. Returns undefined when nothing is there. */
function jsonPath(data, expression) {
  if (typeof expression !== 'string' || !expression.startsWith('$')) throw new Error(`unsupported JSON path '${expression}'`);
  const parts = [...expression.slice(1).matchAll(/\.([A-Za-z_$][\w$-]*)|\[(\d+)\]|\[['"]([^'"]+)['"]\]|(.)/g)];
  let current = data;
  for (const [, key, index, quoted, junk] of parts) {
    if (junk !== undefined) throw new Error(`unsupported JSON path '${expression}' (filters like [?()] aren't supported)`);
    if (current === null || typeof current !== 'object') return undefined;
    current = current[key ?? quoted ?? Number(index)];
  }
  return current;
}

function jsonContains(expected, actual, ignoreExtra) {
  if (expected === null || typeof expected !== 'object') return expected === actual;
  if (actual === null || typeof actual !== 'object' || Array.isArray(expected) !== Array.isArray(actual)) return false;
  const keys = Object.keys(expected);
  if (!ignoreExtra && Object.keys(actual).length !== keys.length) return false;
  return keys.every((k) => jsonContains(expected[k], actual[k], ignoreExtra));
}

function parseJson(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

function matchBody(pattern, body) {
  if (pattern.equalToJson !== undefined) {
    const actual = parseJson(body);
    if (!actual.ok) return false;
    const expected = typeof pattern.equalToJson === 'string' ? JSON.parse(pattern.equalToJson) : pattern.equalToJson;
    return jsonContains(expected, actual.value, pattern.ignoreExtraElements === true);
  }
  if (pattern.matchesJsonPath !== undefined) {
    const actual = parseJson(body);
    if (!actual.ok) return false;
    const jp = pattern.matchesJsonPath;
    if (typeof jp === 'string') return jsonPath(actual.value, jp) !== undefined;
    const found = jsonPath(actual.value, jp.expression);
    const { expression: _expression, ...matcher } = jp;
    if (Object.keys(matcher).length === 0) return found !== undefined;
    if (found === undefined) return matchString(matcher, undefined);
    return matchString(matcher, typeof found === 'object' ? JSON.stringify(found) : String(found));
  }
  return matchString(pattern, body);
}

function matches(stub, req) {
  const r = stub.request;
  if (r.method && r.method !== 'ANY' && r.method.toUpperCase() !== req.method) return false;
  if (r.url !== undefined && r.url !== req.url) return false;
  if (r.urlPath !== undefined && r.urlPath !== req.path) return false;
  if (r.urlPattern !== undefined && !new RegExp(`^(?:${r.urlPattern})$`).test(req.url)) return false;
  if (r.urlPathPattern !== undefined && !new RegExp(`^(?:${r.urlPathPattern})$`).test(req.path)) return false;
  for (const [name, m] of Object.entries(r.queryParameters ?? {})) {
    if (!matchString(m, req.query.get(name) ?? undefined)) return false;
  }
  for (const [name, m] of Object.entries(r.headers ?? {})) {
    const value = req.headers[name.toLowerCase()];
    if (!matchString(m, Array.isArray(value) ? value.join(',') : value)) return false;
  }
  return (r.bodyPatterns ?? []).every((p) => matchBody(p, req.body));
}

// ---------------------------------------------------------------- responses

const ALPHABETS = {
  ALPHANUMERIC: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
  ALPHABETIC: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ',
  NUMERIC: '0123456789',
  HEXADECIMAL: '0123456789abcdef',
};

function randomValue(args) {
  const type = /type=['"]?(\w+)/.exec(args)?.[1] ?? 'ALPHANUMERIC';
  if (type === 'UUID') return randomUUID();
  const length = Number(/length=(\d+)/.exec(args)?.[1] ?? 16);
  const alphabet = ALPHABETS[type] ?? ALPHABETS.ALPHANUMERIC;
  return [...randomBytes(length)].map((b) => alphabet[b % alphabet.length]).join('');
}

function template(text, req) {
  return text.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (whole, expr) => {
    const [helper, ...rest] = expr.split(/\s+/);
    const args = rest.join(' ');
    if (helper === 'randomValue') return randomValue(args);
    if (helper === 'now') return new Date().toISOString();
    if (helper === 'request.path') return req.path;
    if (helper === 'request.url') return req.url;
    if (helper === 'request.method') return req.method;
    if (helper === 'request.body') return req.body;
    if (helper === 'jsonPath') {
      const pathArg = /['"]([^'"]+)['"]/.exec(args)?.[1];
      const body = parseJson(req.body);
      const value = body.ok && pathArg ? jsonPath(body.value, pathArg) : undefined;
      return value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
    }
    return whole;
  });
}

function templateJson(value, req) {
  if (typeof value === 'string') return template(value, req);
  if (Array.isArray(value)) return value.map((v) => templateJson(v, req));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, templateJson(v, req)]));
  }
  return value;
}

function buildResponse(stub, req) {
  const r = stub.response;
  const templated = (r.transformers ?? []).includes('response-template');
  const headers = { ...(r.headers ?? {}) };
  let body = '';
  if (r.jsonBody !== undefined) {
    body = JSON.stringify(templated ? templateJson(r.jsonBody, req) : r.jsonBody);
    headers['Content-Type'] ??= 'application/json';
  } else if (r.body !== undefined) {
    body = templated ? template(String(r.body), req) : String(r.body);
  }
  return { status: r.status ?? 200, headers, body, delay: Number(r.fixedDelayMilliseconds ?? 0) };
}

// ---------------------------------------------------------------- journal and admin

const journal = [];

function record(req, status, stub) {
  journal.unshift({
    id: randomUUID(),
    request: {
      method: req.method,
      url: req.url,
      body: req.body.length > 2048 ? `${req.body.slice(0, 2048)}…` : req.body,
      loggedDate: Date.now(),
    },
    responseDefinition: { status },
    wasMatched: stub !== null,
    stubMapping: stub ? { id: stub.id, name: stub.name ?? stub.file } : null,
  });
  journal.length = Math.min(journal.length, JOURNAL_SIZE);
}

function admin(req) {
  if (req.path === '/__admin/health') return { status: 200, body: { status: 'healthy', stubs: stubs.length, problems } };
  if (req.path === '/__admin/mappings' && req.method === 'GET') {
    return {
      status: 200,
      body: { mappings: stubs.map(({ order: _order, ...s }) => s), meta: { total: stubs.length }, problems },
    };
  }
  if (req.path === '/__admin/requests' && req.method === 'GET') {
    return { status: 200, body: { requests: journal, meta: { total: journal.length } } };
  }
  if (req.path === '/__admin/requests' && req.method === 'DELETE') {
    journal.length = 0;
    return { status: 200, body: {} };
  }
  return { status: 404, body: { error: `unknown admin endpoint ${req.method} ${req.path}` } };
}

// ---------------------------------------------------------------- server

const server = http.createServer((incoming, res) => {
  const chunks = [];
  incoming.on('data', (c) => chunks.push(c));
  incoming.on('end', async () => {
    const url = new URL(incoming.url ?? '/', 'http://mock');
    const req = {
      method: (incoming.method ?? 'GET').toUpperCase(),
      url: incoming.url ?? '/',
      path: url.pathname,
      query: url.searchParams,
      headers: incoming.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    };
    loadStubs();

    if (req.path.startsWith('/__admin')) {
      const { status, body } = admin(req);
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
      return;
    }

    let stub = null;
    try {
      stub = stubs.find((s) => matches(s, req)) ?? null;
    } catch (err) {
      log('stub error', { error: err.message });
      record(req, 500, null);
      res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: `stub error: ${err.message}` }));
      return;
    }

    if (!stub) {
      const samePath = stubs.filter((s) => [s.request.urlPath, s.request.url].includes(req.path)).map((s) => s.name ?? s.file);
      record(req, 404, null);
      log('no stub matched', { method: req.method, url: req.url });
      res.writeHead(404, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          error: 'no stub matched this request',
          request: { method: req.method, url: req.url },
          stubs_for_this_path: samePath,
        }),
      );
      return;
    }

    const out = buildResponse(stub, req);
    if (out.delay > 0) await new Promise((resolve) => setTimeout(resolve, out.delay));
    record(req, out.status, stub);
    log('matched', { method: req.method, url: req.url, status: out.status, stub: stub.name ?? stub.file });
    res.writeHead(out.status, out.headers).end(out.body);
  });
});

loadStubs();
server.listen(PORT, () => log('listening', { port: PORT, stubs_dir: STUBS_DIR }));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
