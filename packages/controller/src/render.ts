import path from 'node:path';
import { stringify } from 'yaml';
import {
  DEFAULT_SERVICE_MEMORY,
  MOCK_DEFAULT_MEMORY,
  type LoadedSpec,
  type MockType,
  type ServiceSpec,
} from '@sbx/shared';

/** Images the platform supplies for each mock type. Missing types aren't supported yet. */
export const MOCK_IMAGES: Partial<Record<MockType, { image: string; port: number }>> = {
  mailpit: { image: 'axllent/mailpit:v1.21', port: 8025 },
};

export interface SandboxUrl {
  service: string;
  host: string;
  url: string;
  /** Path requested through Traefik to decide the URL is live. */
  probePath: string;
}

export interface RenderOptions {
  name: string;
  branch?: string;
  sha?: string;
  /** Mount mode only: fingerprint of each build context's dependency files, keyed by absolute context path. */
  depsHashes?: Record<string, string>;
}

export interface ImageToBuild {
  tag: string;
  /** One service is enough to build a tag that several services share. */
  service: string;
  services: string[];
  /** True when the tag pins its contents (a commit or a dependency fingerprint), so an existing image can be reused. */
  reusable: boolean;
}

export interface SourceMount {
  /** Host folder mounted into the containers. */
  source: string;
  services: string[];
}

export interface RenderedSandbox {
  name: string;
  project: string;
  defaultNetwork: string;
  /** Null when nothing in the sandbox is exposed. */
  edgeNetwork: string | null;
  compose: Record<string, unknown>;
  yaml: string;
  urls: SandboxUrl[];
  /** Docker network names each compose service must be attached to. */
  expectedNetworks: Record<string, string[]>;
  images: ImageToBuild[];
  /** Empty in image mode. */
  mounts: SourceMount[];
  /** Services grouped so each group only depends on earlier groups. */
  startWaves: string[][];
  /** Spec service -> compose service that runs its data steps. */
  dataRunners: Record<string, string>;
}

export const dataRunnerName = (service: string) => `sbx-data-${service}`;

export class RenderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RenderError';
  }
}

/** Compose treats `$` as variable interpolation; `$$` is a literal dollar sign. */
const escape = (value: string) => value.split('$').join('$$');

const escapeValues = (record: Record<string, string>) =>
  Object.fromEntries(Object.entries(record).map(([k, v]) => [k, escape(v)]));

function compact<T extends Record<string, unknown>>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}

export function startWaves(dependencies: Record<string, string[]>): string[][] {
  const remaining = new Map(Object.entries(dependencies));
  const started = new Set<string>();
  const waves: string[][] = [];
  while (remaining.size > 0) {
    const wave = [...remaining].filter(([, deps]) => deps.every((d) => started.has(d))).map(([name]) => name);
    if (wave.length === 0) {
      throw new RenderError(`services depend on each other in a loop: ${[...remaining.keys()].join(', ')}`);
    }
    for (const name of wave) {
      started.add(name);
      remaining.delete(name);
    }
    waves.push(wave);
  }
  return waves;
}

export function hostFor(sandbox: string, service: string, primary?: string): string {
  return service === primary ? `${sandbox}.localhost` : `${service}.${sandbox}.localhost`;
}

function renderHealthcheck(svc: ServiceSpec) {
  if (!svc.healthcheck) return undefined;
  const test = svc.healthcheck.path
    ? ['CMD', 'wget', '-qO-', `http://localhost:${svc.port}${svc.healthcheck.path}`]
    : ['CMD', ...(svc.healthcheck.command ?? [])];
  return { test: test.map(escape), interval: '3s', timeout: '3s', retries: 40, start_period: '5s' };
}

export function renderSandbox(loaded: LoadedSpec, opts: RenderOptions): RenderedSandbox {
  const { spec, dir, file } = loaded;
  const { name } = opts;

  const mountMode = spec.build.mode === 'mount';
  const project = `sbx-${name}`;
  const defaultNetwork = `${project}_default`;
  const edgeName = `${project}-edge`;
  const baseLabels = { 'sbx.managed': 'true', 'sbx.name': name, 'sbx.app': spec.name };

  const services: Record<string, unknown> = {};
  const volumes: Record<string, unknown> = {};
  const urls: SandboxUrl[] = [];
  const expectedNetworks: Record<string, string[]> = {};
  const images = new Map<string, ImageToBuild>();
  const mounts = new Map<string, SourceMount>();

  const routingLabels = (service: string, port: number, probePath: string) => {
    const host = hostFor(name, service, spec.primary);
    const router = `${name}-${service}`;
    urls.push({ service, host, url: `http://${host}`, probePath });
    return {
      'traefik.enable': 'true',
      'traefik.docker.network': edgeName,
      [`traefik.http.routers.${router}.rule`]: `Host(\`${host}\`)`,
      [`traefik.http.routers.${router}.entrypoints`]: 'web',
      [`traefik.http.services.${router}.loadbalancer.server.port`]: String(port),
    };
  };

  const networksFor = (service: string, exposed: boolean) => {
    expectedNetworks[service] = exposed ? [defaultNetwork, edgeName] : [defaultNetwork];
    return exposed ? ['default', 'edge'] : ['default'];
  };

  for (const [svcName, svc] of Object.entries(spec.services)) {
    let image = svc.image;
    let build: { context: string; dockerfile: string } | undefined;
    const sourceMounts: Record<string, string>[] = [];

    if (svc.build) {
      const context = path.resolve(dir, svc.build.context);
      const dockerfile = svc.build.dockerfile ?? 'Dockerfile';
      const key = `${context}|${dockerfile}`;
      const depsHash = opts.depsHashes?.[context] ?? 'dev';
      // Image mode: one image per commit. Mount mode: one per dependency set, since code comes from the mount.
      const version = mountMode ? `deps-${depsHash}` : (opts.sha?.slice(0, 12) ?? 'dev');
      let target = images.get(key);
      if (!target) {
        const repo = images.size === 0 ? `sbx/${spec.name}` : `sbx/${spec.name}-${svcName}`;
        const reusable = mountMode ? opts.depsHashes?.[context] !== undefined : opts.sha !== undefined;
        target = { tag: `${repo}:${version}`, service: svcName, services: [], reusable };
        images.set(key, target);
      }
      target.services.push(svcName);
      image = target.tag;
      build = { context, dockerfile };

      if (mountMode) {
        const contextIndex = [...images.keys()].indexOf(key);
        const mount = mounts.get(context) ?? { source: context, services: [] };
        mount.services.push(svcName);
        mounts.set(context, mount);
        sourceMounts.push({ type: 'bind', source: escape(context), target: spec.build.mount.target });
        // A named volume over e.g. node_modules keeps the image's copy visible under the mounted source.
        spec.build.mount.keep.forEach((keepPath, i) => {
          const volume = `deps-${contextIndex}-${i}-${depsHash.slice(0, 8)}`;
          volumes[volume] = { labels: baseLabels };
          sourceMounts.push({ type: 'volume', source: volume, target: keepPath });
        });
      }
    }

    const dependsOn = Object.fromEntries(
      svc.depends_on.map((dep) => [
        dep,
        { condition: spec.services[dep]?.healthcheck ? 'service_healthy' : 'service_started' },
      ]),
    );

    for (const volume of Object.keys(svc.volumes)) {
      volumes[volume] = { labels: baseLabels };
    }
    const volumeMounts: (string | Record<string, string>)[] = [
      ...Object.entries(svc.volumes).map(([volume, mountPath]) => `${volume}:${mountPath}`),
      ...sourceMounts,
    ];

    services[svcName] = compact({
      image,
      build,
      command: svc.command?.map(escape),
      environment: escapeValues({
        ...svc.env,
        SANDBOX_NAME: name,
        GIT_BRANCH: opts.branch ?? 'local',
        GIT_SHA: opts.sha ?? 'unknown',
      }),
      healthcheck: renderHealthcheck(svc),
      depends_on: Object.keys(dependsOn).length > 0 ? dependsOn : undefined,
      networks: networksFor(svcName, svc.expose),
      volumes: volumeMounts.length > 0 ? volumeMounts : undefined,
      labels: escapeValues({
        ...baseLabels,
        'sbx.service': svcName,
        ...(svc.expose ? routingLabels(svcName, svc.port!, svc.healthcheck?.path ?? '/') : {}),
      }),
      mem_limit: svc.memory ?? DEFAULT_SERVICE_MEMORY,
    });
  }

  for (const [mockName, mock] of Object.entries(spec.mocks)) {
    const supplied = MOCK_IMAGES[mock.type];
    if (!supplied) {
      throw new RenderError(
        `mock '${mockName}' uses type '${mock.type}', which is not supported yet (planned for Phase 9)`,
      );
    }
    services[mockName] = {
      image: supplied.image,
      networks: networksFor(mockName, mock.expose),
      labels: {
        ...baseLabels,
        'sbx.service': mockName,
        'sbx.mock': mock.type,
        ...(mock.expose ? routingLabels(mockName, supplied.port, '/') : {}),
      },
      mem_limit: MOCK_DEFAULT_MEMORY[mock.type],
    };
  }

  // Data steps get their own single-network service: Compose 2.24 can drop one of a
  // container's two networks, which leaves a one-off copy of an exposed service unable to reach the database.
  const dataRunners: Record<string, string> = {};
  const dataServices = new Set([spec.data?.migrate?.service, spec.data?.seed?.service].filter((s) => s !== undefined));
  for (const svcName of dataServices) {
    const runner = dataRunnerName(svcName);
    if (services[runner]) throw new RenderError(`service name '${runner}' is reserved for data steps`);
    const { build: _build, healthcheck: _healthcheck, depends_on: _deps, labels: _labels, ...base } =
      services[svcName] as Record<string, unknown>;
    services[runner] = {
      ...base,
      networks: ['default'],
      profiles: ['data'],
      labels: { ...baseLabels, 'sbx.service': runner, 'sbx.role': 'data' },
    };
    expectedNetworks[runner] = [defaultNetwork];
    dataRunners[svcName] = runner;
  }

  const edgeNetwork = urls.length > 0 ? edgeName : null;
  const compose = compact({
    name: project,
    services,
    networks: {
      default: { labels: baseLabels },
      ...(edgeNetwork ? { edge: { name: edgeNetwork, labels: { ...baseLabels, 'sbx.role': 'edge' } } } : {}),
    },
    volumes: Object.keys(volumes).length > 0 ? volumes : undefined,
  });

  const header = `# Generated by the sbx controller for sandbox '${name}' from ${file}\n# Do not edit; it is rewritten on every create and redeploy.\n`;

  return {
    name,
    project,
    defaultNetwork,
    edgeNetwork,
    compose,
    yaml: header + stringify(compose, { lineWidth: 0 }),
    urls,
    expectedNetworks,
    images: [...images.values()],
    mounts: [...mounts.values()],
    startWaves: startWaves({
      ...Object.fromEntries(Object.entries(spec.services).map(([n, s]) => [n, s.depends_on])),
      ...Object.fromEntries(Object.keys(spec.mocks).map((n) => [n, []])),
    }),
    dataRunners,
  };
}
