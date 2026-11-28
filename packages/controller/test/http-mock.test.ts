import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HTTP_MOCK_DIR } from '../src/render';

const demoStubs = path.resolve(HTTP_MOCK_DIR, '../../examples/demo-shop/mocks/payments');
const port = 18_000 + Math.floor(Math.random() * 2_000);
const base = `http://127.0.0.1:${port}`;
let server: ChildProcess;

async function charge(card: string) {
  const res = await fetch(`${base}/charge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ amount_cents: 129900, currency: 'INR', card }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, string> };
}

beforeAll(async () => {
  server = spawn(process.execPath, [path.join(HTTP_MOCK_DIR, 'server.mjs')], {
    env: { ...process.env, STUBS_DIR: demoStubs, PORT: String(port) },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) {
    if (await fetch(`${base}/__admin/health`).then((r) => r.ok, () => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('mock server did not start');
});

afterAll(() => {
  server?.kill();
});

describe('http-mock with the demo-shop payment stubs', () => {
  it('approves ordinary cards with a templated charge id', async () => {
    const { status, body } = await charge('4242424242424242');
    expect(status).toBe(200);
    expect(body.status).toBe('succeeded');
    expect(body.id).toMatch(/^ch_mock_[A-Za-z0-9]{14}$/);
    expect(body.amount_cents).toBe('129900');
    expect(body.currency).toBe('INR');
  });

  it('lets a higher-priority stub decline specific cards', async () => {
    expect(await charge('4000000000000002')).toEqual({ status: 402, body: { error: 'card_declined' } });
    expect(await charge('4000000000009995')).toEqual({ status: 402, body: { error: 'insufficient_funds' } });
  });

  it('delays responses when a stub asks for it', async () => {
    const started = Date.now();
    expect(await charge('4000000000000119')).toEqual({ status: 503, body: { error: 'provider_unavailable' } });
    expect(Date.now() - started).toBeGreaterThanOrEqual(1400);
  });

  it('answers unmatched requests with 404 and the stubs that exist for the path', async () => {
    const res = await fetch(`${base}/charge`);
    expect(res.status).toBe(404);
    expect(((await res.json()) as { stubs_for_this_path: string[] }).stubs_for_this_path).toHaveLength(4);
  });

  it('records every request in a WireMock-shaped journal, newest first', async () => {
    const { requests } = (await (await fetch(`${base}/__admin/requests`)).json()) as {
      requests: { request: { method: string; url: string }; responseDefinition: { status: number }; stubMapping: { name: string } | null }[];
    };
    expect(requests[0]).toMatchObject({ request: { method: 'GET', url: '/charge' }, responseDefinition: { status: 404 }, stubMapping: null });
    expect(requests[1]).toMatchObject({ responseDefinition: { status: 503 }, stubMapping: { name: 'provider down' } });
    expect(requests.at(-1)).toMatchObject({ stubMapping: { name: 'charge succeeds' } });
  });

  it('lists the loaded stubs', async () => {
    const body = (await (await fetch(`${base}/__admin/mappings`)).json()) as { meta: { total: number }; problems: string[] };
    expect(body.meta.total).toBe(4);
    expect(body.problems).toEqual([]);
  });
});

describe('http-mock matching rules', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sbx-stubs-'));
  const mockPort = port + 1;
  const mockBase = `http://127.0.0.1:${mockPort}`;
  let mock: ChildProcess;

  beforeAll(async () => {
    writeFileSync(
      path.join(dir, 'all.json'),
      JSON.stringify({
        mappings: [
          {
            name: 'search',
            request: { method: 'GET', urlPathPattern: '/users/[0-9]+', queryParameters: { full: { equalTo: 'yes' } } },
            response: { status: 200, body: 'user {{request.path}}', transformers: ['response-template'] },
          },
          {
            name: 'json subset',
            request: {
              method: 'POST',
              url: '/events',
              headers: { 'X-Api-Key': { matches: 'test_.*' } },
              bodyPatterns: [{ equalToJson: { type: 'signup' }, ignoreExtraElements: true }],
            },
            response: { status: 202, headers: { 'X-Mock': 'yes' } },
          },
        ],
      }),
    );
    writeFileSync(path.join(dir, 'broken.json'), '{ not json');
    mock = spawn(process.execPath, [path.join(HTTP_MOCK_DIR, 'server.mjs')], {
      env: { ...process.env, STUBS_DIR: dir, PORT: String(mockPort) },
      stdio: 'ignore',
    });
    for (let i = 0; i < 50; i++) {
      if (await fetch(`${mockBase}/__admin/health`).then((r) => r.ok, () => false)) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('mock server did not start');
  });

  afterAll(() => {
    mock?.kill();
    rmSync(dir, { recursive: true, force: true });
  });

  it('matches path patterns and query parameters, and templates the body', async () => {
    const hit = await fetch(`${mockBase}/users/42?full=yes`);
    expect(await hit.text()).toBe('user /users/42');
    expect((await fetch(`${mockBase}/users/42?full=no`)).status).toBe(404);
  });

  it('matches headers and JSON subsets', async () => {
    const send = (key: string, body: object) =>
      fetch(`${mockBase}/events`, { method: 'POST', headers: { 'X-Api-Key': key }, body: JSON.stringify(body) });
    const ok = await send('test_123', { type: 'signup', user: 7 });
    expect(ok.status).toBe(202);
    expect(ok.headers.get('x-mock')).toBe('yes');
    expect((await send('live_123', { type: 'signup' })).status).toBe(404);
    expect((await send('test_123', { type: 'login' })).status).toBe(404);
  });

  it('reports broken stub files instead of crashing', async () => {
    const body = (await (await fetch(`${mockBase}/__admin/health`)).json()) as { stubs: number; problems: string[] };
    expect(body.stubs).toBe(2);
    expect(body.problems).toEqual([expect.stringMatching(/^broken\.json: not valid JSON/)]);
  });
});
