import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const TEST_PORT = Number(process.env.SBX_TEST_PORT ?? 7011);
export const TEST_URL = `http://127.0.0.1:${TEST_PORT}`;
export const TEST_STATE_DIR = path.join(repoRoot, '.sbx', 'integration');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function docker(args: string[], timeoutMs = 120_000): Promise<string> {
  const { stdout, stderr } = await execFileAsync('docker', args, {
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  return `${stdout}${stderr}`;
}

export function lines(output: string): string[] {
  return output
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

/** Requests a sandbox URL through Traefik on 127.0.0.1 with the right Host header. */
export function sandboxFetch(
  host: string,
  urlPath: string,
  init: { method?: string; body?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: 80,
        path: urlPath,
        method: init.method ?? 'GET',
        headers: {
          Host: host,
          ...(init.body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(init.body) } : {}),
          ...init.headers,
        },
        timeout: 15_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('timeout', () => req.destroy(new Error(`timeout talking to ${host}${urlPath}`)));
    req.on('error', reject);
    if (init.body) req.write(init.body);
    req.end();
  });
}

export async function sandboxJson<T>(host: string, urlPath: string, init?: Parameters<typeof sandboxFetch>[2]): Promise<T> {
  const res = await sandboxFetch(host, urlPath, init);
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`${init?.method ?? 'GET'} http://${host}${urlPath} -> ${res.status}: ${res.body.slice(0, 300)}`);
  }
  return JSON.parse(res.body) as T;
}

async function api<T>(method: string, apiPath: string, body?: unknown): Promise<T> {
  const res = await fetch(`${TEST_URL}${apiPath}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${method} ${apiPath} -> ${res.status}: ${text.slice(0, 400)}`);
  }
  return text ? (JSON.parse(text) as T) : (undefined as T);
}

export interface TestSandbox {
  name: string;
  host: string;
  mailHost: string;
  branch: string | null;
  commit: string | null;
  worktree: string | null;
}

/** Creates a sandbox and waits until it is ready (or throws with the failure event). */
export async function createSandbox(opts: {
  name: string;
  ttl?: string;
  branch?: string;
}): Promise<TestSandbox> {
  const label = opts.branch ? `${opts.name} from ${opts.branch}` : opts.name;
  console.log(`creating sandbox ${label}…`);
  const started = Date.now();
  // 202 + event polling: clearer progress than ?wait=true, which stays silent for minutes.
  await api('POST', '/sandboxes', {
    name: opts.name,
    ttl: opts.ttl ?? '30m',
    branch: opts.branch,
  });

  let after = 0;
  const deadline = Date.now() + 8 * 60_000;
  for (;;) {
    const events = await api<{ id: number; type: string; message: string }[]>(
      'GET',
      `/sandboxes/${encodeURIComponent(opts.name)}/events?after=${after}`,
    );
    for (const event of events) {
      after = event.id;
      console.log(`  [${opts.name} +${Math.round((Date.now() - started) / 1000)}s] ${event.type}: ${event.message}`);
      if (event.type === 'ready') {
        const record = await api<{
          name: string;
          branch: string | null;
          commit: string | null;
          worktree: string | null;
          status: string;
          error: string | null;
        }>('GET', `/sandboxes/${encodeURIComponent(opts.name)}`);
        return {
          name: record.name,
          host: `${record.name}.localhost`,
          mailHost: `mail.${record.name}.localhost`,
          branch: record.branch,
          commit: record.commit,
          worktree: record.worktree,
        };
      }
      if (event.type === 'failed' || event.type === 'interrupted') {
        throw new Error(`sandbox '${opts.name}' failed: ${event.message}`);
      }
    }
    if (Date.now() > deadline) throw new Error(`timed out creating sandbox '${opts.name}'`);
    await sleep(1000);
  }
}

export async function destroySandbox(name: string): Promise<void> {
  try {
    await api('DELETE', `/sandboxes/${encodeURIComponent(name)}?wait=true`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!/does not exist|not_found|404/.test(message)) throw err;
  }
}

export async function resetSandbox(name: string): Promise<void> {
  await api('POST', `/sandboxes/${encodeURIComponent(name)}/reset?wait=true`);
}

export async function labeledLeftovers(name: string): Promise<{ containers: string[]; networks: string[]; volumes: string[] }> {
  const filter = `label=sbx.name=${name}`;
  const [containers, networks, volumes] = await Promise.all([
    docker(['ps', '-aq', '--filter', filter]),
    docker(['network', 'ls', '-q', '--filter', filter]),
    docker(['volume', 'ls', '-q', '--filter', filter]),
  ]);
  return { containers: lines(containers), networks: lines(networks), volumes: lines(volumes) };
}

/** Runs a command inside a running compose service of a sandbox. */
export async function execIn(
  name: string,
  service: string,
  command: string[],
): Promise<{ code: number; output: string }> {
  const ids = lines(
    await docker([
      'ps',
      '-q',
      '--filter',
      `label=com.docker.compose.project=sbx-${name}`,
      '--filter',
      `label=com.docker.compose.service=${service}`,
      '--filter',
      'label=com.docker.compose.oneoff=False',
    ]),
  );
  if (ids.length === 0) throw new Error(`no running '${service}' container in ${name}`);
  try {
    const output = await docker(['exec', ids[0]!, ...command], 60_000);
    return { code: 0, output };
  } catch (err) {
    const failure = err as {
      code?: number | string;
      status?: number;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    const code = typeof failure.status === 'number' ? failure.status : typeof failure.code === 'number' ? failure.code : 1;
    return {
      code,
      output: `${failure.stdout ?? ''}${failure.stderr ?? failure.message ?? ''}`,
    };
  }
}

export async function placeOrder(
  host: string,
  order: { product_id: number; email: string; card?: string; quantity?: number },
): Promise<Record<string, unknown>> {
  return sandboxJson(host, '/orders', {
    method: 'POST',
    body: JSON.stringify({
      product_id: order.product_id,
      email: order.email,
      quantity: order.quantity ?? 1,
      card: order.card ?? '4242424242424242',
    }),
  });
}

export async function listOrders(host: string): Promise<unknown[]> {
  return sandboxJson(host, '/orders');
}

export async function listProducts(host: string): Promise<unknown[]> {
  return sandboxJson(host, '/products');
}

/** Mailpit's captured messages for one sandbox. */
export async function listMails(mailHost: string): Promise<{ total: number; subjects: string[] }> {
  const data = await sandboxJson<{ total: number; messages: { Subject: string }[] }>(mailHost, '/api/v1/messages?limit=50');
  return { total: data.total, subjects: (data.messages ?? []).map((m) => m.Subject) };
}

export async function waitUntil(
  label: string,
  check: () => Promise<boolean>,
  timeoutMs = 3 * 60_000,
  everyMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${label}`);
    await sleep(everyMs);
  }
}

let controller: ChildProcess | null = null;

async function traefikUp(): Promise<boolean> {
  try {
    const ids = lines(await docker(['ps', '-q', '--filter', 'label=sbx.role=platform', '--filter', 'label=com.docker.compose.service=traefik']));
    return ids.length > 0;
  } catch {
    return false;
  }
}

/** Starts an isolated controller for the proof suite. */
export async function startTestController(): Promise<void> {
  if (!(await traefikUp())) {
    throw new Error('Traefik is not running; from the repo root run: docker compose -f platform/docker-compose.yml up -d');
  }
  rmSync(TEST_STATE_DIR, { recursive: true, force: true });
  mkdirSync(TEST_STATE_DIR, { recursive: true });

  const tsxCli = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  controller = spawn(
    process.execPath,
    [tsxCli, path.join(repoRoot, 'packages', 'controller', 'src', 'server.ts')],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        SBX_PORT: String(TEST_PORT),
        SBX_STATE_DIR: TEST_STATE_DIR,
        SBX_IDLE_STOP: '0',
        SBX_MAX_RUNNING: '4',
        SBX_REAPER_MS: '5000',
        SBX_MIN_DISK_GB: '0.5',
        SBX_MIN_MEMORY_MB: '128',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );

  let output = '';
  controller.stdout?.on('data', (chunk) => {
    output += String(chunk);
  });
  controller.stderr?.on('data', (chunk) => {
    output += String(chunk);
  });
  controller.on('exit', (code) => {
    if (controller) {
      controller = null;
      if (code && code !== 0) {
        console.error(`test controller exited early (${code}):\n${output.slice(-1500)}`);
      }
    }
  });

  await waitUntil(
    'test controller health',
    async () => {
      try {
        const res = await fetch(`${TEST_URL}/health`);
        if (!res.ok) return false;
        const body = (await res.json()) as { docker?: boolean; traefik?: boolean };
        return Boolean(body.docker && body.traefik);
      } catch {
        return false;
      }
    },
    60_000,
    500,
  );
}

async function removeStateDir(): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      rmSync(TEST_STATE_DIR, { recursive: true, force: true });
      return;
    } catch (err) {
      // Windows keeps SQLite WAL files locked briefly after the controller exits.
      if ((err as NodeJS.ErrnoException).code !== 'EBUSY' && (err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
      await sleep(500);
    }
  }
  // Best-effort: leftover integration state is gitignored.
  rmSync(TEST_STATE_DIR, { recursive: true, force: true });
}

export async function stopTestController(): Promise<void> {
  const child = controller;
  controller = null;
  if (child && child.exitCode === null) {
    await new Promise<void>((resolve) => {
      const done = () => resolve();
      child.once('exit', done);
      child.kill();
      setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGKILL');
        done();
      }, 10_000);
    });
    await sleep(500);
  }
  await removeStateDir();
}

export function worktreePath(name: string): string {
  return path.join(TEST_STATE_DIR, 'worktrees', name);
}

export function worktreeExists(name: string): boolean {
  return existsSync(worktreePath(name));
}
