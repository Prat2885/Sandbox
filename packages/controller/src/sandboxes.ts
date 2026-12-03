import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  isDuration,
  loadSpec,
  NAME_HINT,
  NAME_RE,
  nameFromBranch,
  parseDurationMs,
  SpecError,
  type LoadedSpec,
} from '@sbx/shared';
import { assertCanCreate } from './capacity';
import { config, repoRoot, RESERVED_NAMES } from './config';
import { CommandError, compose, docker, dockerAvailable, imageExists, lines } from './docker';
import { addWorktree, checkoutWorktree, commitSubject, localBranches, removeWorktree, repoTop, resolveBranch } from './git';
import { log } from './log';
import { attachTraefik, detachTraefik, findTraefik, repairNetworks } from './networks';
import { scanTraefikActivity } from './reaper';
import {
  MOCK_IMAGES,
  RenderError,
  renderSandbox,
  type ImageToBuild,
  type RenderedSandbox,
  type SourceMount,
} from './render';
import { formatBytes, LABEL_RE, Postgres, psqlError, SEED_DB, snapshotDb } from './snapshots';
import { depsHash, SourceWatchers } from './source';
import type { SandboxRecord, SandboxStatus, StateStore } from './state';
import { waitForHealthy, waitForUrls } from './wait';

/** Mount mode needs a dependency fingerprint per build context; image mode doesn't use them. */
function dependencyHashes(loaded: LoadedSpec): Record<string, string> | undefined {
  if (loaded.spec.build.mode !== 'mount') return undefined;
  const hashes: Record<string, string> = {};
  for (const svc of Object.values(loaded.spec.services)) {
    if (!svc.build) continue;
    const context = path.resolve(loaded.dir, svc.build.context);
    hashes[context] = depsHash(context, svc.build.dockerfile);
  }
  return hashes;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface CreateInput {
  /** Defaults to a name derived from the branch. */
  name?: string;
  /** Spec path relative to the repo root (or absolute). */
  spec?: string;
  ttl?: string;
  /** Run this branch's latest commit instead of the working folder. */
  branch?: string;
  /** Overrides the spec's build.mode for this sandbox. */
  mode?: 'image' | 'mount';
}

export interface Operation {
  record: SandboxRecord;
  /** Settles when the background work finishes. Never rejects. */
  done: Promise<void>;
}

/** Everything Docker has that is tagged with this sandbox name. */
async function labeledResources(name: string) {
  const filter = `label=sbx.name=${name}`;
  const [containers, networks, volumes] = await Promise.all([
    docker(['ps', '-aq', '--filter', filter]),
    docker(['network', 'ls', '-q', '--filter', filter]),
    docker(['volume', 'ls', '-q', '--filter', filter]),
  ]);
  return { containers: lines(containers), networks: lines(networks), volumes: lines(volumes) };
}

/** What is actually happening, which can differ from the stored status (e.g. Docker restarted). */
export type LiveState = SandboxStatus | 'stopped' | 'degraded';

export interface ContainerCount {
  running: number;
  total: number;
}

/** Running/total containers per sandbox name, or null when Docker can't be asked. */
async function containerCounts(): Promise<Map<string, ContainerCount> | null> {
  try {
    const out = await docker(['ps', '-a', '--filter', 'label=sbx.name', '--format', '{{.Label "sbx.name"}}|{{.State}}'], {
      timeoutMs: 20_000,
    });
    const counts = new Map<string, ContainerCount>();
    for (const line of lines(out)) {
      const [name, state] = line.split('|');
      const count = counts.get(name!) ?? { running: 0, total: 0 };
      count.total += 1;
      if (state === 'running') count.running += 1;
      counts.set(name!, count);
    }
    return counts;
  } catch {
    return null;
  }
}

function liveState(record: SandboxRecord, count: ContainerCount | undefined | null): LiveState {
  if (record.status === 'stopped') return 'stopped';
  if (record.status !== 'running' || count === null) return record.status;
  if (!count || count.running === 0) return 'stopped';
  return count.running === count.total ? 'running' : 'degraded';
}

export class SandboxManager {
  private readonly busy = new Set<string>();
  private readonly watchers = new SourceWatchers((name, services, files) => void this.reload(name, services, files));

  constructor(private readonly store: StateStore) {}

  isBusy(name: string): boolean {
    return this.busy.has(name);
  }

  touch(name: string, at?: string): void {
    if (this.store.get(name)) this.store.touch(name, at);
  }

  /** Re-attaches file watchers to live-code sandboxes after a controller restart. */
  resumeWatching(): string[] {
    const resumed = this.store.list().filter((r) => r.status === 'running' && r.mounts.length > 0);
    for (const record of resumed) this.watchers.start(record.name, record.mounts);
    return resumed.map((r) => r.name);
  }

  /**
   * Aligns stored status with Docker after a controller restart.
   * Running records with no containers become stopped (bring back with sbx start).
   */
  async reconcile(): Promise<{ stopped: string[] }> {
    const counts = await containerCounts();
    const stopped: string[] = [];
    if (!counts) return { stopped };
    for (const record of this.store.list()) {
      if (record.status !== 'running') continue;
      const count = counts.get(record.name);
      if (count && count.running > 0) continue;
      this.watchers.stop(record.name);
      this.store.update(record.name, { status: 'stopped' });
      this.event(
        record.name,
        'stopped',
        'containers were not running when the controller started; bring them back with: sbx start ' + record.name,
      );
      stopped.push(record.name);
    }
    return { stopped };
  }

  private startWatching(name: string, mounts: SourceMount[]) {
    if (mounts.length === 0) return;
    this.watchers.start(name, mounts);
    const folders = mounts.map((m) => path.relative(repoRoot, m.source) || '.').join(', ');
    this.event(name, 'watch', `watching ${folders} for changes`);
  }

  /** Restarts code services after files in a mounted source folder change. */
  private async reload(name: string, services: string[], files: string[]): Promise<void> {
    const record = this.store.get(name);
    if (this.busy.has(name) || !record || record.status !== 'running') return;
    try {
      const file = path.resolve(repoRoot, record.composeFile);
      const ids = lines(await compose(`sbx-${name}`, file, ['ps', '-q', ...services]));
      if (ids.length === 0) return;
      await docker(['restart', '-t', '2', ...ids]);
      const shown = files.slice(0, 3).join(', ') + (files.length > 3 ? ` and ${files.length - 3} more` : '');
      this.event(name, 'reload', `restarted ${services.join(', ')} after changes to ${shown}`);
    } catch (err) {
      this.event(name, 'warning', `reload failed: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
    }
  }

  async redeploy(name: string): Promise<Operation> {
    if (!NAME_RE.test(name)) throw new ApiError(400, 'invalid_name', `name ${NAME_HINT}`);
    if (this.busy.has(name)) throw new ApiError(409, 'busy', `sandbox '${name}' has an operation in progress`);
    const record = this.store.get(name);
    if (!record) throw new ApiError(404, 'not_found', `sandbox '${name}' does not exist`);
    if (!record.branch || !record.repo || !record.worktree) {
      throw new ApiError(
        400,
        'no_branch',
        record.mode === 'mount'
          ? `'${name}' runs your working folder in live-code mode, so it already picks up saved changes`
          : `'${name}' runs your working folder, not a branch; recreate it to pick up changes: sbx down ${name}, then sbx up ${name}`,
      );
    }
    if (record.status !== 'running' && record.status !== 'failed') {
      throw new ApiError(409, 'not_ready', `sandbox '${name}' is ${record.status}`);
    }
    if (!(await dockerAvailable())) {
      throw new ApiError(503, 'docker_unavailable', 'Docker is not running; start Docker Desktop and retry');
    }
    const traefik = await findTraefik();
    if (!traefik) {
      throw new ApiError(503, 'platform_down', 'Traefik is not running; start it with: docker compose -f platform/docker-compose.yml up -d');
    }
    const resolved = await resolveBranch(record.repo, record.branch);
    if (!resolved) {
      throw new ApiError(400, 'unknown_branch', `branch '${record.branch}' no longer exists in ${record.repo}`);
    }

    this.busy.add(name);
    this.store.update(name, { status: 'redeploying' });
    const done = this.update(record, resolved.sha, traefik).finally(() => this.busy.delete(name));
    return { record: { ...record, status: 'redeploying' }, done };
  }

  /** Moves a branch sandbox to a new commit, keeping its database. */
  private async update(record: SandboxRecord, sha: string, traefik: string): Promise<void> {
    const { name, branch } = record;
    const project = `sbx-${name}`;
    const short = sha.slice(0, 7);
    try {
      if (sha === record.commit && record.status === 'running') {
        this.store.update(name, { status: 'running' });
        this.event(name, 'ready', `already running the latest commit of ${branch} (${short})`);
        return;
      }
      const subject = await commitSubject(record.repo!, sha);
      this.event(name, 'checkout', `moving ${branch} from ${record.commit?.slice(0, 7) ?? '?'} to ${short} "${subject}"`);
      await checkoutWorktree(path.resolve(repoRoot, record.worktree!), sha);

      const loaded = loadSpec(path.resolve(repoRoot, record.specFile));
      const r = renderSandbox(loaded, { name, branch: branch!, sha, depsHashes: dependencyHashes(loaded) });
      const file = path.resolve(repoRoot, record.composeFile);
      writeFileSync(file, r.yaml);

      await this.buildImages(name, project, file, r.images);
      // New migrations run before new code starts; the data itself is kept (no seed).
      await this.runDataSteps(loaded, r, file, ['migrate']);

      const repair = async () => {
        const repaired = await repairNetworks(project, r.expectedNetworks);
        if (repaired.length > 0) this.event(name, 'repaired', `reconnected ${repaired.join(', ')}`);
      };
      for (const wave of r.startWaves) {
        this.event(name, 'start', `applying ${wave.join(', ')}`);
        await compose(project, file, ['up', '-d', '--no-build', '--no-deps', ...wave]);
        await repair();
        await waitForHealthy({ project, composeFile: file, services: wave, timeoutMs: config.timeouts.healthyMs, onStall: repair });
      }
      if (r.edgeNetwork) {
        if (await attachTraefik(traefik, r.edgeNetwork)) this.event(name, 'route', `attached traefik to ${r.edgeNetwork}`);
        await waitForUrls(r.urls, config.traefikPort, config.timeouts.urlsMs);
      }
      await this.removeUnusedVolumes(name, r);

      this.store.update(name, { status: 'running', error: null, commit: sha, urls: r.urls, mounts: r.mounts });
      if (r.mounts.length > 0) this.watchers.start(name, r.mounts);
      this.event(name, 'ready', `now running ${branch} at ${short}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.store.update(name, { status: 'failed', error: message });
      this.event(name, 'failed', `redeploy failed: ${message}`);
    }
  }

  // ---- database reset and snapshots ----

  /** Puts the database back to how it was right after seeding. */
  async reset(name: string): Promise<Operation> {
    const ctx = await this.dataContext(name, ['running', 'failed']);
    return this.dataOperation(ctx, 'restoring', async () => {
      const { pg, database } = ctx;
      if (await pg.exists(SEED_DB)) {
        await this.withAppStopped(ctx, async () => {
          this.event(name, 'restore', 'replacing the database with the seed snapshot');
          await pg.restoreFrom(SEED_DB, database.name, database.user);
          await this.runDataSteps(ctx.loaded, ctx.r, ctx.file, ['migrate']);
        });
        return 'database reset to its freshly seeded state';
      }
      await this.withAppStopped(ctx, async () => {
        this.event(name, 'restore', 'no seed snapshot yet; recreating the database and running migrate and seed again');
        await pg.recreateEmpty(database.name, database.user);
        await this.runDataSteps(ctx.loaded, ctx.r, ctx.file, ['migrate', 'seed']);
        if (ctx.loaded.spec.data!.snapshot_after_seed) await this.saveSeedSnapshot(name, pg, database.name);
      });
      return 'database reset to its freshly seeded state';
    });
  }

  async snapshot(name: string, label: string): Promise<Operation> {
    if (!LABEL_RE.test(label)) throw new ApiError(400, 'invalid_label', `snapshot label ${NAME_HINT}`);
    const ctx = await this.dataContext(name, ['running']);
    const named = (await ctx.pg.list()).filter((d) => d.label !== null);
    if (named.some((d) => d.label === label)) {
      throw new ApiError(
        409,
        'snapshot_exists',
        `'${name}' already has a snapshot called '${label}'; delete it first: sbx snapshot ${name} ${label} --delete`,
      );
    }
    if (named.length >= config.maxSnapshots) {
      throw new ApiError(
        409,
        'snapshot_limit',
        `'${name}' already has ${named.length} snapshots (${named.map((d) => d.label).join(', ')}), the most it keeps; delete one with: sbx snapshot ${name} <label> --delete`,
      );
    }
    return this.dataOperation(ctx, 'snapshotting', async () => {
      await this.withAppStopped(ctx, async () => {
        this.event(name, 'snapshot', `copying the database into snapshot '${label}'`);
        await ctx.pg.saveTemplate(ctx.database.name, snapshotDb(label));
      });
      this.store.saveSnapshot(name, label);
      const size = (await ctx.pg.list()).find((d) => d.label === label)?.bytes ?? 0;
      return `saved snapshot '${label}' (${formatBytes(size)})`;
    });
  }

  async restore(name: string, label: string): Promise<Operation> {
    if (!LABEL_RE.test(label)) throw new ApiError(400, 'invalid_label', `snapshot label ${NAME_HINT}`);
    const ctx = await this.dataContext(name, ['running', 'failed']);
    if (!(await ctx.pg.exists(snapshotDb(label)))) throw this.unknownSnapshot(name, label, await ctx.pg.list());
    return this.dataOperation(ctx, 'restoring', async () => {
      await this.withAppStopped(ctx, async () => {
        this.event(name, 'restore', `replacing the database with snapshot '${label}'`);
        await ctx.pg.restoreFrom(snapshotDb(label), ctx.database.name, ctx.database.user);
        // The snapshot may predate a redeploy; bring its schema up to the running code.
        await this.runDataSteps(ctx.loaded, ctx.r, ctx.file, ['migrate']);
      });
      return `database restored to snapshot '${label}'`;
    });
  }

  async listSnapshots(name: string) {
    const ctx = await this.dataContext(name, null);
    const times = this.store.snapshotTimes(name);
    const all = await ctx.pg.list();
    const seed = all.find((d) => d.label === null);
    return {
      resetPoint: seed ? { bytes: seed.bytes, takenAt: times.get('') ?? null } : null,
      snapshots: all
        .filter((d) => d.label !== null)
        .map((d) => ({ label: d.label!, bytes: d.bytes, takenAt: times.get(d.label!) ?? null }))
        .sort((a, b) => (a.takenAt ?? '').localeCompare(b.takenAt ?? '')),
      limit: config.maxSnapshots,
    };
  }

  async deleteSnapshot(name: string, label: string) {
    if (!LABEL_RE.test(label)) throw new ApiError(400, 'invalid_label', `snapshot label ${NAME_HINT}`);
    const ctx = await this.dataContext(name, null);
    if (this.busy.has(name)) throw new ApiError(409, 'busy', `sandbox '${name}' has an operation in progress`);
    if (!(await ctx.pg.exists(snapshotDb(label)))) throw this.unknownSnapshot(name, label, await ctx.pg.list());
    await ctx.pg.dropTemplate(snapshotDb(label));
    this.store.deleteSnapshot(name, label);
    this.event(name, 'snapshot', `deleted snapshot '${label}'`);
    return { name, deleted: label };
  }

  private unknownSnapshot(name: string, label: string, all: { label: string | null }[]) {
    const labels = all.map((d) => d.label).filter((l) => l !== null);
    return new ApiError(
      404,
      'unknown_snapshot',
      `'${name}' has no snapshot called '${label}'; its snapshots: ${labels.join(', ') || 'none'}`,
    );
  }

  /** Everything a database operation needs; `statuses` null skips the busy and status checks (read-only use). */
  private async dataContext(name: string, statuses: SandboxStatus[] | null) {
    if (!NAME_RE.test(name)) throw new ApiError(400, 'invalid_name', `name ${NAME_HINT}`);
    const record = this.store.get(name);
    if (!record) throw new ApiError(404, 'not_found', `sandbox '${name}' does not exist`);
    if (statuses) {
      if (this.busy.has(name)) throw new ApiError(409, 'busy', `sandbox '${name}' has an operation in progress`);
      if (!statuses.includes(record.status)) throw new ApiError(409, 'not_ready', `sandbox '${name}' is ${record.status}`);
    }
    if (!(await dockerAvailable())) {
      throw new ApiError(503, 'docker_unavailable', 'Docker is not running; start Docker Desktop and retry');
    }
    let loaded: LoadedSpec;
    try {
      loaded = loadSpec(path.resolve(repoRoot, record.specFile));
    } catch (err) {
      if (err instanceof SpecError) throw new ApiError(400, 'invalid_spec', err.message, err.problems);
      throw err;
    }
    const database = loaded.spec.data?.database;
    if (!database) throw new ApiError(400, 'no_database', `'${name}' has no database in its spec (data.database)`);
    const r = renderSandbox(loaded, {
      name,
      branch: record.branch ?? undefined,
      sha: record.commit ?? undefined,
      depsHashes: dependencyHashes(loaded),
    });
    const file = path.resolve(repoRoot, record.composeFile);
    const [container] = lines(await compose(r.project, file, ['ps', '-q', database.service]));
    if (!container) {
      throw new ApiError(
        409,
        'database_down',
        `the ${database.service} container of '${name}' isn't running; check with: sbx status ${name}`,
      );
    }
    return { record, loaded, r, file, database, pg: new Postgres(container, database.user) };
  }

  /** Runs `work` in the background with the sandbox locked; its return value is the 'ready' message. */
  private dataOperation(
    ctx: Awaited<ReturnType<SandboxManager['dataContext']>>,
    status: SandboxStatus,
    work: () => Promise<string>,
  ): Operation {
    const { name } = ctx.record;
    this.busy.add(name);
    this.store.update(name, { status });
    const done = (async () => {
      try {
        const message = await work();
        this.store.update(name, { status: 'running', error: null });
        this.event(name, 'ready', message);
      } catch (err) {
        const message = psqlError(err);
        this.store.update(name, { status: 'failed', error: message });
        this.event(name, 'failed', message);
      }
    })().finally(() => this.busy.delete(name));
    return { record: { ...ctx.record, status }, done };
  }

  /** Stops everything that could hold database sessions, runs `fn`, and starts it all again even if `fn` failed. */
  private async withAppStopped(ctx: Awaited<ReturnType<SandboxManager['dataContext']>>, fn: () => Promise<void>) {
    const { record, r, file, database } = ctx;
    const { name } = record;
    const app = Object.keys(ctx.loaded.spec.services).filter((s) => s !== database.service);
    if (app.length > 0) {
      this.event(name, 'stop', `stopping ${app.join(', ')} so nothing is using the database`);
      await compose(r.project, file, ['stop', '-t', '5', ...app]);
    }

    let failure: unknown;
    try {
      await fn();
    } catch (err) {
      failure = err;
    }

    const repair = async () => {
      const repaired = await repairNetworks(r.project, r.expectedNetworks);
      if (repaired.length > 0) this.event(name, 'repaired', `reconnected ${repaired.join(', ')}`);
    };
    for (const wave of r.startWaves.map((w) => w.filter((s) => app.includes(s))).filter((w) => w.length > 0)) {
      this.event(name, 'start', `starting ${wave.join(', ')}`);
      await compose(r.project, file, ['start', ...wave]);
      await repair();
      await waitForHealthy({ project: r.project, composeFile: file, services: wave, timeoutMs: config.timeouts.healthyMs, onStall: repair });
    }
    if (failure) throw failure;
    await waitForUrls(r.urls, config.traefikPort, config.timeouts.urlsMs);
  }

  private async saveSeedSnapshot(name: string, pg: Postgres, database: string): Promise<void> {
    if (await pg.exists(SEED_DB)) await pg.dropTemplate(SEED_DB);
    await pg.saveTemplate(database, SEED_DB);
    this.store.saveSnapshot(name, null);
    const size = (await pg.list()).find((d) => d.label === null)?.bytes ?? 0;
    this.event(name, 'snapshot', `saved the freshly seeded database as the reset point (${formatBytes(size)})`);
  }

  /** Drops volumes a redeploy left behind, such as dependency volumes for an old lockfile. */
  private async removeUnusedVolumes(name: string, r: RenderedSandbox): Promise<void> {
    const wanted = new Set(Object.keys((r.compose.volumes as Record<string, unknown> | undefined) ?? {}).map((v) => `${r.project}_${v}`));
    const existing = lines(await docker(['volume', 'ls', '-q', '--filter', `label=sbx.name=${name}`]));
    const unused = existing.filter((v) => !wanted.has(v));
    for (const volume of unused) await docker(['volume', 'rm', volume]).catch(() => undefined);
    if (unused.length > 0) this.event(name, 'cleanup', `removed unused volume(s) ${unused.join(', ')}`);
  }

  /** Pushes the expiry forward by `ttl` from now or from the current expiry, whichever is later. */
  async extend(name: string, ttl: string): Promise<SandboxRecord> {
    if (!NAME_RE.test(name)) throw new ApiError(400, 'invalid_name', `name ${NAME_HINT}`);
    if (!isDuration(ttl)) throw new ApiError(400, 'invalid_ttl', 'ttl must look like 30m, 4h or 2d');
    const record = this.store.get(name);
    if (!record) throw new ApiError(404, 'not_found', `sandbox '${name}' does not exist`);
    if (record.status === 'deleting') throw new ApiError(409, 'busy', `sandbox '${name}' is being deleted`);
    const base = Math.max(Date.parse(record.expiresAt), Date.now());
    const expiresAt = new Date(base + parseDurationMs(ttl)).toISOString();
    this.store.update(name, { expiresAt });
    this.touch(name);
    this.event(name, 'extend', `expiry extended by ${ttl} to ${expiresAt}`);
    return this.store.get(name)!;
  }

  /** Stops containers but keeps volumes and the database; sbx start brings them back. */
  async stop(name: string, reason = 'stopped by request'): Promise<SandboxRecord> {
    if (!NAME_RE.test(name)) throw new ApiError(400, 'invalid_name', `name ${NAME_HINT}`);
    if (this.busy.has(name)) throw new ApiError(409, 'busy', `sandbox '${name}' has an operation in progress`);
    const record = this.store.get(name);
    if (!record) throw new ApiError(404, 'not_found', `sandbox '${name}' does not exist`);
    if (record.status === 'stopped') return record;
    if (record.status !== 'running' && record.status !== 'failed') {
      throw new ApiError(409, 'not_ready', `sandbox '${name}' is ${record.status}`);
    }
    if (!(await dockerAvailable())) {
      throw new ApiError(503, 'docker_unavailable', 'Docker is not running; start Docker Desktop and retry');
    }

    this.busy.add(name);
    try {
      this.watchers.stop(name);
      const file = path.resolve(repoRoot, record.composeFile);
      this.event(name, 'stop', reason);
      await compose(`sbx-${name}`, file, ['stop', '-t', '10'], { timeoutMs: 60_000 }).catch(async () => {
        const ids = lines(await docker(['ps', '-q', '--filter', `label=sbx.name=${name}`]));
        if (ids.length > 0) await docker(['stop', '-t', '10', ...ids]);
      });
      this.store.update(name, { status: 'stopped', error: null });
      this.event(name, 'stopped', `containers stopped; data is kept. Bring it back with: sbx start ${name}`);
      return this.store.get(name)!;
    } finally {
      this.busy.delete(name);
    }
  }

  /** Brings a stopped sandbox's containers back up. */
  async start(name: string): Promise<Operation> {
    if (!NAME_RE.test(name)) throw new ApiError(400, 'invalid_name', `name ${NAME_HINT}`);
    if (this.busy.has(name)) throw new ApiError(409, 'busy', `sandbox '${name}' has an operation in progress`);
    const record = this.store.get(name);
    if (!record) throw new ApiError(404, 'not_found', `sandbox '${name}' does not exist`);
    if (record.status === 'running') {
      throw new ApiError(409, 'already_running', `'${name}' is already running`);
    }
    if (record.status !== 'stopped' && record.status !== 'failed') {
      throw new ApiError(409, 'not_ready', `sandbox '${name}' is ${record.status}`);
    }
    if (!(await dockerAvailable())) {
      throw new ApiError(503, 'docker_unavailable', 'Docker is not running; start Docker Desktop and retry');
    }
    await assertCanCreate(this.store.slotsInUse()).catch((err: Error) => {
      throw new ApiError(409, 'capacity', err.message);
    });
    const traefik = await findTraefik();
    if (!traefik) {
      throw new ApiError(
        503,
        'platform_down',
        'Traefik is not running; start it with: docker compose -f platform/docker-compose.yml up -d',
      );
    }

    let loaded: LoadedSpec;
    try {
      loaded = loadSpec(path.resolve(repoRoot, record.specFile));
    } catch (err) {
      if (err instanceof SpecError) throw new ApiError(400, 'invalid_spec', err.message, err.problems);
      throw err;
    }
    const r = renderSandbox(loaded, {
      name,
      branch: record.branch ?? undefined,
      sha: record.commit ?? undefined,
      depsHashes: dependencyHashes(loaded),
    });
    const file = path.resolve(repoRoot, record.composeFile);
    writeFileSync(file, r.yaml);

    this.busy.add(name);
    this.store.update(name, { status: 'creating', error: null, urls: r.urls, mounts: r.mounts });
    this.event(name, 'start', `starting stopped sandbox ${name}`);

    const done = (async () => {
      try {
        const repair = async () => {
          const repaired = await repairNetworks(r.project, r.expectedNetworks);
          if (repaired.length > 0) this.event(name, 'repaired', `reconnected ${repaired.join(', ')}`);
        };
        for (const wave of r.startWaves) {
          this.event(name, 'start', `starting ${wave.join(', ')}`);
          await compose(r.project, file, ['up', '-d', '--no-build', '--no-deps', ...wave]);
          await repair();
          await waitForHealthy({
            project: r.project,
            composeFile: file,
            services: wave,
            timeoutMs: config.timeouts.healthyMs,
            onStall: repair,
          });
        }
        if (r.edgeNetwork) {
          if (await attachTraefik(traefik, r.edgeNetwork)) this.event(name, 'route', `attached traefik to ${r.edgeNetwork}`);
          await waitForUrls(r.urls, config.traefikPort, config.timeouts.urlsMs);
        }
        this.store.update(name, { status: 'running', error: null });
        this.touch(name);
        this.startWatching(name, r.mounts);
        this.event(name, 'ready', r.urls.length > 0 ? `ready at ${r.urls.map((u) => u.url).join(', ')}` : 'ready');
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.store.update(name, { status: 'failed', error: message });
        this.event(name, 'failed', message);
      }
    })().finally(() => this.busy.delete(name));

    return { record: { ...record, status: 'creating', urls: r.urls, mounts: r.mounts }, done };
  }

  /**
   * Removes Docker resources, worktrees and compose folders tagged for sbx that have no state record.
   * With `images`, also drops unused sbx/* images and build cache.
   */
  async prune(opts: { images?: boolean } = {}): Promise<{
    containers: string[];
    networks: string[];
    volumes: string[];
    worktrees: string[];
    composeDirs: string[];
    images: string[];
  }> {
    if (!(await dockerAvailable())) {
      throw new ApiError(503, 'docker_unavailable', 'Docker is not running; start Docker Desktop and retry');
    }
    const known = new Set(this.store.list().map((r) => r.name));
    const result = {
      containers: [] as string[],
      networks: [] as string[],
      volumes: [] as string[],
      worktrees: [] as string[],
      composeDirs: [] as string[],
      images: [] as string[],
    };

    const managedNames = new Set(
      lines(await docker(['ps', '-a', '--filter', 'label=sbx.managed=true', '--format', '{{.Label "sbx.name"}}'])).filter(
        (n) => n && n !== 'platform',
      ),
    );
    for (const name of managedNames) {
      if (known.has(name) || RESERVED_NAMES.has(name)) continue;
      const left = await labeledResources(name);
      if (left.containers.length > 0) {
        await docker(['rm', '-f', ...left.containers]);
        result.containers.push(...left.containers);
      }
      for (const network of left.networks) {
        await docker(['network', 'rm', network]).catch(() => undefined);
        result.networks.push(network);
      }
      if (left.volumes.length > 0) {
        await docker(['volume', 'rm', '-f', ...left.volumes]).catch(() => undefined);
        result.volumes.push(...left.volumes);
      }
      await detachTraefik(name).catch(() => undefined);
    }

    if (existsSync(config.worktreesDir)) {
      for (const entry of readdirSync(config.worktreesDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || known.has(entry.name)) continue;
        const worktree = path.join(config.worktreesDir, entry.name);
        await removeWorktree(repoRoot, worktree).catch(() => rmSync(worktree, { recursive: true, force: true }));
        result.worktrees.push(entry.name);
      }
    }
    if (existsSync(config.sandboxesDir)) {
      for (const entry of readdirSync(config.sandboxesDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || known.has(entry.name)) continue;
        rmSync(path.join(config.sandboxesDir, entry.name), { recursive: true, force: true });
        result.composeDirs.push(entry.name);
      }
    }

    if (opts.images) {
      const dangling = lines(await docker(['images', 'sbx/*', '-f', 'dangling=true', '-q']).catch(() => ''));
      if (dangling.length > 0) {
        await docker(['rmi', '-f', ...dangling]).catch(() => undefined);
        result.images.push(...dangling);
      }
      await docker(['builder', 'prune', '-f'], { timeoutMs: 2 * 60_000 }).catch(() => undefined);
      await docker(['image', 'prune', '-f'], { timeoutMs: 60_000 }).catch(() => undefined);
    }

    return result;
  }

  /** One reaper pass: refresh Traefik activity, expire TTLs, idle-stop quiet sandboxes. */
  async reap(): Promise<{ expired: string[]; idleStopped: string[] }> {
    const expired: string[] = [];
    const idleStopped: string[] = [];
    if (!(await dockerAvailable())) return { expired, idleStopped };

    const running = this.store.list().filter((r) => r.status === 'running');
    const activity = await scanTraefikActivity(running.map((r) => r.name));
    for (const [name, at] of activity) this.touch(name, at);

    for (const record of this.store.expired()) {
      if (this.busy.has(record.name)) continue;
      try {
        this.event(record.name, 'expire', `ttl reached (${record.expiresAt}); deleting`);
        const op = await this.remove(record.name);
        await op.done;
        expired.push(record.name);
      } catch (err) {
        log.warn('failed to delete expired sandbox', {
          sandbox: record.name,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (config.idleStopAfterMs > 0) {
      for (const record of this.store.idle(config.idleStopAfterMs)) {
        if (this.busy.has(record.name)) continue;
        try {
          await this.stop(
            record.name,
            `idle for ${Math.round(config.idleStopAfterMs / 60_000)}m with no requests; stopped to free memory`,
          );
          idleStopped.push(record.name);
        } catch (err) {
          log.warn('failed to idle-stop sandbox', {
            sandbox: record.name,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    return { expired, idleStopped };
  }

  async list() {
    const counts = await containerCounts();
    return this.store.list().map((record) => {
      const count = counts?.get(record.name) ?? (counts ? { running: 0, total: 0 } : null);
      return { ...record, state: liveState(record, count), containersUp: count };
    });
  }

  events(name: string, afterId: number) {
    if (!NAME_RE.test(name)) throw new ApiError(400, 'invalid_name', `name ${NAME_HINT}`);
    return this.store.eventsAfter(name, afterId);
  }

  /** Validates a logs request and returns what compose needs to read them. */
  async logTarget(name: string, service?: string) {
    if (!NAME_RE.test(name)) throw new ApiError(400, 'invalid_name', `name ${NAME_HINT}`);
    const record = this.store.get(name);
    if (!record) throw new ApiError(404, 'not_found', `sandbox '${name}' does not exist`);
    this.touch(name);
    const project = `sbx-${name}`;
    const file = path.resolve(repoRoot, record.composeFile);
    if (service !== undefined) {
      const services = lines(await compose(project, file, ['config', '--services']));
      if (!services.includes(service)) {
        throw new ApiError(400, 'unknown_service', `'${service}' is not a service in '${name}'; services: ${services.join(', ')}`);
      }
    }
    return { project, file };
  }

  /** What each mock received: HTTP requests (http-mock, wiremock) or captured emails (mailpit). */
  async mocks(name: string) {
    if (!NAME_RE.test(name)) throw new ApiError(400, 'invalid_name', `name ${NAME_HINT}`);
    const record = this.store.get(name);
    if (!record) throw new ApiError(404, 'not_found', `sandbox '${name}' does not exist`);
    this.touch(name);
    if (!(await dockerAvailable())) {
      throw new ApiError(503, 'docker_unavailable', 'Docker is not running; start Docker Desktop and retry');
    }
    let loaded: LoadedSpec;
    try {
      loaded = loadSpec(path.resolve(repoRoot, record.specFile));
    } catch (err) {
      if (err instanceof SpecError) throw new ApiError(400, 'invalid_spec', err.message, err.problems);
      throw err;
    }
    const project = `sbx-${name}`;
    const file = path.resolve(repoRoot, record.composeFile);
    // Mocks sit on the sandbox's internal network, so they're read from inside their own container.
    const fetchJson = async (container: string, port: number, urlPath: string) =>
      JSON.parse(await docker(['exec', container, 'wget', '-qO-', `http://localhost:${port}${urlPath}`])) as Record<string, any>;

    return Promise.all(
      Object.entries(loaded.spec.mocks).map(async ([mockName, mock]) => {
        const { port } = MOCK_IMAGES[mock.type];
        const [container] = lines(await compose(project, file, ['ps', '-q', mockName]).catch(() => ''));
        const entry = {
          name: mockName,
          type: mock.type,
          stubs: mock.stubs ?? null,
          url: record.urls.find((u) => u.service === mockName)?.url ?? null,
          running: Boolean(container),
          stubCount: null as number | null,
          problems: [] as string[],
          requests: [] as { at: string; method: string; url: string; status: number | null; stub: string | null }[],
          emails: [] as { at: string; to: string[]; subject: string }[],
          emailTotal: null as number | null,
          error: null as string | null,
        };
        if (!container) return entry;
        try {
          if (mock.type === 'mailpit') {
            const data = await fetchJson(container, port, '/api/v1/messages?limit=10');
            entry.emailTotal = data.total ?? null;
            entry.emails = (data.messages ?? []).map((m: any) => ({
              at: m.Created,
              to: (m.To ?? []).map((t: any) => t.Address),
              subject: m.Subject ?? '',
            }));
          } else if (mock.type === 'http-mock' || mock.type === 'wiremock') {
            const [journal, mappings] = await Promise.all([
              fetchJson(container, port, '/__admin/requests'),
              fetchJson(container, port, '/__admin/mappings'),
            ]);
            entry.stubCount = mappings.meta?.total ?? mappings.mappings?.length ?? null;
            entry.problems = mappings.problems ?? [];
            entry.requests = (journal.requests ?? []).slice(0, 15).map((r: any) => ({
              at: new Date(r.request?.loggedDate ?? Date.now()).toISOString(),
              method: r.request?.method ?? '?',
              url: r.request?.url ?? '?',
              status: r.responseDefinition?.status ?? null,
              stub: r.wasMatched ? (r.stubMapping?.name ?? r.stubMapping?.id ?? 'matched') : null,
            }));
          }
        } catch (err) {
          entry.error = `couldn't read what ${mockName} received: ${(err as Error).message.split('\n')[0]}`;
        }
        return entry;
      }),
    );
  }

  async describe(name: string) {
    if (!NAME_RE.test(name)) throw new ApiError(400, 'invalid_name', `name ${NAME_HINT}`);
    const record = this.store.get(name);
    if (!record) {
      const leftovers = await labeledResources(name);
      const unmanaged = leftovers.containers.length + leftovers.networks.length + leftovers.volumes.length > 0;
      throw new ApiError(
        404,
        'not_found',
        unmanaged
          ? `sandbox '${name}' is not managed by the controller, but Docker has resources tagged with it; DELETE it to clean them up`
          : `sandbox '${name}' does not exist`,
      );
    }
    const containers = lines(
      await docker(['ps', '-a', '--filter', `label=sbx.name=${name}`, '--format', '{{.Names}}|{{.State}}|{{.Status}}']),
    ).map((line) => {
      const [container, state, status] = line.split('|');
      return { name: container, state, status };
    });
    const count = { running: containers.filter((c) => c.state === 'running').length, total: containers.length };
    return { ...record, state: liveState(record, count), containersUp: count, containers, events: this.store.events(name) };
  }

  async create(input: CreateInput): Promise<Operation> {
    const name = input.name ?? (input.branch ? nameFromBranch(input.branch) : undefined);
    if (!name) throw new ApiError(400, 'invalid_request', 'a name is required unless a branch is given');
    if (!NAME_RE.test(name)) throw new ApiError(400, 'invalid_name', `name ${NAME_HINT}`);
    if (RESERVED_NAMES.has(name)) throw new ApiError(400, 'invalid_name', `'${name}' is reserved by the platform`);
    if (input.ttl !== undefined && !isDuration(input.ttl)) {
      throw new ApiError(400, 'invalid_ttl', 'ttl must look like 30m, 4h or 2d');
    }
    if (this.busy.has(name)) throw new ApiError(409, 'busy', `sandbox '${name}' has an operation in progress`);
    if (this.store.get(name)) throw new ApiError(409, 'exists', `sandbox '${name}' already exists`);

    if (!(await dockerAvailable())) {
      throw new ApiError(503, 'docker_unavailable', 'Docker is not running; start Docker Desktop and retry');
    }
    const traefik = await findTraefik();
    if (!traefik) {
      throw new ApiError(
        503,
        'platform_down',
        'Traefik is not running; start it with: docker compose -f platform/docker-compose.yml up -d',
      );
    }
    try {
      await assertCanCreate(this.store.slotsInUse());
    } catch (err) {
      throw new ApiError(409, 'capacity', (err as Error).message);
    }
    const leftovers = await labeledResources(name);
    if (leftovers.containers.length + leftovers.networks.length + leftovers.volumes.length > 0) {
      throw new ApiError(
        409,
        'exists_unmanaged',
        `Docker already has resources tagged sbx.name=${name} that the controller didn't create; DELETE /sandboxes/${name} to clean them up first`,
        leftovers,
      );
    }

    const specPath = path.resolve(repoRoot, input.spec ?? config.defaultSpec);
    let checkout: { branch: string; sha: string; repo: string; worktree: string; subject: string } | null = null;
    let loadPath = specPath;
    if (input.branch) {
      checkout = await this.checkOutBranch(name, specPath, input.branch);
      loadPath = path.join(checkout.worktree, path.relative(checkout.repo, specPath));
    }

    let loaded: LoadedSpec;
    let rendered: RenderedSandbox;
    try {
      loaded = loadSpec(loadPath);
      if (input.mode) {
        loaded = { ...loaded, spec: { ...loaded.spec, build: { ...loaded.spec.build, mode: input.mode } } };
      }
      rendered = renderSandbox(loaded, {
        name,
        branch: checkout?.branch,
        sha: checkout?.sha,
        depsHashes: dependencyHashes(loaded),
      });
    } catch (err) {
      if (checkout) await removeWorktree(checkout.repo, checkout.worktree);
      if (err instanceof SpecError) throw new ApiError(400, 'invalid_spec', err.message, err.problems);
      if (err instanceof RenderError) throw new ApiError(400, 'unsupported_spec', err.message);
      throw err;
    }

    const dir = path.join(config.sandboxesDir, name);
    const composeFile = path.join(dir, 'docker-compose.yml');
    mkdirSync(dir, { recursive: true });
    writeFileSync(composeFile, rendered.yaml);

    const ttl = input.ttl ?? loaded.spec.limits.ttl;
    const now = new Date().toISOString();
    this.busy.add(name);
    const record = this.store.insert({
      name,
      app: loaded.spec.name,
      specFile: path.relative(repoRoot, loaded.file),
      composeFile: path.relative(repoRoot, composeFile),
      status: 'creating',
      urls: rendered.urls,
      error: null,
      expiresAt: new Date(Date.now() + parseDurationMs(ttl)).toISOString(),
      lastActivityAt: now,
      branch: checkout?.branch ?? null,
      commit: checkout?.sha ?? null,
      mode: loaded.spec.build.mode,
      repo: checkout?.repo ?? null,
      worktree: checkout ? path.relative(repoRoot, checkout.worktree) : null,
      mounts: rendered.mounts,
    });
    const mode = loaded.spec.build.mode === 'mount' ? ', live code' : '';
    if (checkout) {
      this.event(name, 'created', `creating from branch ${checkout.branch} (ttl ${ttl}${mode})`);
      this.event(
        name,
        'checkout',
        `checked out ${checkout.sha.slice(0, 7)} "${checkout.subject}" into ${record.worktree}`,
      );
    } else {
      this.event(name, 'created', `creating from ${record.specFile} (ttl ${ttl}${mode})`);
    }

    const done = this.provision(loaded, rendered, composeFile, traefik).finally(() => this.busy.delete(name));
    return { record, done };
  }

  /** Puts the branch's latest commit in .sbx/worktrees/<name>. */
  private async checkOutBranch(name: string, specPath: string, branch: string) {
    const top = await repoTop(path.dirname(specPath));
    if (!top) {
      throw new ApiError(400, 'not_a_repo', `${specPath} is not inside a git repository, so a branch can't be used`);
    }
    const repo = path.resolve(top);
    const resolved = await resolveBranch(repo, branch);
    if (!resolved) {
      const branches = await localBranches(repo);
      throw new ApiError(
        400,
        'unknown_branch',
        `branch '${branch}' was not found in ${repo}, locally or on origin; local branches: ${branches.join(', ') || 'none'}`,
      );
    }
    const worktree = path.join(config.worktreesDir, name);
    await addWorktree(repo, worktree, resolved.sha);
    return { branch, sha: resolved.sha, repo, worktree, subject: await commitSubject(repo, resolved.sha) };
  }

  /** Builds the images that don't exist yet; commit- and dependency-tagged images are reused as they are. */
  private async buildImages(name: string, project: string, file: string, images: ImageToBuild[]): Promise<void> {
    const missing: ImageToBuild[] = [];
    for (const image of images) {
      if (image.reusable && (await imageExists(image.tag))) {
        this.event(name, 'build', `reusing ${image.tag} (already built)`);
      } else {
        missing.push(image);
      }
    }
    if (missing.length === 0) return;
    this.event(name, 'build', `building ${missing.map((i) => i.tag).join(', ')}`);
    await compose(project, file, ['build', ...missing.map((i) => i.service)], { timeoutMs: config.timeouts.buildMs });
  }

  private async provision(loaded: LoadedSpec, r: RenderedSandbox, file: string, traefik: string): Promise<void> {
    const { name, project } = r;
    const { spec } = loaded;
    const repair = async () => {
      const repaired = await repairNetworks(project, r.expectedNetworks);
      if (repaired.length > 0) this.event(name, 'repaired', `reconnected ${repaired.join(', ')}`);
    };

    try {
      await this.buildImages(name, project, file, r.images);

      // Services start wave by wave with --no-deps, so compose never blocks on dependency
      // health itself; that lets networks be repaired before anything waits on them.
      const dataService = spec.data?.database.service;
      let dataLoaded = !spec.data;

      for (const wave of r.startWaves) {
        this.event(name, 'start', `starting ${wave.join(', ')}`);
        await compose(project, file, ['up', '-d', '--no-build', '--no-deps', ...wave]);
        await repair();
        await waitForHealthy({ project, composeFile: file, services: wave, timeoutMs: config.timeouts.healthyMs, onStall: repair });

        if (!dataLoaded && dataService && wave.includes(dataService)) {
          await this.runDataSteps(loaded, r, file, ['migrate', 'seed']);
          // Taken before the app starts, so no sessions block the copy.
          if (spec.data!.snapshot_after_seed) {
            const [container] = lines(await compose(project, file, ['ps', '-q', dataService]));
            await this.saveSeedSnapshot(name, new Postgres(container!, spec.data!.database.user), spec.data!.database.name);
          }
          dataLoaded = true;
        }
      }

      if (r.edgeNetwork) {
        if (await attachTraefik(traefik, r.edgeNetwork)) this.event(name, 'route', `attached traefik to ${r.edgeNetwork}`);
        await waitForUrls(r.urls, config.traefikPort, config.timeouts.urlsMs);
      }

      this.store.update(name, { status: 'running', error: null });
      this.touch(name);
      this.startWatching(name, r.mounts);
      this.event(name, 'ready', r.urls.length > 0 ? `ready at ${r.urls.map((u) => u.url).join(', ')}` : 'ready');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.store.update(name, { status: 'failed', error: message });
      this.event(name, 'failed', message);
    }
  }

  /** Runs data steps in one-off containers of the rendered data runners, retrying once. */
  private async runDataSteps(
    loaded: LoadedSpec,
    r: RenderedSandbox,
    file: string,
    steps: ('migrate' | 'seed')[],
  ): Promise<void> {
    const { name, project } = r;
    for (const step of steps) {
      const definition = loaded.spec.data?.[step];
      if (!definition) continue;
      const runner = r.dataRunners[definition.service] ?? definition.service;
      const args = ['run', '--rm', '--no-deps', '-T', runner, ...definition.command];
      this.event(name, 'data', `${step}: ${definition.command.join(' ')}`);
      try {
        await compose(project, file, args, { timeoutMs: config.timeouts.dataStepMs });
      } catch (err) {
        const output = err instanceof CommandError ? lines(err.stderr || err.stdout) : [];
        const reason = output.find((l) => /error/i.test(l)) ?? output.at(-1) ?? (err as Error).message;
        this.event(name, 'retry', `${step} failed, retrying once: ${reason}`);
        await compose(project, file, args, { timeoutMs: config.timeouts.dataStepMs });
      }
    }
  }

  async remove(name: string): Promise<Operation> {
    if (!NAME_RE.test(name)) throw new ApiError(400, 'invalid_name', `name ${NAME_HINT}`);
    if (this.busy.has(name)) throw new ApiError(409, 'busy', `sandbox '${name}' has an operation in progress`);
    if (!(await dockerAvailable())) {
      throw new ApiError(503, 'docker_unavailable', 'Docker is not running; start Docker Desktop and retry');
    }

    const existing = this.store.get(name);
    const leftovers = await labeledResources(name);
    const hasResources = leftovers.containers.length + leftovers.networks.length + leftovers.volumes.length > 0;
    if (!existing && !hasResources) throw new ApiError(404, 'not_found', `sandbox '${name}' does not exist`);

    this.busy.add(name);
    if (existing) this.store.update(name, { status: 'deleting' });
    this.event(name, 'deleting', existing ? 'deleting' : 'cleaning up resources not managed by the controller');

    const record: SandboxRecord = existing ?? {
      name,
      app: 'unknown',
      specFile: '',
      composeFile: '',
      status: 'deleting',
      urls: [],
      error: null,
      createdAt: '',
      updatedAt: '',
      expiresAt: '',
      lastActivityAt: '',
      branch: null,
      commit: null,
      mode: 'image',
      repo: null,
      worktree: null,
      mounts: [],
    };

    const done = this.teardown(name, existing).finally(() => this.busy.delete(name));
    return { record: { ...record, status: 'deleting' }, done };
  }

  private async teardown(name: string, existing: SandboxRecord | null): Promise<void> {
    this.watchers.stop(name);
    try {
      const detached = await detachTraefik(name);
      if (detached.length > 0) this.event(name, 'route', `detached traefik from ${detached.join(', ')}`);

      if (existing) {
        const file = path.resolve(repoRoot, existing.composeFile);
        await compose(`sbx-${name}`, file, ['down', '-v', '--remove-orphans'], { timeoutMs: 2 * 60_000 }).catch(
          (err: Error) => this.event(name, 'warning', `compose down failed, sweeping by label instead: ${err.message}`),
        );
      }

      // Catches anything compose missed, and sandboxes created by hand without the controller.
      const left = await labeledResources(name);
      if (left.containers.length > 0) await docker(['rm', '-f', ...left.containers]);
      for (const network of left.networks) await docker(['network', 'rm', network]);
      if (left.volumes.length > 0) await docker(['volume', 'rm', '-f', ...left.volumes]);
      const swept = left.containers.length + left.networks.length + left.volumes.length;
      if (swept > 0) this.event(name, 'sweep', `removed ${swept} leftover resource(s) by label`);

      const after = await labeledResources(name);
      const remaining = after.containers.length + after.networks.length + after.volumes.length;
      if (remaining > 0) throw new Error(`${remaining} resource(s) tagged sbx.name=${name} could not be removed`);

      const worktree = existing?.worktree ? path.resolve(repoRoot, existing.worktree) : path.join(config.worktreesDir, name);
      const hadWorktree = existsSync(worktree);
      if (hadWorktree) await removeWorktree(existing?.repo ?? repoRoot, worktree);

      rmSync(path.join(config.sandboxesDir, name), { recursive: true, force: true });
      this.store.delete(name);
      this.event(
        name,
        'deleted',
        `all containers, networks and volumes removed${hadWorktree ? `, and the ${existing?.branch ?? 'branch'} checkout` : ''}`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (existing) this.store.update(name, { status: 'failed', error: message });
      this.event(name, 'failed', `delete failed: ${message}`);
    }
  }

  private event(name: string, type: string, message: string) {
    this.store.addEvent(name, type, message);
    log.info(message, { sandbox: name, event: type });
  }
}
