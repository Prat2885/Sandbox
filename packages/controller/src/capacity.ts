import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { config, repoRoot } from './config';
import { docker, lines } from './docker';

const execFileAsync = promisify(execFile);

export interface CapacitySnapshot {
  slotsInUse: number;
  maxRunning: number;
  freeDiskGb: number | null;
  freeMemoryMb: number | null;
}

/** Free space on the drive that holds the repo, in gigabytes. Null when it can't be measured. */
export async function freeDiskGb(): Promise<number | null> {
  try {
    if (process.platform === 'win32') {
      const drive = /^[A-Za-z]:/.exec(repoRoot)?.[0] ?? 'C:';
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-Command', `(Get-PSDrive -Name '${drive[0]}').Free`],
        { windowsHide: true, timeout: 15_000 },
      );
      const bytes = Number(String(stdout).trim());
      return Number.isFinite(bytes) ? bytes / (1024 ** 3) : null;
    }
    const { stdout } = await execFileAsync('df', ['-k', repoRoot], { timeout: 15_000 });
    const row = stdout.trim().split('\n')[1];
    const freeKb = Number(row?.trim().split(/\s+/)[3]);
    return Number.isFinite(freeKb) ? freeKb / (1024 ** 2) : null;
  } catch {
    return null;
  }
}

/** Memory Docker still has available for containers, in megabytes. */
export async function freeMemoryMb(): Promise<number | null> {
  try {
    const totalRaw = (await docker(['info', '--format', '{{.MemTotal}}'])).trim();
    const total = Number(totalRaw);
    if (!Number.isFinite(total) || total <= 0) return null;
    const usedLines = lines(
      await docker(['stats', '--no-stream', '--format', '{{.MemUsage}}'], { timeoutMs: 20_000 }).catch(() => ''),
    );
    let used = 0;
    for (const line of usedLines) {
      // "17.06MiB / 192MiB"
      const match = /^([\d.]+)\s*([KMGT]?i?B)/i.exec(line);
      if (!match) continue;
      const amount = Number(match[1]);
      const unit = match[2]!.toUpperCase();
      const factor =
        unit.startsWith('G') ? 1024 : unit.startsWith('K') ? 1 / 1024 : unit.startsWith('T') ? 1024 * 1024 : 1;
      used += amount * factor;
    }
    return total / (1024 * 1024) - used;
  } catch {
    return null;
  }
}

export async function capacitySnapshot(slotsInUse: number): Promise<CapacitySnapshot> {
  const [disk, memory] = await Promise.all([freeDiskGb(), freeMemoryMb()]);
  return {
    slotsInUse,
    maxRunning: config.maxRunning,
    freeDiskGb: disk,
    freeMemoryMb: memory,
  };
}

/** Throws a plain Error with a user-facing message when the laptop can't take another sandbox. */
export async function assertCanCreate(slotsInUse: number): Promise<void> {
  if (slotsInUse >= config.maxRunning) {
    throw new Error(
      `already running ${slotsInUse} of ${config.maxRunning} sandboxes; stop or delete one first (sbx ls, sbx stop <name>, sbx down <name>)`,
    );
  }
  const disk = await freeDiskGb();
  if (disk !== null && disk < config.minFreeDiskGb) {
    throw new Error(
      `only ${disk.toFixed(1)} GB free on the drive, need at least ${config.minFreeDiskGb} GB; free some space or run: sbx prune --images`,
    );
  }
  const memory = await freeMemoryMb();
  if (memory !== null && memory < config.minFreeMemoryMb) {
    throw new Error(
      `Docker only has about ${Math.floor(memory)} MB free, need at least ${config.minFreeMemoryMb} MB; stop an idle sandbox (sbx stop <name>) or raise Docker Desktop's memory`,
    );
  }
}
