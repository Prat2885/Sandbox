import { parseArgs, type ParseArgsConfig } from 'node:util';
import { ApiFailure, ControllerDown } from './client';
import {
  deleteSnapshot,
  doctor,
  down,
  exec,
  extend,
  logs,
  ls,
  mocks,
  open,
  prune,
  redeploy,
  repoRoot,
  reset,
  restore,
  snapshot,
  snapshots,
  start,
  status,
  stop,
  up,
} from './commands';

const HELP = `sbx: throwaway copies of your app, one per name

usage: sbx <command> [arguments]

  up <name> [--ttl 4h] [--spec file] [-d]   create a sandbox from the working folder (-d: don't wait)
  up [name] --branch <branch>                create one from a git branch's latest commit
  up <name> --live                           live code: mount the source, restart on every save
  redeploy <name>                            move a branch sandbox to the branch's newest commit
  reset <name>                               put the database back to freshly seeded data
  snapshot <name> <label> [--delete]         save the database as <label> (--delete: remove it)
  restore <name> <label>                     put the database back to a saved snapshot
  snapshots <name>                           list a sandbox's snapshots
  ls                                         list sandboxes
  status <name>                              URLs, containers and recent events of one sandbox
  logs <name> [service] [-f] [--tail 100]    show logs (-f: keep following)
  mocks <name>                               what the app sent to its fake services (payments, email)
  exec <name> <service> [-- command]         run a command in a container (default: a shell)
  open <name> [service]                      open the sandbox in the browser
  extend <name> --ttl 2h                     give a sandbox more time before it expires
  stop <name>                                stop containers but keep the data
  start <name>                               bring a stopped sandbox back
  down <name>                                delete a sandbox and everything it created
  prune [--images]                           remove leftovers with no matching sandbox
  doctor                                     check Docker, Traefik and the controller
  help                                       show this help

examples
  sbx up alpha
  sbx up --branch feature/discounts      (named feature-discounts)
  sbx redeploy feature-discounts
  sbx snapshot alpha before-checkout
  sbx restore alpha before-checkout
  sbx extend alpha --ttl 2h
  sbx stop alpha
  sbx start alpha
  sbx logs alpha api -f
  sbx mocks alpha
  sbx exec alpha api -- wget -qO- https://example.com   (fails: sandboxes have no internet)
  sbx prune --images
  sbx down alpha`;

class UsageError extends Error {}

interface Command {
  usage: string;
  options?: ParseArgsConfig['options'];
  /** [min, max] positional arguments. */
  positionals: [number, number];
  /** Skip option parsing and pass the arguments through as-is (for commands that wrap another command). */
  raw?: boolean;
  run(args: string[], values: Record<string, string | boolean | undefined>): Promise<number>;
}

const commands: Record<string, Command> = {
  up: {
    usage:
      'sbx up <name> | sbx up [name] --branch <branch>   [--live] [--ttl 4h] [--spec path/to/sandbox.yaml] [-d|--detach]',
    options: {
      ttl: { type: 'string' },
      spec: { type: 'string' },
      branch: { type: 'string', short: 'b' },
      live: { type: 'boolean' },
      detach: { type: 'boolean', short: 'd' },
    },
    positionals: [0, 1],
    run: ([name], v) => {
      const branch = v.branch as string | undefined;
      if (!name && !branch) throw new UsageError('give a sandbox name, or --branch to name it after the branch');
      return up(name, {
        ttl: v.ttl as string | undefined,
        spec: v.spec as string | undefined,
        branch,
        live: Boolean(v.live),
        detach: Boolean(v.detach),
      });
    },
  },
  redeploy: { usage: 'sbx redeploy <name>', positionals: [1, 1], run: ([name]) => redeploy(name!) },
  reset: { usage: 'sbx reset <name>', positionals: [1, 1], run: ([name]) => reset(name!) },
  snapshot: {
    usage: 'sbx snapshot <name> <label> [--delete]',
    options: { delete: { type: 'boolean' } },
    positionals: [2, 2],
    run: ([name, label], v) => (v.delete ? deleteSnapshot(name!, label!) : snapshot(name!, label!)),
  },
  restore: { usage: 'sbx restore <name> <label>', positionals: [2, 2], run: ([name, label]) => restore(name!, label!) },
  snapshots: { usage: 'sbx snapshots <name>', positionals: [1, 1], run: ([name]) => snapshots(name!) },
  ls: { usage: 'sbx ls', positionals: [0, 0], run: () => ls() },
  status: { usage: 'sbx status <name>', positionals: [1, 1], run: ([name]) => status(name!) },
  logs: {
    usage: 'sbx logs <name> [service] [-f|--follow] [--tail N]',
    options: { follow: { type: 'boolean', short: 'f' }, tail: { type: 'string' } },
    positionals: [1, 2],
    run: ([name, service], v) => {
      const tail = v.tail === undefined ? 100 : Number(v.tail);
      if (!Number.isInteger(tail) || tail < 1) throw new UsageError('--tail must be a whole number above 0');
      return logs(name!, service, { follow: Boolean(v.follow), tail });
    },
  },
  mocks: { usage: 'sbx mocks <name>', positionals: [1, 1], run: ([name]) => mocks(name!) },
  exec: {
    usage: 'sbx exec <name> <service> [-- command [args...]]',
    positionals: [2, Infinity],
    raw: true,
    run: ([name, service, ...command]) => exec(name!, service!, command[0] === '--' ? command.slice(1) : command),
  },
  open: { usage: 'sbx open <name> [service]', positionals: [1, 2], run: ([name, service]) => open(name!, service) },
  extend: {
    usage: 'sbx extend <name> --ttl 2h',
    options: { ttl: { type: 'string' } },
    positionals: [1, 1],
    run: ([name], v) => {
      if (!v.ttl) throw new UsageError('usage: sbx extend <name> --ttl 2h');
      return extend(name!, v.ttl as string);
    },
  },
  stop: { usage: 'sbx stop <name>', positionals: [1, 1], run: ([name]) => stop(name!) },
  start: { usage: 'sbx start <name>', positionals: [1, 1], run: ([name]) => start(name!) },
  prune: {
    usage: 'sbx prune [--images]',
    options: { images: { type: 'boolean' } },
    positionals: [0, 0],
    run: (_args, v) => prune({ images: Boolean(v.images) }),
  },
  down: { usage: 'sbx down <name>', positionals: [1, 1], run: ([name]) => down(name!) },
  doctor: { usage: 'sbx doctor', positionals: [0, 0], run: () => doctor() },
};
commands.rm = commands.down!;
commands.list = commands.ls!;

function printError(err: unknown) {
  if (err instanceof ControllerDown) {
    console.error(`error: ${err.message}`);
    console.error(`  start it in a separate terminal, from ${repoRoot}: pnpm controller`);
    console.error('  then check everything with: sbx doctor');
  } else if (err instanceof ApiFailure) {
    const name = /sandbox '([^']+)'/.exec(err.message)?.[1] ?? /sbx\.name=([a-z0-9-]+)/.exec(err.message)?.[1];
    if (err.code === 'exists_unmanaged' && name) {
      console.error(`error: Docker still has leftovers tagged with '${name}' from outside the controller`);
      console.error(`  clean them up with: sbx down ${name}`);
    } else if (Array.isArray(err.details) && err.details.every((d) => typeof d === 'string')) {
      // The message repeats the details after its first line.
      console.error(`error: ${err.message.split('\n')[0]}`);
      for (const detail of err.details) console.error(`  - ${detail}`);
    } else {
      console.error(`error: ${err.message}`);
    }
    if (err.code === 'docker_unavailable' || err.code === 'platform_down') console.error('  check everything with: sbx doctor');
  } else {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function main(argv: string[]): Promise<number> {
  const [name, ...rest] = argv;
  if (!name || name === 'help' || name === '--help' || name === '-h') {
    console.log(HELP);
    return 0;
  }
  const command = commands[name];
  if (!command) throw new UsageError(`unknown command '${name}'; run sbx help`);
  if (command.raw) {
    if (rest.length < command.positionals[0] || rest[0] === '--help' || rest[0] === '-h') {
      throw new UsageError(`usage: ${command.usage}`);
    }
    return command.run(rest, {});
  }

  let parsed;
  try {
    parsed = parseArgs({ args: rest, options: { ...command.options, help: { type: 'boolean', short: 'h' } }, allowPositionals: true });
  } catch (err) {
    const message = (err as Error).message;
    const unknown = /^Unknown option '([^']+)'/.exec(message);
    throw new UsageError(`${unknown ? `unknown option '${unknown[1]}'` : message}\nusage: ${command.usage}`);
  }
  if (parsed.values.help) {
    console.log(`usage: ${command.usage}`);
    return 0;
  }
  const [min, max] = command.positionals;
  if (parsed.positionals.length < min || parsed.positionals.length > max) {
    throw new UsageError(`usage: ${command.usage}`);
  }
  return command.run(parsed.positionals, parsed.values as Record<string, string | boolean | undefined>);
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    if (err instanceof UsageError) {
      console.error(err.message);
      process.exitCode = 2;
      return;
    }
    printError(err);
    process.exitCode = 1;
  },
);
