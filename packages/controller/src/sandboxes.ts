import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  isDuration,
  loadSpec,
  NAME_HINT,
  NAME_RE,
  parseDurationMs,
  SpecError,
  type LoadedSpec,
} from '@sbx/shared';
import { config, repoRoot, RESERVED_NAMES } from './config';
import { CommandError, compose, docker, dockerAvailable, lines } from './docker';
import { log } from './log';
import { attachTraefik, detachTraefik, findTraefik, repairNetworks } from './networks';
import { RenderError, renderSandbox, type RenderedSandbox } from './render';
import type { SandboxRecord, SandboxStatus, StateStore } from './state';
import { waitForHealthy, waitForUrls } from './wait';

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
  name: string;
  /** Spec path relative to the repo root (or absolute). */
  spec?: string;
  ttl?: string;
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
  if (record.status !== 'running' || count === null) return record.status;
  if (!count || count.running === 0) return 'stopped';
  return count.running === count.total ? 'running' : 'degraded';
}

export class SandboxManager {
  private readonly busy = new Set<string>();

  constructor(private readonly store: StateStore) {}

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
    const { name } = input;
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
    let loaded: LoadedSpec;
    let rendered: RenderedSandbox;
    try {
      loaded = loadSpec(specPath);
      rendered = renderSandbox(loaded, { name });
    } catch (err) {
      if (err instanceof SpecError) throw new ApiError(400, 'invalid_spec', err.message, err.problems);
      if (err instanceof RenderError) throw new ApiError(400, 'unsupported_spec', err.message);
      throw err;
    }

    const dir = path.join(config.sandboxesDir, name);
    const composeFile = path.join(dir, 'docker-compose.yml');
    mkdirSync(dir, { recursive: true });
    writeFileSync(composeFile, rendered.yaml);

    const ttl = input.ttl ?? loaded.spec.limits.ttl;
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
    });
    this.event(name, 'created', `creating from ${record.specFile} (ttl ${ttl})`);

    const done = this.provision(loaded, rendered, composeFile, traefik).finally(() => this.busy.delete(name));
    return { record, done };
  }

  private async provision(loaded: LoadedSpec, r: RenderedSandbox, file: string, traefik: string): Promise<void> {
    const { name, project } = r;
    const { spec } = loaded;
    const repair = async () => {
      const repaired = await repairNetworks(project, r.expectedNetworks);
      if (repaired.length > 0) this.event(name, 'repaired', `reconnected ${repaired.join(', ')}`);
    };

    try {
      if (r.buildServices.length > 0) {
        this.event(name, 'build', `building images for ${r.buildServices.join(', ')}`);
        await compose(project, file, ['build', ...r.buildServices], { timeoutMs: config.timeouts.buildMs });
      }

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
          await this.loadData(loaded, r, file);
          dataLoaded = true;
        }
      }

      if (r.edgeNetwork) {
        if (await attachTraefik(traefik, r.edgeNetwork)) this.event(name, 'route', `attached traefik to ${r.edgeNetwork}`);
        await waitForUrls(r.urls, config.traefikPort, config.timeouts.urlsMs);
      }

      this.store.update(name, { status: 'running', error: null });
      this.event(name, 'ready', r.urls.length > 0 ? `ready at ${r.urls.map((u) => u.url).join(', ')}` : 'ready');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.store.update(name, { status: 'failed', error: message });
      this.event(name, 'failed', message);
    }
  }

  /** Runs migrate and seed in one-off containers of the rendered data runners, retrying once. */
  private async loadData(loaded: LoadedSpec, r: RenderedSandbox, file: string): Promise<void> {
    const { name, project } = r;
    for (const step of ['migrate', 'seed'] as const) {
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
    };

    const done = this.teardown(name, existing).finally(() => this.busy.delete(name));
    return { record: { ...record, status: 'deleting' }, done };
  }

  private async teardown(name: string, existing: SandboxRecord | null): Promise<void> {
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

      rmSync(path.join(config.sandboxesDir, name), { recursive: true, force: true });
      this.store.delete(name);
      this.event(name, 'deleted', 'all containers, networks and volumes removed');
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
