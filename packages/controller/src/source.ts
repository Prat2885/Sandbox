import { createHash } from 'node:crypto';
import { existsSync, readFileSync, watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import type { SourceMount } from './render';

/** Files whose contents decide what a dependency image contains. */
const DEPENDENCY_FILES = [
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'requirements.txt',
  'poetry.lock',
  'go.sum',
];

/** Fingerprint of a build context's Dockerfile and dependency files; changes only when dependencies do. */
export function depsHash(context: string, dockerfile = 'Dockerfile'): string {
  const hash = createHash('sha256');
  for (const file of [dockerfile, ...DEPENDENCY_FILES]) {
    const full = path.join(context, file);
    if (!existsSync(full)) continue;
    // Line endings differ between checkouts on Windows; they don't change the dependencies.
    hash.update(`${file}\0${readFileSync(full, 'utf8').replace(/\r\n/g, '\n')}\0`);
  }
  return hash.digest('hex').slice(0, 12);
}

const IGNORED = /(^|[\\/])(node_modules|\.git)([\\/]|$)/;
const DEBOUNCE_MS = 600;

type OnChange = (sandbox: string, services: string[], files: string[]) => void;

interface Watched {
  watchers: FSWatcher[];
  timer?: NodeJS.Timeout;
  services: Set<string>;
  files: Set<string>;
}

/**
 * Watches mounted source folders on the host. Containers can't watch them themselves: on
 * Docker Desktop for Windows, edits to a bind-mounted Windows folder don't raise file events inside Linux.
 */
export class SourceWatchers {
  private readonly watched = new Map<string, Watched>();

  constructor(private readonly onChange: OnChange) {}

  start(sandbox: string, mounts: SourceMount[]): void {
    this.stop(sandbox);
    if (mounts.length === 0) return;
    const entry: Watched = { watchers: [], services: new Set(), files: new Set() };
    for (const mount of mounts) {
      if (!existsSync(mount.source)) continue;
      const watcher = watch(mount.source, { recursive: true }, (_event, file) => {
        if (!file || IGNORED.test(file)) return;
        for (const s of mount.services) entry.services.add(s);
        entry.files.add(file.split(path.sep).join('/'));
        clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
          const services = [...entry.services];
          const files = [...entry.files];
          entry.services.clear();
          entry.files.clear();
          this.onChange(sandbox, services, files);
        }, DEBOUNCE_MS);
      });
      watcher.on('error', () => watcher.close());
      entry.watchers.push(watcher);
    }
    this.watched.set(sandbox, entry);
  }

  stop(sandbox: string): void {
    const entry = this.watched.get(sandbox);
    if (!entry) return;
    clearTimeout(entry.timer);
    for (const w of entry.watchers) w.close();
    this.watched.delete(sandbox);
  }

  isWatching(sandbox: string): boolean {
    return this.watched.has(sandbox);
  }
}
