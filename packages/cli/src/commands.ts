import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, ApiFailure, ControllerDown, controllerUrl, type Sandbox, type SandboxEvent, type SandboxUrl } from './client';
import { nameFromBranch } from '@sbx/shared';
import {
  eventLine,
  expiresIn,
  formatCount,
  formatDuration,
  formatBytes,
  formatElapsed,
  primaryUrl,
  sourceOf,
  stateHint,
  table,
} from './format';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const CREATE_END = new Set(['ready', 'failed', 'interrupted']);
const DELETE_END = new Set(['deleted', 'failed']);

const out = (text = '') => process.stdout.write(text + '\n');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function printUrls(urls: SandboxUrl[]) {
  const width = Math.max(0, ...urls.map((u) => u.url.length));
  for (const u of urls) out(`  ${u.url.padEnd(width)}  ${u.service}`);
}

/** Leaves the controller working in the background if the user presses Ctrl+C while watching. */
function onInterrupt(message: string) {
  process.once('SIGINT', () => {
    out(`\n${message}`);
    process.exit(130);
  });
}

/** Prints events as they arrive until one of the `end` types shows up, and returns it. */
async function watch(name: string, afterId: number, end: Set<string>, started: number): Promise<SandboxEvent> {
  let after = afterId;
  let misses = 0;
  for (;;) {
    let events: SandboxEvent[];
    try {
      events = await api.events(name, after);
      misses = 0;
    } catch (err) {
      // A single dropped poll (e.g. a reused connection closing) shouldn't abort a long create.
      if (err instanceof ControllerDown && ++misses < 10) {
        await sleep(1000);
        continue;
      }
      throw err;
    }
    for (const event of events) {
      after = event.id;
      const elapsed = `+${formatElapsed(Date.parse(event.at) - started)}`.padStart(9);
      out(eventLine(elapsed, event.type, event.message));
      if (end.has(event.type)) return event;
    }
    await sleep(1000);
  }
}

async function lastEventId(name: string): Promise<number> {
  let after = 0;
  for (;;) {
    const page = await api.events(name, after);
    if (page.length === 0) return after;
    after = page[page.length - 1]!.id;
  }
}

export interface UpOptions {
  spec?: string;
  ttl?: string;
  branch?: string;
  /** Live-code mode regardless of the spec's build.mode. */
  live: boolean;
  detach: boolean;
}

export async function up(givenName: string | undefined, opts: UpOptions): Promise<number> {
  const started = Date.now();
  const name = givenName ?? nameFromBranch(opts.branch!);
  let record;
  try {
    record = await api.create({
      name,
      spec: opts.spec ? path.resolve(opts.spec) : undefined,
      ttl: opts.ttl,
      branch: opts.branch,
      mode: opts.live ? 'mount' : undefined,
    });
  } catch (err) {
    if (err instanceof ApiFailure && err.code === 'exists') {
      const existing = await api.get(name);
      if (existing.state === 'running') {
        out(`${name} is already running ${sourceOf(existing)} (expires ${expiresIn(existing.expiresAt)})`);
        if (existing.branch) out(`  to move it to the branch's latest commit: sbx redeploy ${name}`);
        printUrls(existing.urls);
        return 0;
      }
      out(`sandbox '${name}' already exists but is ${existing.state}`);
      const hint = stateHint(existing);
      if (hint) out(`  ${hint}`);
      return 1;
    }
    if (err instanceof ApiFailure && err.code === 'busy') {
      const existing = await api.get(name);
      if (existing.status !== 'creating' || opts.detach) {
        out(`${err.message}; check on it with: sbx status ${name}`);
        return existing.status === 'creating' ? 0 : 1;
      }
      out(`${name} is already being created; following along`);
      return follow(name, existing, Date.parse(existing.createdAt));
    }
    throw err;
  }

  out(`creating ${name} from ${sourceOf(record)} (expires ${expiresIn(record.expiresAt)})`);
  if (opts.detach) {
    out(`running in the background; check on it with: sbx status ${name}`);
    return 0;
  }
  return follow(name, record, started);
}

async function follow(name: string, record: Sandbox, started: number): Promise<number> {
  onInterrupt(`stopped watching; '${name}' is still being created in the background. Check on it with: sbx status ${name}`);
  const end = await watch(name, 0, CREATE_END, started);
  out();
  if (end.type === 'ready') {
    out(`${name} is ready (took ${formatElapsed(Date.now() - started)})`);
    printUrls(record.urls);
    return 0;
  }
  out(`${name} failed to start`);
  out(`  ${stateHint({ name, state: 'failed' })}`);
  return 1;
}

export async function redeploy(name: string): Promise<number> {
  const after = await lastEventId(name);
  const started = Date.now();
  const record = await api.redeploy(name);
  out(`redeploying ${name}: checking ${record.branch} for new commits (now at ${record.commit?.slice(0, 7)})`);
  onInterrupt(`stopped watching; '${name}' is still redeploying in the background. Check on it with: sbx status ${name}`);

  const end = await watch(name, after, CREATE_END, started);
  out();
  if (end.type === 'ready') {
    out(`${name} is up to date (took ${formatElapsed(Date.now() - started)})`);
    printUrls(record.urls);
    return 0;
  }
  out(`redeploying ${name} failed`);
  out(`  ${stateHint({ name, state: 'failed' })}`);
  return 1;
}

/** Starts a background database operation and prints its progress until it finishes. */
async function runDataOperation(name: string, start: () => Promise<unknown>, intro: string, verb: string) {
  const after = await lastEventId(name);
  const started = Date.now();
  await start();
  out(intro);
  onInterrupt(`stopped watching; '${name}' is still ${verb} in the background. Check on it with: sbx status ${name}`);
  const end = await watch(name, after, CREATE_END, started);
  out();
  if (end.type === 'ready') {
    out(`done in ${formatElapsed(Date.now() - started)}: ${end.message}`);
    return 0;
  }
  out(`${verb} ${name} failed`);
  out(`  ${stateHint({ name, state: 'failed' })}`);
  return 1;
}

export function reset(name: string): Promise<number> {
  return runDataOperation(name, () => api.reset(name), `resetting the database of ${name}`, 'resetting');
}

export function snapshot(name: string, label: string): Promise<number> {
  return runDataOperation(name, () => api.snapshot(name, label), `saving the database of ${name} as '${label}'`, 'snapshotting');
}

export async function deleteSnapshot(name: string, label: string): Promise<number> {
  await api.deleteSnapshot(name, label);
  out(`deleted snapshot '${label}' of ${name}`);
  return 0;
}

export function restore(name: string, label: string): Promise<number> {
  return runDataOperation(
    name,
    () => api.restore(name, label),
    `restoring the database of ${name} to '${label}'`,
    'restoring',
  );
}

export async function snapshots(name: string): Promise<number> {
  const list = await api.snapshots(name);
  const age = (at: string | null) => (at ? `${formatDuration(Date.now() - Date.parse(at))} ago` : '-');
  out(
    list.resetPoint
      ? `reset point: freshly seeded data, ${formatBytes(list.resetPoint.bytes)}, taken ${age(list.resetPoint.takenAt)} (sbx reset ${name})`
      : `reset point: none yet; sbx reset ${name} re-runs migrate and seed, then saves one`,
  );
  out();
  if (list.snapshots.length === 0) {
    out(`no snapshots yet (up to ${list.limit}); save one with: sbx snapshot ${name} <label>`);
    return 0;
  }
  out(
    table(
      ['LABEL', 'SIZE', 'TAKEN'],
      list.snapshots.map((s) => [s.label, formatBytes(s.bytes), age(s.takenAt)]),
    ),
  );
  out();
  out(`${list.snapshots.length} of ${list.limit} snapshots; restore one with: sbx restore ${name} <label>`);
  return 0;
}

export async function extend(name: string, ttl: string): Promise<number> {
  const record = await api.extend(name, ttl);
  out(`extended ${name} by ${ttl}; now expires ${expiresIn(record.expiresAt)}`);
  return 0;
}

export async function stop(name: string): Promise<number> {
  await api.stop(name);
  out(`stopped ${name}; data is kept. Bring it back with: sbx start ${name}`);
  return 0;
}

export async function start(name: string): Promise<number> {
  const after = await lastEventId(name);
  const started = Date.now();
  const record = await api.start(name);
  out(`starting ${name}`);
  onInterrupt(`stopped watching; '${name}' is still starting in the background. Check on it with: sbx status ${name}`);
  const end = await watch(name, after, CREATE_END, started);
  out();
  if (end.type === 'ready') {
    out(`${name} is ready (took ${formatElapsed(Date.now() - started)})`);
    printUrls(record.urls);
    return 0;
  }
  out(`starting ${name} failed`);
  out(`  ${stateHint({ name, state: 'failed' })}`);
  return 1;
}

export async function prune(opts: { images: boolean }): Promise<number> {
  const result = await api.prune({ images: opts.images || undefined });
  const counts = [
    ['containers', result.containers.length],
    ['networks', result.networks.length],
    ['volumes', result.volumes.length],
    ['worktrees', result.worktrees.length],
    ['compose folders', result.composeDirs.length],
    ...(opts.images ? [['unused images', result.images.length] as const] : []),
  ] as [string, number][];
  const removed = counts.filter(([, n]) => n > 0);
  if (removed.length === 0) {
    out(opts.images ? 'nothing to prune (also cleared build cache if any)' : 'nothing to prune');
    return 0;
  }
  out(`pruned ${removed.map(([label, n]) => `${n} ${label}`).join(', ')}`);
  return 0;
}

export async function down(name: string): Promise<number> {
  const after = await lastEventId(name);
  const started = Date.now();
  await api.remove(name);
  out(`deleting ${name}`);
  onInterrupt(`stopped watching; '${name}' is still being deleted in the background.`);

  const end = await watch(name, after, DELETE_END, started);
  out();
  if (end.type === 'deleted') {
    out(`${name} is gone (took ${formatElapsed(Date.now() - started)}); nothing is left behind`);
    return 0;
  }
  out(`deleting ${name} failed; run sbx down ${name} again, or see sbx status ${name}`);
  return 1;
}

export async function ls(): Promise<number> {
  const sandboxes = await api.list();
  if (sandboxes.length === 0) {
    out('no sandboxes yet; create one with: sbx up <name>');
    return 0;
  }
  out(
    table(
      ['NAME', 'STATE', 'CONTAINERS', 'SOURCE', 'URL', 'EXPIRES'],
      sandboxes.map((s) => [
        s.name,
        s.state,
        formatCount(s.containersUp),
        sourceOf(s),
        primaryUrl(s.name, s.urls)?.url ?? '-',
        expiresIn(s.expiresAt),
      ]),
    ),
  );
  const attention = sandboxes.filter((s) => stateHint(s) && s.state !== 'creating');
  if (attention.length > 0) {
    out();
    for (const s of attention) out(`${s.name}: ${stateHint(s)}`);
  }
  return 0;
}

const clock = (iso: string) =>
  new Date(iso).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });

export async function status(name: string): Promise<number> {
  const s = await api.get(name);
  out(`${s.name}  (app: ${s.app})`);
  out(`  state      ${s.state}, ${formatCount(s.containersUp)} containers running`);
  out(`  source     ${sourceOf(s)}${s.worktree ? `, checked out in ${s.worktree}` : ''}`);
  if (s.urls.length > 0) {
    out(`  urls       ${s.urls[0]!.url}`);
    for (const u of s.urls.slice(1)) out(`             ${u.url}`);
  }
  out(`  created    ${clock(s.createdAt)} (${formatDuration(Date.now() - Date.parse(s.createdAt))} ago)`);
  out(`  expires    ${expiresIn(s.expiresAt)}`);
  if (s.error) out(`  error      ${s.error.split('\n')[0]}`);
  const hint = stateHint(s);
  if (hint) out(`  note       ${hint}`);

  out();
  out('containers');
  out(
    table(
      ['  NAME', 'STATE', 'STATUS'],
      s.containers.map((c) => [`  ${c.name}`, c.state, c.status]),
    ),
  );

  out();
  out('recent events');
  for (const e of s.events.slice(-12)) {
    out(eventLine(`  ${new Date(e.at).toLocaleTimeString('en-GB')}`, e.type, e.message));
  }
  return 0;
}

export interface LogsOptions {
  follow: boolean;
  tail: number;
}

export async function logs(name: string, service: string | undefined, opts: LogsOptions): Promise<number> {
  const res = await api.logs(name, { service, ...opts });
  if (res.body) {
    for await (const chunk of res.body) process.stdout.write(chunk);
  }
  return 0;
}

export async function mocks(name: string): Promise<number> {
  const list = await api.mocks(name);
  if (list.length === 0) {
    out(`${name} has no mocks; add them under mocks: in its sandbox.yaml`);
    return 0;
  }
  const time = (iso: string) => new Date(iso).toLocaleTimeString('en-GB');
  list.forEach((m, i) => {
    if (i > 0) out();
    const details = [
      m.type,
      m.stubs ? `stubs: ${m.stubs}${m.stubCount === null ? '' : ` (${m.stubCount})`}` : null,
      m.url,
    ].filter(Boolean);
    out(`${m.name}  ${details.join(', ')}`);
    if (!m.running) return out(`  not running; check with: sbx status ${name}`);
    if (m.error) return out(`  ${m.error}`);
    for (const p of m.problems) out(`  stub problem: ${p}`);

    if (m.type === 'mailpit') {
      if (m.emails.length === 0) return out('  no emails captured yet');
      for (const e of m.emails) out(`  ${time(e.at)}  to ${e.to.join(', ')}  "${e.subject}"`);
      if (m.emailTotal !== null && m.emailTotal > m.emails.length) out(`  … ${m.emailTotal - m.emails.length} older`);
    } else if (m.type === 'http-mock' || m.type === 'wiremock') {
      if (m.requests.length === 0) return out('  no requests yet');
      out(
        table(
          ['  TIME', 'REQUEST', 'STATUS', 'ANSWERED BY'],
          m.requests.map((r) => [
            `  ${time(r.at)}`,
            `${r.method} ${r.url}`,
            String(r.status ?? '-'),
            r.stub ?? 'no stub matched',
          ]),
        ),
      );
    } else {
      out('  (activity view not available for this type)');
    }
  });
  return 0;
}

/** Runs a command inside one of a sandbox's containers, attached to this terminal. */
export async function exec(name: string, service: string, command: string[]): Promise<number> {
  const s = await api.get(name);
  const found = await run('docker', [
    'ps',
    '-q',
    '--filter',
    `label=com.docker.compose.project=sbx-${name}`,
    '--filter',
    `label=com.docker.compose.service=${service}`,
    '--filter',
    'label=com.docker.compose.oneoff=False',
  ]);
  const container = found?.trim().split(/\s+/)[0];
  if (!container) {
    const services = s.containers
      .filter((c) => c.state === 'running')
      .map((c) => c.name.replace(`sbx-${name}-`, '').replace(/-\d+$/, ''));
    out(`no running '${service}' container in ${name}; running services: ${services.join(', ') || 'none'}`);
    return 1;
  }
  const tty = process.stdin.isTTY && process.stdout.isTTY;
  const args = ['exec', ...(tty ? ['-it'] : ['-i']), container, ...(command.length > 0 ? command : ['sh'])];
  return new Promise((resolve) => {
    const child = spawn('docker', args, { stdio: 'inherit' });
    child.on('error', (err) => {
      out(`couldn't run docker: ${err.message}`);
      resolve(1);
    });
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

function openInBrowser(url: string) {
  const [cmd, args] =
    process.platform === 'win32'
      ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
      : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
  spawn(cmd as string, args as string[], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

export async function open(name: string, service: string | undefined): Promise<number> {
  const s = await api.get(name);
  const target = service ? s.urls.find((u) => u.service === service) : primaryUrl(name, s.urls);
  if (!target) {
    out(
      service
        ? `'${service}' has no URL in ${name}; services with URLs: ${s.urls.map((u) => u.service).join(', ') || 'none'}`
        : `${name} has no URLs`,
    );
    return 1;
  }
  if (s.state !== 'running') out(`warning: ${name} is ${s.state}, so the page may not load`);
  out(`opening ${target.url}`);
  openInBrowser(target.url);
  return 0;
}

function run(cmd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: 20_000 }, (err, stdout) => resolve(err ? null : String(stdout)));
  });
}

export async function doctor(): Promise<number> {
  let controller = true;
  let docker: boolean;
  let traefik: boolean;
  try {
    const health = await api.health();
    docker = health.docker;
    traefik = health.traefik;
  } catch (err) {
    if (!(err instanceof ControllerDown)) throw err;
    controller = false;
    docker = Boolean((await run('docker', ['info', '--format', '{{.ServerVersion}}']))?.trim());
    traefik = docker && Boolean((await run('docker', ['ps', '-q', '--filter', 'label=sbx.role=platform']))?.trim());
  }

  const check = (ok: boolean, what: string, good: string, fix: string) =>
    out(`${ok ? 'ok  ' : 'FAIL'}  ${what.padEnd(10)}  ${ok ? good : fix}`);
  check(docker, 'docker', 'Docker is running', "Docker isn't running: start Docker Desktop and wait for 'Engine running'");
  check(
    traefik,
    'traefik',
    'the router for *.localhost is running',
    docker
      ? `Traefik isn't running: from ${repoRoot} run: docker compose -f platform/docker-compose.yml up -d`
      : 'needs Docker first',
  );
  check(
    controller,
    'controller',
    `listening at ${controllerUrl}`,
    `the controller isn't running: in a separate terminal, from ${repoRoot} run: pnpm controller`,
  );

  if (controller && docker) {
    const sandboxes = await api.list();
    for (const s of sandboxes) {
      const hint = stateHint(s);
      if (hint) out(`note  ${s.name.padEnd(10)}  ${s.state}: ${hint}`);
    }
  }
  return docker && traefik && controller ? 0 : 1;
}
