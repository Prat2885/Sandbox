import express, { type NextFunction, type Request, type Response } from 'express';
import { z, ZodError } from 'zod';
import { config } from './config';
import { dockerAvailable, spawnCompose } from './docker';
import { log } from './log';
import { findTraefik } from './networks';
import { startReaper } from './reaper';
import { ApiError, SandboxManager, type Operation } from './sandboxes';
import { StateStore } from './state';

const store = new StateStore(config.stateDb);
const manager = new SandboxManager(store);

const createBody = z
  .object({
    name: z.string().optional(),
    spec: z.string().min(1).optional(),
    ttl: z.string().optional(),
    branch: z.string().min(1).optional(),
    mode: z.enum(['image', 'mount']).optional(),
  })
  .strict();

const wantsWait = (req: Request) => req.query.wait === 'true';

/** Responds 202 immediately, or waits for the operation when ?wait=true. */
async function respond(req: Request, res: Response, op: Operation, after: () => unknown, okStatus: number) {
  if (!wantsWait(req)) {
    res.status(202).json(op.record);
    return;
  }
  await op.done;
  const result = await after();
  const failed = typeof result === 'object' && result !== null && 'status' in result && result.status === 'failed';
  res.status(failed ? 500 : okStatus).json(result);
}

const app = express();
app.use(express.json());

app.get('/health', async (_req, res) => {
  const docker = await dockerAvailable();
  const traefik = docker ? (await findTraefik().catch(() => null)) !== null : false;
  res.json({ status: 'ok', docker, traefik });
});

app.get('/sandboxes', async (_req, res) => {
  res.json(await manager.list());
});

app.get('/sandboxes/:name', async (req, res) => {
  res.json(await manager.describe(req.params.name));
});

app.get('/sandboxes/:name/events', (req, res) => {
  const after = z.coerce.number().int().min(0).default(0).parse(req.query.after);
  res.json(manager.events(req.params.name, after));
});

app.get('/sandboxes/:name/mocks', async (req, res) => {
  res.json(await manager.mocks(req.params.name));
});

const logsQuery = z
  .object({
    service: z.string().min(1).optional(),
    tail: z.coerce.number().int().min(1).max(5000).default(100),
    follow: z.enum(['true', 'false']).optional(),
  })
  .strict();

app.get('/sandboxes/:name/logs', async (req, res) => {
  const query = logsQuery.parse(req.query);
  const { project, file } = await manager.logTarget(req.params.name, query.service);
  const args = ['logs', '--no-color', '--tail', String(query.tail)];
  if (query.follow === 'true') args.push('--follow');
  if (query.service) args.push(query.service);

  const child = spawnCompose(project, file, args);
  res.status(200).type('text/plain; charset=utf-8');
  res.flushHeaders();
  child.stdout?.pipe(res, { end: false });
  child.stderr?.pipe(res, { end: false });
  child.on('error', (err) => res.end(`could not read logs: ${err.message}\n`));
  child.on('close', () => res.end());
  // Stops `logs --follow` when the client disconnects (e.g. Ctrl+C in the CLI).
  res.on('close', () => {
    if (child.exitCode === null) child.kill();
  });
});

app.post('/sandboxes', async (req, res) => {
  const body = createBody.parse(req.body ?? {});
  const op = await manager.create(body);
  await respond(req, res, op, () => manager.describe(op.record.name), 201);
});

app.post('/sandboxes/:name/reset', async (req, res) => {
  const op = await manager.reset(req.params.name);
  await respond(req, res, op, () => manager.describe(op.record.name), 200);
});

app.get('/sandboxes/:name/snapshots', async (req, res) => {
  res.json(await manager.listSnapshots(req.params.name));
});

const snapshotBody = z.object({ label: z.string() }).strict();

app.post('/sandboxes/:name/snapshots', async (req, res) => {
  const { label } = snapshotBody.parse(req.body ?? {});
  const op = await manager.snapshot(req.params.name, label);
  await respond(req, res, op, () => manager.describe(op.record.name), 201);
});

app.post('/sandboxes/:name/snapshots/:label/restore', async (req, res) => {
  const op = await manager.restore(req.params.name, req.params.label);
  await respond(req, res, op, () => manager.describe(op.record.name), 200);
});

app.delete('/sandboxes/:name/snapshots/:label', async (req, res) => {
  res.json(await manager.deleteSnapshot(req.params.name, req.params.label));
});

app.post('/sandboxes/:name/redeploy', async (req, res) => {
  const op = await manager.redeploy(req.params.name);
  await respond(req, res, op, () => manager.describe(op.record.name), 200);
});

const extendBody = z.object({ ttl: z.string() }).strict();

app.post('/sandboxes/:name/extend', async (req, res) => {
  const { ttl } = extendBody.parse(req.body ?? {});
  res.json(await manager.extend(req.params.name, ttl));
});

app.post('/sandboxes/:name/stop', async (req, res) => {
  res.json(await manager.stop(req.params.name));
});

app.post('/sandboxes/:name/start', async (req, res) => {
  const op = await manager.start(req.params.name);
  await respond(req, res, op, () => manager.describe(op.record.name), 200);
});

app.post('/prune', async (req, res) => {
  const body = z.object({ images: z.boolean().optional() }).strict().parse(req.body ?? {});
  res.json(await manager.prune(body));
});

app.delete('/sandboxes/:name', async (req, res) => {
  const { name } = req.params;
  const op = await manager.remove(name);
  await respond(
    req,
    res,
    op,
    async () => store.get(name) ?? { name, status: 'deleted', events: store.events(name, 20) },
    200,
  );
});

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof ApiError) {
    res.status(err.status).json({ error: err.code, message: err.message, details: err.details });
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json({
      error: 'invalid_request',
      message: 'request is invalid',
      details: err.issues.map((i) => `${i.path.join('.') || '(body)'}: ${i.message}`),
    });
    return;
  }
  if (err instanceof SyntaxError) {
    res.status(400).json({ error: 'invalid_json', message: 'request body is not valid JSON' });
    return;
  }
  log.error('request failed', { error: err instanceof Error ? err.stack : String(err) });
  res.status(500).json({ error: 'internal_error', message: err instanceof Error ? err.message : String(err) });
});

async function boot() {
  const interrupted = store.markInterrupted();
  if (interrupted.length > 0) {
    log.warn('marked sandboxes interrupted by a previous controller stop as failed', { sandboxes: interrupted });
  }

  const reconciled = await manager.reconcile();
  if (reconciled.stopped.length > 0) {
    log.warn('marked sandboxes whose containers were down as stopped', { sandboxes: reconciled.stopped });
  }

  const watching = manager.resumeWatching();
  if (watching.length > 0) log.info('watching live-code sandboxes for changes', { sandboxes: watching });

  startReaper(manager);

  app.listen(config.port, config.host, () => {
    log.info('sbx controller listening', { url: `http://${config.host}:${config.port}`, state: config.stateDb });
  });
}

boot().catch((err) => {
  log.error('controller failed to start', { error: err instanceof Error ? err.stack : String(err) });
  process.exit(1);
});
