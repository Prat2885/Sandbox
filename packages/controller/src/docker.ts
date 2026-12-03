import { execFile, spawn, type ChildProcess } from 'node:child_process';

export class CommandError extends Error {
  constructor(
    readonly command: string,
    readonly exitCode: number | string | null,
    readonly stdout: string,
    readonly stderr: string,
  ) {
    const output = (stderr.trim() || stdout.trim()).split('\n').slice(-8).join('\n');
    super(`'${command}' failed (exit ${exitCode ?? 'unknown'})${output ? `:\n${output}` : ''}`);
    this.name = 'CommandError';
  }
}

export interface RunOptions {
  timeoutMs?: number;
}

export function docker(args: string[], opts: RunOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'docker',
      args,
      { maxBuffer: 32 * 1024 * 1024, timeout: opts.timeoutMs ?? 5 * 60_000, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          const code = (err as NodeJS.ErrnoException & { code?: number | string }).code ?? null;
          reject(new CommandError(`docker ${args.join(' ')}`, code, String(stdout), String(stderr)));
        } else {
          resolve(String(stdout));
        }
      },
    );
  });
}

/** Like docker(), but keeps stderr too (docker logs writes there). */
export function dockerCombined(args: string[], opts: RunOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'docker',
      args,
      { maxBuffer: 32 * 1024 * 1024, timeout: opts.timeoutMs ?? 5 * 60_000, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          const code = (err as NodeJS.ErrnoException & { code?: number | string }).code ?? null;
          reject(new CommandError(`docker ${args.join(' ')}`, code, String(stdout), String(stderr)));
        } else {
          resolve(`${stdout}${stderr}`);
        }
      },
    );
  });
}

export function compose(project: string, file: string, args: string[], opts?: RunOptions): Promise<string> {
  return docker(['compose', '-p', project, '-f', file, ...args], opts);
}

/** Starts a long-running compose command (such as `logs -f`) whose output is streamed, not buffered. */
export function spawnCompose(project: string, file: string, args: string[]): ChildProcess {
  return spawn('docker', ['compose', '-p', project, '-f', file, ...args], { windowsHide: true });
}

/** Splits command output into non-empty trimmed lines. */
export function lines(output: string): string[] {
  return output
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

export async function imageExists(tag: string): Promise<boolean> {
  try {
    await docker(['image', 'inspect', '--format', '{{.Id}}', tag], { timeoutMs: 20_000 });
    return true;
  } catch {
    return false;
  }
}

export async function dockerAvailable(): Promise<boolean> {
  try {
    const version = await docker(['info', '--format', '{{.ServerVersion}}'], { timeoutMs: 20_000 });
    return version.trim().length > 0;
  } catch {
    return false;
  }
}
