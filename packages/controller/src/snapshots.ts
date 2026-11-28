import { CommandError, docker } from './docker';

/** Template database holding the freshly seeded data; `reset` copies it back. */
export const SEED_DB = 'sbx_seed';
const SNAPSHOT_PREFIX = 'sbx_snap_';

/** Labels become part of a database name, so they follow the sandbox name rules. */
export const LABEL_RE = /^[a-z][a-z0-9-]{0,29}$/;

export const snapshotDb = (label: string) => `${SNAPSHOT_PREFIX}${label.replace(/-/g, '_')}`;
const labelOf = (db: string) => db.slice(SNAPSHOT_PREFIX.length).replace(/_/g, '-');
const quote = (identifier: string) => `"${identifier.replace(/"/g, '""')}"`;
const literal = (value: string) => `'${value.replace(/'/g, "''")}'`;

export interface DatabaseInfo {
  db: string;
  /** Snapshot label, or null for the seed reset point. */
  label: string | null;
  bytes: number;
}

/** Runs SQL as the database's superuser through psql inside the database container. */
export class Postgres {
  constructor(
    private readonly container: string,
    private readonly user: string,
  ) {}

  /** Each statement is sent on its own: CREATE/DROP DATABASE can't run inside one transaction. */
  async run(...statements: string[]): Promise<string> {
    const args = ['exec', this.container, 'psql', '-U', this.user, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-qAt'];
    for (const sql of statements) args.push('-c', sql);
    return docker(args, { timeoutMs: 2 * 60_000 });
  }

  /** The seed reset point and named snapshots that exist, with their sizes. */
  async list(): Promise<DatabaseInfo[]> {
    const out = await this.run(
      `SELECT datname, pg_database_size(datname) FROM pg_database
        WHERE datname = ${literal(SEED_DB)} OR datname LIKE '${SNAPSHOT_PREFIX}%' ORDER BY datname`,
    );
    return out
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [db, bytes] = line.split('|');
        return { db: db!, label: db === SEED_DB ? null : labelOf(db!), bytes: Number(bytes) };
      });
  }

  async exists(db: string): Promise<boolean> {
    const out = await this.run(`SELECT 1 FROM pg_database WHERE datname = ${literal(db)}`);
    return out.trim() === '1';
  }

  /**
   * Copies `source` into a new template `target` that nobody can connect to (so it can't drift).
   * The copy needs `source` to have no sessions; callers stop the app first, this ends stragglers.
   */
  async saveTemplate(source: string, target: string): Promise<void> {
    await this.run(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${literal(source)} AND pid <> pg_backend_pid()`,
      `CREATE DATABASE ${quote(target)} TEMPLATE ${quote(source)}`,
      `ALTER DATABASE ${quote(target)} WITH IS_TEMPLATE true ALLOW_CONNECTIONS false`,
    );
  }

  /** Replaces `target` with a fresh copy of the template `source`. */
  async restoreFrom(source: string, target: string, owner: string): Promise<void> {
    await this.run(
      `DROP DATABASE IF EXISTS ${quote(target)} WITH (FORCE)`,
      `CREATE DATABASE ${quote(target)} OWNER ${quote(owner)} TEMPLATE ${quote(source)}`,
    );
  }

  /** Drops `target` and creates it empty, for re-running migrate and seed. */
  async recreateEmpty(target: string, owner: string): Promise<void> {
    await this.run(`DROP DATABASE IF EXISTS ${quote(target)} WITH (FORCE)`, `CREATE DATABASE ${quote(target)} OWNER ${quote(owner)}`);
  }

  async dropTemplate(db: string): Promise<void> {
    await this.run(`ALTER DATABASE ${quote(db)} WITH IS_TEMPLATE false`, `DROP DATABASE ${quote(db)}`);
  }
}

/** psql's own error line, e.g. `ERROR:  source database "app" is being accessed by other users`. */
export function psqlError(err: unknown): string {
  if (err instanceof CommandError) {
    const line = (err.stderr || err.stdout).split('\n').find((l) => /ERROR|FATAL/.test(l));
    if (line) return line.replace(/^.*?(ERROR|FATAL):\s*/, '');
  }
  return err instanceof Error ? err.message : String(err);
}

export function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;
}
