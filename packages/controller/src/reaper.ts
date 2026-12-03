import { config } from './config';
import { dockerCombined } from './docker';
import { log } from './log';
import { findTraefik } from './networks';
import type { SandboxManager } from './sandboxes';

/** Host like alpha.localhost or mail.alpha.localhost -> sandbox name, if known. */
export function sandboxFromHost(host: string, known: Set<string>): string | null {
  const normalized = host.toLowerCase().split(':')[0] ?? '';
  if (!normalized.endsWith('.localhost')) return null;
  const without = normalized.slice(0, -'.localhost'.length);
  if (known.has(without)) return without;
  const dot = without.indexOf('.');
  if (dot > 0) {
    const name = without.slice(dot + 1);
    if (known.has(name)) return name;
  }
  return null;
}

/** Reads Traefik's JSON access log and returns the newest request time per sandbox. */
export async function scanTraefikActivity(knownNames: string[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (knownNames.length === 0) return found;
  const traefik = await findTraefik();
  if (!traefik) return found;

  const known = new Set(knownNames);
  const raw = await dockerCombined(['logs', '--since', '2m', traefik], { timeoutMs: 20_000 }).catch(() => '');
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const entry = JSON.parse(trimmed) as { RequestHost?: string; time?: string; StartUTC?: string };
      const host = entry.RequestHost;
      if (!host) continue;
      const name = sandboxFromHost(host, known);
      if (!name) continue;
      const at = entry.time ?? entry.StartUTC;
      if (!at) continue;
      const previous = found.get(name);
      if (!previous || Date.parse(at) > Date.parse(previous)) found.set(name, new Date(at).toISOString());
    } catch {
      // Non-JSON log lines are ignored.
    }
  }
  return found;
}

/**
 * Every minute: refresh activity from Traefik, delete expired sandboxes, and idle-stop quiet ones.
 * Uses setInterval (no extra dependency) and never overlaps a previous tick.
 */
export function startReaper(manager: SandboxManager): { stop: () => void } {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await manager.reap();
    } catch (err) {
      log.warn('reaper tick failed', { error: err instanceof Error ? err.message : String(err) });
    } finally {
      running = false;
    }
  };

  const handle = setInterval(() => void tick(), config.reaperIntervalMs);
  // First pass shortly after start so a --ttl 1m sandbox doesn't wait a full minute.
  const first = setTimeout(() => void tick(), 5_000);
  log.info('reaper started', {
    everyMs: config.reaperIntervalMs,
    idleStopAfterMs: config.idleStopAfterMs || 'off',
    maxRunning: config.maxRunning,
  });
  return {
    stop: () => {
      clearInterval(handle);
      clearTimeout(first);
    },
  };
}
