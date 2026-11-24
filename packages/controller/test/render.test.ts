import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { loadSpec, parseSpec, type LoadedSpec } from '@sbx/shared';
import { renderSandbox, RenderError } from '../src/render';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const demo = loadSpec(path.join(repoRoot, 'examples/demo-shop/sandbox.yaml'));

type Service = {
  image: string;
  build?: { context: string; dockerfile: string };
  command?: string[];
  environment: Record<string, string>;
  healthcheck?: { test: string[] };
  depends_on?: Record<string, { condition: string }>;
  networks: string[];
  volumes?: string[];
  labels: Record<string, string>;
  mem_limit: string;
};

const services = (r: ReturnType<typeof renderSandbox>) => r.compose.services as Record<string, Service>;

function inline(text: string): LoadedSpec {
  return { spec: parseSpec(text), file: '/tmp/sandbox.yaml', dir: '/tmp' };
}

describe('rendering demo-shop as sandbox "alpha"', () => {
  const r = renderSandbox(demo, { name: 'alpha' });
  const s = services(r);

  it('names the project and networks after the sandbox', () => {
    expect(r.project).toBe('sbx-alpha');
    expect(r.compose.name).toBe('sbx-alpha');
    expect(r.defaultNetwork).toBe('sbx-alpha_default');
    expect(r.edgeNetwork).toBe('sbx-alpha-edge');
    expect(r.compose.networks).toMatchObject({
      edge: { name: 'sbx-alpha-edge', labels: { 'sbx.role': 'edge', 'sbx.name': 'alpha' } },
    });
  });

  it('builds api and worker from one shared image', () => {
    expect(s.api?.image).toBe('sbx/demo-shop:dev');
    expect(s.worker?.image).toBe('sbx/demo-shop:dev');
    expect(s.api?.build?.context).toBe(path.dirname(demo.file));
    expect(s.db?.image).toBe('postgres:16-alpine');
    expect(s.db?.build).toBeUndefined();
    expect(r.buildServices).toEqual(['api', 'worker']);
  });

  it('routes the primary service and exposed mock through Traefik', () => {
    expect(s.api?.labels['traefik.http.routers.alpha-api.rule']).toBe('Host(`alpha.localhost`)');
    expect(s.api?.labels['traefik.docker.network']).toBe('sbx-alpha-edge');
    expect(s.api?.labels['traefik.http.services.alpha-api.loadbalancer.server.port']).toBe('3000');
    expect(s.mail?.labels['traefik.http.routers.alpha-mail.rule']).toBe('Host(`mail.alpha.localhost`)');
    expect(s.db?.labels['traefik.enable']).toBeUndefined();
    expect(s.worker?.labels['traefik.enable']).toBeUndefined();
    expect(r.urls).toEqual([
      { service: 'api', host: 'alpha.localhost', url: 'http://alpha.localhost', probePath: '/health' },
      { service: 'mail', host: 'mail.alpha.localhost', url: 'http://mail.alpha.localhost', probePath: '/' },
    ]);
  });

  it('keeps private services off the edge network', () => {
    expect(s.api?.networks).toEqual(['default', 'edge']);
    expect(s.mail?.networks).toEqual(['default', 'edge']);
    expect(s.db?.networks).toEqual(['default']);
    expect(s.worker?.networks).toEqual(['default']);
    expect(r.expectedNetworks).toEqual({
      db: ['sbx-alpha_default'],
      api: ['sbx-alpha_default', 'sbx-alpha-edge'],
      worker: ['sbx-alpha_default'],
      mail: ['sbx-alpha_default', 'sbx-alpha-edge'],
      'sbx-data-api': ['sbx-alpha_default'],
    });
  });

  it('runs data steps in a single-network copy of the service', () => {
    const runner = s['sbx-data-api'] as Service & { profiles?: string[] };
    expect(r.dataRunners).toEqual({ api: 'sbx-data-api' });
    expect(runner.image).toBe('sbx/demo-shop:dev');
    expect(runner.environment).toEqual(s.api?.environment);
    expect(runner.networks).toEqual(['default']);
    expect(runner.profiles).toEqual(['data']);
    expect(runner.build).toBeUndefined();
    expect(runner.healthcheck).toBeUndefined();
    expect(runner.depends_on).toBeUndefined();
    expect(runner.labels).toMatchObject({ 'sbx.name': 'alpha', 'sbx.role': 'data' });
    expect(runner.labels['traefik.enable']).toBeUndefined();
    expect(r.startWaves.flat()).not.toContain('sbx-data-api');
  });

  it('tags every service for cleanup', () => {
    for (const svc of Object.values(s)) {
      expect(svc.labels['sbx.managed']).toBe('true');
      expect(svc.labels['sbx.name']).toBe('alpha');
    }
    expect(s.mail?.labels['sbx.mock']).toBe('mailpit');
  });

  it('injects the sandbox identity into the environment', () => {
    expect(s.api?.environment).toMatchObject({ SANDBOX_NAME: 'alpha', GIT_BRANCH: 'local', GIT_SHA: 'unknown' });
    expect(s.worker?.environment.SMTP_PORT).toBe('1025');
  });

  it('maps healthchecks and start-up order', () => {
    expect(s.api?.healthcheck?.test).toEqual(['CMD', 'wget', '-qO-', 'http://localhost:3000/health']);
    expect(s.db?.healthcheck?.test).toEqual(['CMD', 'pg_isready', '-U', 'app', '-d', 'app']);
    expect(s.api?.depends_on).toEqual({ db: { condition: 'service_healthy' } });
    expect(s.worker?.depends_on).toEqual({
      api: { condition: 'service_healthy' },
      mail: { condition: 'service_started' },
    });
  });

  it('applies memory caps and named volumes', () => {
    expect(s.db?.mem_limit).toBe('256m');
    expect(s.mail?.mem_limit).toBe('64m');
    expect(s.db?.volumes).toEqual(['db-data:/var/lib/postgresql/data']);
    expect(r.compose.volumes).toMatchObject({ 'db-data': { labels: { 'sbx.name': 'alpha' } } });
  });

  it('produces YAML that parses back to the same compose file', () => {
    expect(r.yaml.startsWith('# Generated by the sbx controller')).toBe(true);
    expect(parse(r.yaml)).toEqual(r.compose);
  });

  it('starts services in dependency waves', () => {
    expect(r.startWaves).toEqual([['db', 'mail'], ['api'], ['worker']]);
  });

  it('gives different sandboxes different names everywhere', () => {
    const beta = services(renderSandbox(demo, { name: 'beta' }));
    expect(beta.api?.labels['traefik.http.routers.beta-api.rule']).toBe('Host(`beta.localhost`)');
    expect(beta.api?.labels['traefik.http.routers.alpha-api.rule']).toBeUndefined();
  });
});

describe('rendering edge cases', () => {
  it('escapes $ so compose does not treat it as a variable', () => {
    const r = renderSandbox(
      inline(`
version: 1
name: app
services:
  web:
    image: nginx:alpine
    command: [echo, "$HOME"]
    env:
      PASSWORD: pa$word
`),
      { name: 'x' },
    );
    const web = services(r).web!;
    expect(web.environment.PASSWORD).toBe('pa$$word');
    expect(web.command).toEqual(['echo', '$$HOME']);
  });

  it('has no edge network when nothing is exposed', () => {
    const r = renderSandbox(inline('version: 1\nname: app\nservices:\n  job:\n    image: busybox\n'), { name: 'x' });
    expect(r.edgeNetwork).toBeNull();
    expect(r.urls).toEqual([]);
    expect(Object.keys(r.compose.networks as object)).toEqual(['default']);
  });

  it('gives non-primary exposed services a prefixed host', () => {
    const r = renderSandbox(
      inline('version: 1\nname: app\nservices:\n  web:\n    image: nginx:alpine\n    port: 80\n    expose: true\n'),
      { name: 'x' },
    );
    expect(r.urls[0]?.host).toBe('web.x.localhost');
  });

  it('rejects mock types that are not supported yet', () => {
    const loaded = inline(`
version: 1
name: app
services:
  web:
    image: nginx:alpine
mocks:
  payments:
    type: http-mock
    stubs: ./stubs
`);
    expect(() => renderSandbox(loaded, { name: 'x' })).toThrow(RenderError);
    expect(() => renderSandbox(loaded, { name: 'x' })).toThrow(/type 'http-mock'.*Phase 9/);
  });

  it('rejects services that depend on each other in a loop', () => {
    const loaded = inline(`
version: 1
name: app
services:
  a:
    image: busybox
    depends_on: [b]
  b:
    image: busybox
    depends_on: [a]
`);
    expect(() => renderSandbox(loaded, { name: 'x' })).toThrow(/loop: a, b/);
  });

  it('rejects build mode mount until it is implemented', () => {
    const loaded = inline('version: 1\nname: app\nbuild:\n  mode: mount\nservices:\n  web:\n    image: nginx:alpine\n');
    expect(() => renderSandbox(loaded, { name: 'x' })).toThrow(/mount.*Phase 7/);
  });
});
