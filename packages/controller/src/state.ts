import { mkdirSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { SandboxUrl, SourceMount } from './render';

export type SandboxStatus =
  | 'creating'
  | 'running'
  | 'stopped'
  | 'failed'
  | 'deleting'
  | 'redeploying'
  | 'restoring'
  | 'snapshotting';

/** Statuses of an operation in progress; a controller stop during one leaves the sandbox failed. */
export const IN_PROGRESS: SandboxStatus[] = ['creating', 'deleting', 'redeploying', 'restoring', 'snapshotting'];

/** Statuses that hold a running-slot (count toward maxRunning). */
export const SLOT_STATUSES: SandboxStatus[] = ['creating', 'running', 'redeploying', 'restoring', 'snapshotting'];

export type BuildMode = 'image' | 'mount';

export interface SandboxRecord {
  name: string;
  app: string;
  specFile: string;
  composeFile: string;
  status: SandboxStatus;
  urls: SandboxUrl[];
  error: string | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  /** Last Traefik request or controller action that counted as use. */
  lastActivityAt: string;
  /** Null when the sandbox runs the working folder instead of a branch. */
  branch: string | null;
  commit: string | null;
  mode: BuildMode;
  /** Git repo the branch comes from. */
  repo: string | null;
  /** Folder the branch is checked out into (relative to the repo root of the platform). */
  worktree: string | null;
  /** Mount mode: host folders mounted into containers, watched for edits. */
  mounts: SourceMount[];
}

type Updatable = Pick<
  SandboxRecord,
  'status' | 'urls' | 'error' | 'commit' | 'specFile' | 'mounts' | 'expiresAt' | 'lastActivityAt'
>;

export interface SandboxEvent {
  id: number;
  sandbox: string;
  type: string;
  message: string;
  at: string;
}

interface SandboxRow {
  name: string;
  app: string;
  spec_file: string;
  compose_file: string;
  status: SandboxStatus;
  urls: string;
  error: string | null;
  created_at: string;
  updated_at: string;
  expires_at: string;
  last_activity_at: string | null;
  branch: string | null;
  commit_sha: string | null;
  mode: BuildMode;
  repo: string | null;
  worktree: string | null;
  mounts: string;
}

/** Columns added after the first release, created on existing databases at startup. */
const ADDED_COLUMNS: Record<string, string> = {
  branch: 'TEXT',
  commit_sha: 'TEXT',
  mode: "TEXT NOT NULL DEFAULT 'image'",
  repo: 'TEXT',
  worktree: 'TEXT',
  mounts: "TEXT NOT NULL DEFAULT '[]'",
  last_activity_at: 'TEXT',
};

const toRecord = (row: SandboxRow): SandboxRecord => ({
  branch: row.branch,
  commit: row.commit_sha,
  mode: row.mode,
  repo: row.repo,
  worktree: row.worktree,
  mounts: JSON.parse(row.mounts) as SourceMount[],
  name: row.name,
  app: row.app,
  specFile: row.spec_file,
  composeFile: row.compose_file,
  status: row.status,
  urls: JSON.parse(row.urls) as SandboxUrl[],
  error: row.error,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  expiresAt: row.expires_at,
  lastActivityAt: row.last_activity_at ?? row.created_at,
});

export class StateStore {
  private readonly db: Database.Database;

  constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sandboxes (
        name         TEXT PRIMARY KEY,
        app          TEXT NOT NULL,
        spec_file    TEXT NOT NULL,
        compose_file TEXT NOT NULL,
        status       TEXT NOT NULL,
        urls         TEXT NOT NULL DEFAULT '[]',
        error        TEXT,
        created_at   TEXT NOT NULL,
        updated_at   TEXT NOT NULL,
        expires_at   TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        id      INTEGER PRIMARY KEY AUTOINCREMENT,
        sandbox TEXT NOT NULL,
        type    TEXT NOT NULL,
        message TEXT NOT NULL,
        at      TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_sandbox_idx ON events (sandbox, id);
      CREATE TABLE IF NOT EXISTS snapshots (
        sandbox    TEXT NOT NULL,
        label      TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (sandbox, label)
      );
    `);
    const existing = new Set(
      (this.db.prepare(`PRAGMA table_info(sandboxes)`).all() as { name: string }[]).map((c) => c.name),
    );
    for (const [column, type] of Object.entries(ADDED_COLUMNS)) {
      if (!existing.has(column)) this.db.exec(`ALTER TABLE sandboxes ADD COLUMN ${column} ${type}`);
    }
  }

  insert(record: Omit<SandboxRecord, 'createdAt' | 'updatedAt'>): SandboxRecord {
    const now = new Date().toISOString();
    // A reused name starts with a clean history; the previous sandbox's events stay until then.
    this.db.prepare(`DELETE FROM events WHERE sandbox = ?`).run(record.name);
    this.db.prepare(`DELETE FROM snapshots WHERE sandbox = ?`).run(record.name);
    this.db
      .prepare(
        `INSERT INTO sandboxes (name, app, spec_file, compose_file, status, urls, error, created_at, updated_at,
                                expires_at, last_activity_at, branch, commit_sha, mode, repo, worktree, mounts)
         VALUES (@name, @app, @specFile, @composeFile, @status, @urls, @error, @now, @now,
                 @expiresAt, @lastActivityAt, @branch, @commit, @mode, @repo, @worktree, @mounts)`,
      )
      .run({
        ...record,
        urls: JSON.stringify(record.urls),
        mounts: JSON.stringify(record.mounts),
        lastActivityAt: record.lastActivityAt ?? now,
        now,
      });
    return this.get(record.name)!;
  }

  update(name: string, patch: Partial<Updatable>): void {
    const current = this.get(name);
    if (!current) return;
    const next = { ...current, ...patch };
    this.db
      .prepare(
        `UPDATE sandboxes SET status = ?, urls = ?, error = ?, commit_sha = ?, spec_file = ?, mounts = ?,
                              expires_at = ?, last_activity_at = ?, updated_at = ?
         WHERE name = ?`,
      )
      .run(
        next.status,
        JSON.stringify(next.urls),
        next.error,
        next.commit,
        next.specFile,
        JSON.stringify(next.mounts),
        next.expiresAt,
        next.lastActivityAt,
        new Date().toISOString(),
        name,
      );
  }

  /** Marks the sandbox as recently used so the idle reaper leaves it alone. */
  touch(name: string, at = new Date().toISOString()): void {
    this.db.prepare(`UPDATE sandboxes SET last_activity_at = ? WHERE name = ?`).run(at, name);
  }

  /** Sandboxes whose TTL has passed. Skips in-progress work so a short TTL can't kill a create mid-flight. */
  expired(now = new Date().toISOString()): SandboxRecord[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM sandboxes WHERE expires_at <= ? AND status IN ('running', 'stopped', 'failed')`,
        )
        .all(now) as SandboxRow[]
    ).map(toRecord);
  }

  /** Running sandboxes that have been idle longer than `idleAfterMs`. */
  idle(idleAfterMs: number, now = Date.now()): SandboxRecord[] {
    if (idleAfterMs <= 0) return [];
    const cutoff = new Date(now - idleAfterMs).toISOString();
    return (
      this.db
        .prepare(
          `SELECT * FROM sandboxes WHERE status = 'running'
             AND COALESCE(last_activity_at, created_at) <= ?`,
        )
        .all(cutoff) as SandboxRow[]
    ).map(toRecord);
  }

  slotsInUse(): number {
    return (
      this.db
        .prepare(`SELECT COUNT(*) AS n FROM sandboxes WHERE status IN (${SLOT_STATUSES.map(() => '?').join(', ')})`)
        .get(...SLOT_STATUSES) as { n: number }
    ).n;
  }

  get(name: string): SandboxRecord | null {
    const row = this.db.prepare(`SELECT * FROM sandboxes WHERE name = ?`).get(name) as SandboxRow | undefined;
    return row ? toRecord(row) : null;
  }

  list(): SandboxRecord[] {
    return (this.db.prepare(`SELECT * FROM sandboxes ORDER BY created_at`).all() as SandboxRow[]).map(toRecord);
  }

  delete(name: string): void {
    this.db.prepare(`DELETE FROM sandboxes WHERE name = ?`).run(name);
    this.db.prepare(`DELETE FROM snapshots WHERE sandbox = ?`).run(name);
  }

  /** `label` null is the seed reset point. */
  saveSnapshot(sandbox: string, label: string | null): void {
    this.db
      .prepare(`INSERT OR REPLACE INTO snapshots (sandbox, label, created_at) VALUES (?, ?, ?)`)
      .run(sandbox, label ?? '', new Date().toISOString());
  }

  deleteSnapshot(sandbox: string, label: string): void {
    this.db.prepare(`DELETE FROM snapshots WHERE sandbox = ? AND label = ?`).run(sandbox, label);
  }

  /** When each snapshot was taken; the seed reset point is under ''. */
  snapshotTimes(sandbox: string): Map<string, string> {
    const rows = this.db.prepare(`SELECT label, created_at FROM snapshots WHERE sandbox = ?`).all(sandbox) as {
      label: string;
      created_at: string;
    }[];
    return new Map(rows.map((r) => [r.label, r.created_at]));
  }

  addEvent(sandbox: string, type: string, message: string): void {
    this.db
      .prepare(`INSERT INTO events (sandbox, type, message, at) VALUES (?, ?, ?, ?)`)
      .run(sandbox, type, message, new Date().toISOString());
  }

  events(sandbox: string, limit = 50): SandboxEvent[] {
    return (
      this.db
        .prepare(`SELECT * FROM (SELECT * FROM events WHERE sandbox = ? ORDER BY id DESC LIMIT ?) ORDER BY id`)
        .all(sandbox, limit) as SandboxEvent[]
    );
  }

  /** Events newer than `afterId`, oldest first. Kept after a delete so clients can read the last steps. */
  eventsAfter(sandbox: string, afterId: number, limit = 200): SandboxEvent[] {
    return this.db
      .prepare(`SELECT * FROM events WHERE sandbox = ? AND id > ? ORDER BY id LIMIT ?`)
      .all(sandbox, afterId, limit) as SandboxEvent[];
  }

  /** Marks operations that were in progress when the controller stopped as failed. */
  markInterrupted(): string[] {
    const rows = this.db
      .prepare(`SELECT name, status FROM sandboxes WHERE status IN (${IN_PROGRESS.map(() => '?').join(', ')})`)
      .all(...IN_PROGRESS) as { name: string; status: SandboxStatus }[];
    for (const row of rows) {
      this.update(row.name, { status: 'failed', error: `controller stopped while ${row.status}` });
      this.addEvent(row.name, 'interrupted', `controller stopped while ${row.status}; delete and recreate the sandbox`);
    }
    return rows.map((r) => r.name);
  }
}
