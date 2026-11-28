import type { ContainerCount, Sandbox, SandboxUrl } from './client';

/** 45s, 12m, 3h 5m, 2d 4h */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 === 0 ? `${h}h` : `${h}h ${m % 60}m`;
  const d = Math.floor(h / 24);
  return h % 24 === 0 ? `${d}d` : `${d}d ${h % 24}h`;
}

/** Elapsed time with seconds kept: 45s, 1m 4s, 12m 30s */
export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

export function expiresIn(expiresAt: string, now = Date.now()): string {
  const left = Date.parse(expiresAt) - now;
  if (Number.isNaN(left)) return '-';
  return left > 0 ? `in ${formatDuration(left)}` : `expired ${formatDuration(-left)} ago`;
}

export function formatCount(count: ContainerCount | null): string {
  return count ? `${count.running}/${count.total}` : '?';
}

export function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;
}

/** Left-aligned columns separated by two spaces. */
export function table(header: string[], rows: string[][]): string {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const line = (cells: string[]) =>
    cells
      .map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i]!)))
      .join('  ')
      .trimEnd();
  return [line(header), ...rows.map(line)].join('\n');
}

/** Where a sandbox's code comes from: "feature/x @ 0b5b23d", or "working folder". */
export function sourceOf(s: Pick<Sandbox, 'branch' | 'commit' | 'mode'>): string {
  const where = s.branch ? `${s.branch} @ ${s.commit?.slice(0, 7) ?? '?'}` : 'working folder';
  return s.mode === 'mount' ? `${where} (live)` : where;
}

/** The URL people mean when they say "open the sandbox": the primary service's. */
export function primaryUrl(name: string, urls: SandboxUrl[]): SandboxUrl | undefined {
  return urls.find((u) => u.host === `${name}.localhost`) ?? urls[0];
}

/** One progress line for an event, indenting any extra lines (such as container logs). */
export function eventLine(prefix: string, type: string, message: string): string {
  const [first, ...rest] = message.split('\n');
  const head = `${prefix}  ${type.padEnd(9)} ${first}`;
  const indent = ' '.repeat(prefix.length + 13);
  return [head, ...rest.filter((l) => l.trim()).map((l) => indent + l)].join('\n');
}

/** What to tell the user when a sandbox isn't in a healthy running state; null when it is. */
export function stateHint(s: Pick<Sandbox, 'name' | 'state'>): string | null {
  switch (s.state) {
    case 'stopped':
      return `its containers are stopped (usually because Docker restarted). Recreate it: sbx down ${s.name}, then sbx up ${s.name}`;
    case 'degraded':
      return `some containers aren't running; see which with: sbx status ${s.name}, and why with: sbx logs ${s.name}`;
    case 'failed':
      return `see what went wrong: sbx status ${s.name} and sbx logs ${s.name}; remove it: sbx down ${s.name}`;
    case 'creating':
      return `it's still being created; follow along with: sbx status ${s.name}`;
    case 'deleting':
      return `it's being deleted`;
    case 'redeploying':
      return `it's moving to a new commit; follow along with: sbx status ${s.name}`;
    case 'restoring':
    case 'snapshotting':
      return `its database is being ${s.state === 'restoring' ? 'restored' : 'saved'}; the app is briefly stopped`;
    default:
      return null;
  }
}
