/** HTTP client for the sbx controller. Mirrors the shapes the controller returns. */

export const controllerUrl = (process.env.SBX_URL ?? 'http://127.0.0.1:7000').replace(/\/+$/, '');

export interface SandboxUrl {
  service: string;
  host: string;
  url: string;
}

export interface ContainerCount {
  running: number;
  total: number;
}

export interface SandboxEvent {
  id: number;
  type: string;
  message: string;
  at: string;
}

export interface Sandbox {
  name: string;
  app: string;
  status: string;
  /** Live state: the stored status, or stopped/degraded when Docker disagrees with it. */
  state: string;
  containersUp: ContainerCount | null;
  urls: SandboxUrl[];
  error: string | null;
  createdAt: string;
  expiresAt: string;
  /** Null when it runs the working folder. */
  branch: string | null;
  commit: string | null;
  mode: 'image' | 'mount';
  worktree: string | null;
}

export interface SandboxDetail extends Sandbox {
  containers: { name: string; state: string; status: string }[];
  events: SandboxEvent[];
}

export interface MockActivity {
  name: string;
  type: string;
  stubs: string | null;
  url: string | null;
  running: boolean;
  stubCount: number | null;
  problems: string[];
  requests: { at: string; method: string; url: string; status: number | null; stub: string | null }[];
  emails: { at: string; to: string[]; subject: string }[];
  emailTotal: number | null;
  error: string | null;
}

export interface SnapshotList {
  resetPoint: { bytes: number; takenAt: string | null } | null;
  snapshots: { label: string; bytes: number; takenAt: string | null }[];
  limit: number;
}

export interface Health {
  status: string;
  docker: boolean;
  traefik: boolean;
}

/** The controller process isn't reachable at all. */
export class ControllerDown extends Error {
  constructor(cause?: unknown) {
    const code = (cause as { cause?: { code?: string } } | undefined)?.cause?.code;
    super(`can't reach the sbx controller at ${controllerUrl}${code ? ` (${code})` : ''}`);
    this.name = 'ControllerDown';
  }
}

/** The controller answered with an error. */
export class ApiFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiFailure';
  }
}

async function send(method: string, path: string, body?: unknown): Promise<Response> {
  try {
    return await fetch(controllerUrl + path, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    throw new ControllerDown(err);
  }
}

async function failure(res: Response): Promise<ApiFailure> {
  const text = await res.text();
  try {
    const data = JSON.parse(text) as { error?: string; message?: string; details?: unknown };
    return new ApiFailure(res.status, data.error ?? `http_${res.status}`, data.message ?? text, data.details);
  } catch {
    return new ApiFailure(res.status, `http_${res.status}`, text || res.statusText);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await send(method, path, body);
  if (!res.ok) throw await failure(res);
  return (await res.json()) as T;
}

const enc = encodeURIComponent;

export const api = {
  health: () => request<Health>('GET', '/health'),
  list: () => request<Sandbox[]>('GET', '/sandboxes'),
  get: (name: string) => request<SandboxDetail>('GET', `/sandboxes/${enc(name)}`),
  create: (body: { name?: string; spec?: string; ttl?: string; branch?: string; mode?: 'image' | 'mount' }) =>
    request<Sandbox>('POST', '/sandboxes', body),
  redeploy: (name: string) => request<Sandbox>('POST', `/sandboxes/${enc(name)}/redeploy`),
  reset: (name: string) => request<Sandbox>('POST', `/sandboxes/${enc(name)}/reset`),
  mocks: (name: string) => request<MockActivity[]>('GET', `/sandboxes/${enc(name)}/mocks`),
  snapshots: (name: string) => request<SnapshotList>('GET', `/sandboxes/${enc(name)}/snapshots`),
  snapshot: (name: string, label: string) => request<Sandbox>('POST', `/sandboxes/${enc(name)}/snapshots`, { label }),
  restore: (name: string, label: string) =>
    request<Sandbox>('POST', `/sandboxes/${enc(name)}/snapshots/${enc(label)}/restore`),
  deleteSnapshot: (name: string, label: string) =>
    request<{ deleted: string }>('DELETE', `/sandboxes/${enc(name)}/snapshots/${enc(label)}`),
  remove: (name: string) => request<Sandbox>('DELETE', `/sandboxes/${enc(name)}`),
  extend: (name: string, ttl: string) => request<Sandbox>('POST', `/sandboxes/${enc(name)}/extend`, { ttl }),
  stop: (name: string) => request<Sandbox>('POST', `/sandboxes/${enc(name)}/stop`),
  start: (name: string) => request<Sandbox>('POST', `/sandboxes/${enc(name)}/start`),
  prune: (opts: { images?: boolean } = {}) =>
    request<{
      containers: string[];
      networks: string[];
      volumes: string[];
      worktrees: string[];
      composeDirs: string[];
      images: string[];
    }>('POST', '/prune', opts),
  events: (name: string, after: number) => request<SandboxEvent[]>('GET', `/sandboxes/${enc(name)}/events?after=${after}`),

  /** Opens the logs stream; the caller reads the body. */
  async logs(name: string, opts: { service?: string; tail: number; follow: boolean }): Promise<Response> {
    const query = new URLSearchParams({ tail: String(opts.tail), follow: String(opts.follow) });
    if (opts.service) query.set('service', opts.service);
    const res = await send('GET', `/sandboxes/${enc(name)}/logs?${query}`);
    if (!res.ok) throw await failure(res);
    return res;
  },
};
