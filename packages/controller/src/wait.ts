import http from 'node:http';
import { compose, docker, lines } from './docker';
import type { SandboxUrl } from './render';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface ContainerState {
  name: string;
  service: string;
  state: string;
  health: string;
}

async function containerStates(project: string, services: string[]): Promise<ContainerState[]> {
  const ids = lines(
    await docker([
      'ps',
      '-aq',
      '--filter',
      `label=com.docker.compose.project=${project}`,
      '--filter',
      'label=com.docker.compose.oneoff=False',
    ]),
  );
  if (ids.length === 0) return [];
  const format =
    '{{.Name}}|{{index .Config.Labels "com.docker.compose.service"}}|{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}';
  return lines(await docker(['inspect', '-f', format, ...ids]))
    .map((line) => {
      const [name = '', service = '', state = '', health = ''] = line.split('|');
      return { name: name.replace(/^\//, ''), service, state, health };
    })
    .filter((c) => services.includes(c.service));
}

const isReady = (c: ContainerState) => c.state === 'running' && (c.health === 'none' || c.health === 'healthy');

export interface WaitHealthyOptions {
  project: string;
  composeFile: string;
  services: string[];
  timeoutMs: number;
  /** Called periodically while waiting, e.g. to repair dropped networks. */
  onStall?: () => Promise<void>;
}

/** Waits until every listed service has a running container that is healthy (or has no healthcheck). */
export async function waitForHealthy(opts: WaitHealthyOptions): Promise<void> {
  const deadline = Date.now() + opts.timeoutMs;
  let lastStall = Date.now();

  for (;;) {
    const states = await containerStates(opts.project, opts.services);

    const crashed = states.find((c) => c.state === 'exited' || c.state === 'dead');
    if (crashed) {
      const logs = await compose(opts.project, opts.composeFile, ['logs', '--tail', '15', crashed.service]).catch(
        () => '',
      );
      throw new Error(`container ${crashed.name} stopped (${crashed.state}). Last log lines:\n${logs.trim()}`);
    }

    const missing = opts.services.filter((s) => !states.some((c) => c.service === s));
    const notReady = states.filter((c) => !isReady(c));
    if (missing.length === 0 && notReady.length === 0) return;

    if (Date.now() > deadline) {
      const waitingOn = [...missing.map((s) => `${s} (no container)`), ...notReady.map((c) => `${c.name} (${c.state}, health ${c.health})`)];
      throw new Error(`timed out waiting for: ${waitingOn.join(', ')}`);
    }

    if (opts.onStall && Date.now() - lastStall > 10_000) {
      lastStall = Date.now();
      await opts.onStall();
    }
    await sleep(2_000);
  }
}

/** Requests a path through Traefik on 127.0.0.1 with the given Host header. Resolves to the status code or 0. */
export function probe(host: string, path: string, port: number): Promise<number> {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers: { Host: host }, timeout: 3_000 }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(0));
    req.end();
  });
}

/** Waits until every URL answers through Traefik with something other than 404 or a 5xx. */
export async function waitForUrls(urls: SandboxUrl[], traefikPort: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const pending = new Map(urls.map((u) => [u.host, u]));

  while (pending.size > 0) {
    for (const [host, url] of pending) {
      const status = await probe(host, url.probePath, traefikPort);
      if (status > 0 && status !== 404 && status < 500) pending.delete(host);
    }
    if (pending.size === 0) return;
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for URLs: ${[...pending.values()].map((u) => u.url + u.probePath).join(', ')}`);
    }
    await sleep(1_000);
  }
}
