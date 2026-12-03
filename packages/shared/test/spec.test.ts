import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadSpec, NAME_RE, nameFromBranch, parseSpec, SpecError } from '../src/index';
import { parseDurationMs, parseMemoryMb } from '../src/units';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const demoSpec = path.join(repoRoot, 'examples/demo-shop/sandbox.yaml');

const minimal = `
version: 1
name: app
services:
  web:
    image: nginx:alpine
`;

function problemsOf(text: string): string[] {
  try {
    parseSpec(text);
  } catch (err) {
    if (err instanceof SpecError) return err.problems;
    throw err;
  }
  throw new Error('expected the spec to be rejected');
}

describe('demo-shop sandbox.yaml', () => {
  it('is valid and resolves its build folder', () => {
    const { spec, dir } = loadSpec(demoSpec);
    expect(spec.name).toBe('demo-shop');
    expect(spec.primary).toBe('api');
    expect(Object.keys(spec.services)).toEqual(['db', 'api', 'worker']);
    expect(spec.mocks.mail?.type).toBe('mailpit');
    expect(spec.services.api?.build).toEqual({ context: '.' });
    expect(dir).toBe(path.dirname(demoSpec));
  });

  it('turns numeric env values into strings', () => {
    const { spec } = loadSpec(demoSpec);
    expect(spec.services.worker?.env.SMTP_PORT).toBe('1025');
  });
});

describe('defaults', () => {
  it('fills in build mode, limits, env and depends_on', () => {
    const spec = parseSpec(minimal);
    expect(spec.build.mode).toBe('image');
    expect(spec.limits).toEqual({ memory: '1g', ttl: '4h' });
    expect(spec.services.web?.expose).toBe(false);
    expect(spec.services.web?.env).toEqual({});
    expect(spec.services.web?.depends_on).toEqual([]);
    expect(spec.mocks).toEqual({});
    expect(spec.build.mount).toEqual({ target: '/app', keep: ['/app/node_modules'] });
  });
});

describe('mount settings', () => {
  it('accepts custom mount folders', () => {
    const spec = parseSpec(`${minimal}build:\n  mode: mount\n  mount:\n    target: /srv\n    keep: [/srv/vendor]\n`);
    expect(spec.build).toEqual({ mode: 'mount', mount: { target: '/srv', keep: ['/srv/vendor'] } });
  });

  it('rejects kept folders outside the mount target', () => {
    expect(problemsOf(`${minimal}build:\n  mount:\n    target: /srv\n    keep: [/app/node_modules]\n`)).toContain(
      'build.mount.keep.0: must be inside the mount target /srv',
    );
  });
});

describe('nameFromBranch', () => {
  it.each([
    ['feature/discounts', 'feature-discounts'],
    ['Feature/Big_Change.v2', 'feature-big-change-v2'],
    ['123-hotfix', 'b-123-hotfix'],
    ['dependabot/npm_and_yarn/express-5.1.0-and-more-stuff', 'dependabot-npm-and-yarn-expres'],
    ['main', 'main'],
  ])('%s -> %s', (branch, name) => {
    expect(nameFromBranch(branch)).toBe(name);
    expect(name).toMatch(NAME_RE);
  });
});

describe('readable errors', () => {
  it('reports YAML syntax errors with a line number', () => {
    const [problem] = problemsOf('version: 1\nservices:\n  web: [unclosed\n');
    expect(problem).toMatch(/^line \d+, column \d+:/);
  });

  it('rejects an empty file', () => {
    expect(problemsOf('')).toEqual([
      'file is empty or is not a YAML mapping (expected keys like version, name, services)',
    ]);
  });

  it('names missing required fields', () => {
    expect(problemsOf('version: 1\nname: app\n')).toEqual(['services: is required']);
  });

  it('catches typos as unknown fields', () => {
    expect(problemsOf(`${minimal}    exose: true\n`)).toEqual(["services.web: unknown field 'exose'"]);
  });

  it('explains wrong types', () => {
    expect(problemsOf(`${minimal}    port: "80"\n`)).toEqual(['services.web.port: must be a number (got string)']);
  });

  it('lists allowed mock types', () => {
    const text = `${minimal}mocks:\n  mail:\n    type: sendgrid\n`;
    expect(problemsOf(text)).toEqual([
      "mocks.mail.type: must be one of mailpit, http-mock, wiremock, localstack (got 'sendgrid')",
    ]);
  });

  it('rejects names that are not URL-safe', () => {
    const [problem] = problemsOf(minimal.replace('name: app', 'name: My_App'));
    expect(problem).toMatch(/^name: must start with a lowercase letter/);
  });

  it('rejects the wrong spec version', () => {
    expect(problemsOf(minimal.replace('version: 1', 'version: 2'))).toEqual(['version: must be 1']);
  });

  it('rejects bad memory and duration formats', () => {
    const text = `${minimal}limits:\n  memory: 2GB\n  ttl: forever\n`;
    expect(problemsOf(text)).toEqual([
      'limits.memory: must look like 256m or 1g',
      'limits.ttl: must look like 30m, 4h or 2d',
    ]);
  });

  it('reports a bad service memory value without crashing the memory total check', () => {
    expect(problemsOf(`${minimal}    memory: lots\n`)).toEqual(['services.web.memory: must look like 256m or 1g']);
  });
});

describe('cross-field rules', () => {
  it('requires exactly one of build or image', () => {
    const both = `${minimal}    build: .\n`;
    const neither = 'version: 1\nname: app\nservices:\n  web:\n    port: 80\n';
    expect(problemsOf(both)).toEqual(['services.web: set exactly one of build or image']);
    expect(problemsOf(neither)).toEqual(['services.web: set exactly one of build or image']);
  });

  it('requires a port for exposed services', () => {
    expect(problemsOf(`${minimal}    expose: true\n`)).toEqual(['services.web.port: is required when expose is true']);
  });

  it('checks that primary is an exposed service', () => {
    expect(problemsOf(`${minimal}primary: api\n`)).toEqual(["primary: 'api' is not a service"]);
    expect(problemsOf(`${minimal}primary: web\n`)).toEqual(["primary: service 'web' must have expose: true"]);
  });

  it('checks depends_on targets', () => {
    expect(problemsOf(`${minimal}    depends_on: [db, web]\n`)).toEqual([
      "services.web.depends_on.0: 'db' is not a service or mock",
      'services.web.depends_on.1: a service cannot depend on itself',
    ]);
  });

  it('accepts depending on a mock', () => {
    const text = `${minimal}    depends_on: [mail]\nmocks:\n  mail:\n    type: mailpit\n`;
    expect(() => parseSpec(text)).not.toThrow();
  });

  it('rejects a mock with the same name as a service', () => {
    const text = `${minimal}mocks:\n  web:\n    type: mailpit\n`;
    expect(problemsOf(text)).toEqual(["mocks.web: 'web' is already used as a service name"]);
  });

  it('requires stubs for http-mock and wiremock only', () => {
    const missing = `${minimal}mocks:\n  payments:\n    type: http-mock\n`;
    const misplaced = `${minimal}mocks:\n  mail:\n    type: mailpit\n    stubs: ./stubs\n`;
    expect(problemsOf(missing)).toEqual(['mocks.payments.stubs: is required for type http-mock']);
    expect(problemsOf(misplaced)).toEqual(['mocks.mail.stubs: is only allowed for http-mock or wiremock']);
  });

  it('checks data steps point at real services', () => {
    const text = `${minimal}data:\n  database: { service: db, engine: postgres, name: app, user: app }\n`;
    expect(problemsOf(text)).toEqual(["data.database.service: 'db' is not a service"]);
  });

  it('checks services and mocks fit in the memory limit', () => {
    const text = `${minimal}    memory: 900m\nmocks:\n  mail:\n    type: mailpit\nlimits:\n  memory: 768m\n`;
    expect(problemsOf(text)).toEqual([
      'limits.memory: services and mocks need 964m in total but the limit is 768m; raise the limit or lower service memory',
    ]);
  });
});

describe('path checks', () => {
  it('reports a missing spec file', () => {
    expect(() => loadSpec(path.join(repoRoot, 'nope/sandbox.yaml'))).toThrow(SpecError);
  });
});

describe('units', () => {
  it('parses memory and durations', () => {
    expect(parseMemoryMb('256m')).toBe(256);
    expect(parseMemoryMb('1g')).toBe(1024);
    expect(parseDurationMs('30m')).toBe(30 * 60_000);
    expect(parseDurationMs('4h')).toBe(4 * 3_600_000);
    expect(parseDurationMs('2d')).toBe(2 * 86_400_000);
  });
});

describe('live-secrets guard', () => {
  const withEnv = (key: string, value: string) => `${minimal}    env:\n      ${key}: "${value}"\n`;
  // Assembled at runtime so GitHub push protection doesn't mistake these fake keys for real ones.
  const fakeKey = (prefix: string, body: string) => [prefix, 'live', body].join('_');

  it('rejects live keys and masks the value in the message', () => {
    const problems = problemsOf(withEnv('STRIPE_KEY', fakeKey('sk', '51HxyzABCDEF1234567890wxyz')));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^services\.web\.env\.STRIPE_KEY: looks like a live Stripe key \(sk_live_\u2026wxyz\)/);
    expect(problems[0]).not.toContain('51HxyzABCDEF');
  });

  it('recognises other providers', () => {
    expect(problemsOf(withEnv('AWS_ACCESS_KEY_ID', 'AKIAIOSFODNN7EXAMPLE'))[0]).toMatch(/an AWS access key/);
    expect(problemsOf(withEnv('RAZORPAY_KEY', fakeKey('rzp', 'ABCDEFGHIJKLMN')))[0]).toMatch(/Razorpay/);
    expect(problemsOf(withEnv('GH', `ghp_${'a'.repeat(36)}`))[0]).toMatch(/GitHub/);
  });

  it('allows test-mode keys and ordinary values', () => {
    for (const value of ['sk_test_51HxyzABCDEF1234567890', 'rzp_test_ABCDEFGHIJKLMN', 'postgres://app:app@db/app']) {
      expect(() => parseSpec(withEnv('KEY', value))).not.toThrow();
    }
  });
});

describe('network', () => {
  it('blocks the internet unless the spec opts in', () => {
    expect(parseSpec(minimal).network.internet).toBe(false);
    expect(parseSpec(`${minimal}network:\n  internet: true\n`).network.internet).toBe(true);
  });
});
