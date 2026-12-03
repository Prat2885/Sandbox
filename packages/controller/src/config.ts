import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** Override with SBX_STATE_DIR so integration tests can use an isolated state folder. */
const stateDir = process.env.SBX_STATE_DIR
  ? path.resolve(process.env.SBX_STATE_DIR)
  : path.join(repoRoot, '.sbx');

export const config = {
  host: '127.0.0.1',
  port: Number(process.env.SBX_PORT ?? 7000),
  stateDir,
  stateDb: path.join(stateDir, 'state.db'),
  sandboxesDir: path.join(stateDir, 'sandboxes'),
  /** One git worktree per branch sandbox. */
  worktreesDir: path.join(stateDir, 'worktrees'),
  /** Spec used when a create request doesn't name one; relative to the repo root. */
  defaultSpec: process.env.SBX_SPEC ?? 'examples/demo-shop/sandbox.yaml',
  /** Named database snapshots kept per sandbox (the seed reset point doesn't count). */
  maxSnapshots: 3,
  /** How many sandboxes may be creating or running at once. */
  maxRunning: Number(process.env.SBX_MAX_RUNNING ?? 4),
  /**
   * Stop a running sandbox after this much idle time (no Traefik requests).
   * Set SBX_IDLE_STOP=0 to disable.
   */
  idleStopAfterMs:
    process.env.SBX_IDLE_STOP === '0' ? 0 : Number(process.env.SBX_IDLE_STOP_MS ?? 30 * 60_000),
  /** How often the reaper looks for expired and idle sandboxes. */
  reaperIntervalMs: Number(process.env.SBX_REAPER_MS ?? 60_000),
  /** Refuse to create when the repo drive has less free space than this. */
  minFreeDiskGb: Number(process.env.SBX_MIN_DISK_GB ?? 2),
  /** Refuse to create when Docker reports less free memory than this. */
  minFreeMemoryMb: Number(process.env.SBX_MIN_MEMORY_MB ?? 512),
  /** Port Traefik listens on (platform/docker-compose.yml). */
  traefikPort: 80,
  timeouts: {
    buildMs: 10 * 60_000,
    healthyMs: 3 * 60_000,
    urlsMs: 60_000,
    dataStepMs: 2 * 60_000,
  },
};

/** Names that would clash with platform URLs (e.g. traefik.localhost is the dashboard). */
export const RESERVED_NAMES = new Set(['traefik']);
