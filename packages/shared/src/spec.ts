import { z } from 'zod';
import { findLiveSecret } from './secrets';
import { isDuration, isMemory, parseMemoryMb } from './units';

export const MOCK_TYPES = ['mailpit', 'http-mock', 'wiremock', 'localstack'] as const;
export type MockType = (typeof MOCK_TYPES)[number];

/** Memory the platform assigns when a service or mock doesn't set its own. */
export const DEFAULT_SERVICE_MEMORY = '256m';
export const MOCK_DEFAULT_MEMORY: Record<MockType, string> = {
  mailpit: '64m',
  'http-mock': '64m',
  wiremock: '256m',
  localstack: '512m',
};

export const NAME_RE = /^[a-z][a-z0-9-]{0,29}$/;
export const NAME_HINT =
  'must start with a lowercase letter and use only lowercase letters, digits or dashes (max 30 characters)';

/** A valid sandbox name derived from a git branch: feature/Discounts_v2 -> feature-discounts-v2. */
export function nameFromBranch(branch: string): string {
  let name = branch
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!/^[a-z]/.test(name)) name = `b-${name}`;
  return name.slice(0, 30).replace(/-+$/, '');
}

const name = z.string().regex(NAME_RE, NAME_HINT);
const memory = z.string().refine(isMemory, 'must look like 256m or 1g');
const duration = z.string().refine(isDuration, 'must look like 30m, 4h or 2d');
const command = z.array(z.string().min(1)).nonempty();
const envValue = z.union([z.string(), z.number(), z.boolean()]).transform(String);
const absolutePath = z.string().startsWith('/', 'must be an absolute container path');

const build = z
  .union([
    z.string().min(1),
    z.object({ context: z.string().min(1), dockerfile: z.string().min(1).optional() }).strict(),
  ])
  .transform((b) => (typeof b === 'string' ? { context: b } : b));

const healthcheck = z
  .object({
    path: z.string().startsWith('/', 'must start with /').optional(),
    command: command.optional(),
  })
  .strict()
  .refine((h) => (h.path === undefined) !== (h.command === undefined), {
    message: 'set exactly one of path (HTTP check) or command',
  });

const service = z
  .object({
    build: build.optional(),
    image: z.string().min(1).optional(),
    command: command.optional(),
    port: z.number().int().min(1).max(65535).optional(),
    expose: z.boolean().default(false),
    env: z.record(z.string(), envValue).default({}),
    healthcheck: healthcheck.optional(),
    depends_on: z.array(z.string()).default([]),
    volumes: z.record(name, z.string().startsWith('/', 'mount path must be absolute')).default({}),
    memory: memory.optional(),
  })
  .strict();

const mock = z
  .object({
    type: z.enum(MOCK_TYPES),
    expose: z.boolean().default(false),
    stubs: z.string().min(1).optional(),
    services: z.array(z.string().min(1)).optional(),
  })
  .strict();

const dataStep = z.object({ service: z.string(), command }).strict();

const data = z
  .object({
    database: z
      .object({
        service: z.string(),
        engine: z.literal('postgres'),
        name: z.string().min(1),
        user: z.string().min(1),
      })
      .strict(),
    migrate: dataStep.optional(),
    seed: dataStep.optional(),
    snapshot_after_seed: z.boolean().default(true),
  })
  .strict();

export const sandboxSpecSchema = z
  .object({
    version: z.literal(1),
    name,
    primary: z.string().optional(),
    build: z
      .object({
        mode: z.enum(['image', 'mount']).default('image'),
        /** Used in mount mode: where the source folder goes, and image folders it must not hide. */
        mount: z
          .object({
            target: absolutePath.default('/app'),
            keep: z.array(absolutePath).default(['/app/node_modules']),
          })
          .strict()
          .default({}),
      })
      .strict()
      .default({}),
    services: z
      .record(name, service)
      .refine((s) => Object.keys(s).length > 0, 'at least one service is required'),
    mocks: z.record(name, mock).default({}),
    /** Sandboxes can't reach the internet unless the spec opts in. */
    network: z.object({ internet: z.boolean().default(false) }).strict().default({}),
    data: data.optional(),
    limits: z
      .object({ memory: memory.default('1g'), ttl: duration.default('4h') })
      .strict()
      .default({}),
  })
  .strict()
  .superRefine((spec, ctx) => {
    const issue = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });

    const serviceNames = Object.keys(spec.services);
    const mockNames = Object.keys(spec.mocks);
    const allNames = new Set([...serviceNames, ...mockNames]);

    for (const mockName of mockNames) {
      if (serviceNames.includes(mockName)) {
        issue(['mocks', mockName], `'${mockName}' is already used as a service name`);
      }
    }

    for (const [svcName, svc] of Object.entries(spec.services)) {
      const at = ['services', svcName];
      if (!svc.build === !svc.image) {
        issue(at, 'set exactly one of build or image');
      }
      if (svc.expose && svc.port === undefined) {
        issue([...at, 'port'], 'is required when expose is true');
      }
      if (svc.healthcheck?.path && svc.port === undefined) {
        issue([...at, 'port'], 'is required for an HTTP (path) healthcheck');
      }
      svc.depends_on.forEach((dep, i) => {
        if (dep === svcName) issue([...at, 'depends_on', i], 'a service cannot depend on itself');
        else if (!allNames.has(dep)) issue([...at, 'depends_on', i], `'${dep}' is not a service or mock`);
      });
      for (const [key, value] of Object.entries(svc.env)) {
        const secret = findLiveSecret(value);
        if (secret) {
          issue(
            [...at, 'env', key],
            `looks like ${secret.kind} (${secret.masked}); sandboxes must never get live credentials, so use a test key or point the app at a mock`,
          );
        }
      }
    }

    for (const [mockName, m] of Object.entries(spec.mocks)) {
      const at = ['mocks', mockName];
      const needsStubs = m.type === 'http-mock' || m.type === 'wiremock';
      if (needsStubs && !m.stubs) issue([...at, 'stubs'], `is required for type ${m.type}`);
      if (!needsStubs && m.stubs) issue([...at, 'stubs'], `is only allowed for http-mock or wiremock`);
      if (m.type !== 'localstack' && m.services) issue([...at, 'services'], 'is only allowed for localstack');
    }

    spec.build.mount.keep.forEach((keep, i) => {
      if (!keep.startsWith(`${spec.build.mount.target.replace(/\/+$/, '')}/`)) {
        issue(['build', 'mount', 'keep', i], `must be inside the mount target ${spec.build.mount.target}`);
      }
    });

    if (spec.primary !== undefined) {
      const target = spec.services[spec.primary];
      if (!target) issue(['primary'], `'${spec.primary}' is not a service`);
      else if (!target.expose) issue(['primary'], `service '${spec.primary}' must have expose: true`);
    }

    if (spec.data) {
      const steps = { database: spec.data.database, migrate: spec.data.migrate, seed: spec.data.seed };
      for (const [step, value] of Object.entries(steps)) {
        if (value && !spec.services[value.service]) {
          issue(['data', step, 'service'], `'${value.service}' is not a service`);
        }
      }
    }

    // Malformed memory values already have their own issue; the total can't be computed.
    const serviceMemory = Object.values(spec.services).map((s) => s.memory ?? DEFAULT_SERVICE_MEMORY);
    if (![...serviceMemory, spec.limits.memory].every(isMemory)) return;

    const totalMb =
      serviceMemory.reduce((sum, m) => sum + parseMemoryMb(m), 0) +
      Object.values(spec.mocks).reduce((sum, m) => sum + parseMemoryMb(MOCK_DEFAULT_MEMORY[m.type]), 0);
    const limitMb = parseMemoryMb(spec.limits.memory);
    if (totalMb > limitMb) {
      issue(
        ['limits', 'memory'],
        `services and mocks need ${totalMb}m in total but the limit is ${spec.limits.memory}; raise the limit or lower service memory`,
      );
    }
  });

export type SandboxSpec = z.infer<typeof sandboxSpecSchema>;
export type ServiceSpec = SandboxSpec['services'][string];
export type MockSpec = SandboxSpec['mocks'][string];
