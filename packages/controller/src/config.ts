import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const stateDir = path.join(repoRoot, '.sbx');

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
