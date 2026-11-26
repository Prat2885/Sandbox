import { execFile } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { CommandError } from './docker';

function git(args: string[], cwd: string, timeoutMs = 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const code = (err as NodeJS.ErrnoException & { code?: number | string }).code ?? null;
        reject(new CommandError(`git ${args.join(' ')}`, code, String(stdout), String(stderr)));
      } else {
        resolve(String(stdout).trim());
      }
    });
  });
}

/** The top folder of the git repo containing `dir`, or null if it isn't in one. */
export async function repoTop(dir: string): Promise<string | null> {
  try {
    return await git(['rev-parse', '--show-toplevel'], dir);
  } catch {
    return null;
  }
}

export interface ResolvedBranch {
  /** The ref that matched, e.g. refs/heads/feature/x or refs/remotes/origin/feature/x. */
  ref: string;
  sha: string;
}

/** Finds a branch's latest commit: the local branch first, then origin's copy. Null if neither exists. */
export async function resolveBranch(repo: string, branch: string): Promise<ResolvedBranch | null> {
  try {
    await git(['check-ref-format', '--branch', branch], repo);
  } catch {
    return null;
  }
  for (const ref of [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]) {
    try {
      return { ref, sha: await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], repo) };
    } catch {
      // try the next place
    }
  }
  return null;
}

export async function localBranches(repo: string): Promise<string[]> {
  const out = await git(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], repo).catch(() => '');
  return out.split('\n').map((l) => l.trim()).filter(Boolean);
}

export async function commitSubject(repo: string, sha: string): Promise<string> {
  return git(['log', '-1', '--format=%s', sha], repo).catch(() => '');
}

/** Checks out `sha` into its own folder without touching the main working copy. */
export async function addWorktree(repo: string, dir: string, sha: string): Promise<void> {
  if (existsSync(dir)) await removeWorktree(repo, dir);
  await git(['worktree', 'add', '--detach', '--force', dir, sha], repo);
}

/** Moves an existing worktree to another commit, discarding any edits made inside it. */
export async function checkoutWorktree(dir: string, sha: string): Promise<void> {
  await git(['checkout', '--detach', '--force', sha], dir);
  await git(['clean', '-fdq'], dir);
}

export async function removeWorktree(repo: string, dir: string): Promise<void> {
  await git(['worktree', 'remove', '--force', dir], repo).catch(() => undefined);
  rmSync(dir, { recursive: true, force: true });
  await git(['worktree', 'prune'], repo).catch(() => undefined);
}
