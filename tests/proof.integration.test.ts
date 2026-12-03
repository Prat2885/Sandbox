import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createSandbox,
  destroySandbox,
  execIn,
  labeledLeftovers,
  listMails,
  listOrders,
  listProducts,
  placeOrder,
  resetSandbox,
  sandboxJson,
  startTestController,
  stopTestController,
  TEST_URL,
  waitUntil,
  worktreeExists,
  type TestSandbox,
} from './helpers';

/**
 * Proof suite from the Phase 11 plan: real Docker, real Traefik, real sandboxes.
 * Run with: pnpm test:integration
 */
describe.sequential('sandbox proofs', () => {
  let a: TestSandbox;
  let b: TestSandbox;

  beforeAll(async () => {
    await startTestController();
  }, 90_000);

  afterAll(async () => {
    for (const name of ['proof-a', 'proof-b', 'proof-main', 'proof-feature', 'proof-ttl']) {
      await destroySandbox(name).catch(() => undefined);
    }
    await stopTestController();
  }, 5 * 60_000);

  it('creates two sandboxes for the shared proofs', async () => {
    a = await createSandbox({ name: 'proof-a', ttl: '45m' });
    b = await createSandbox({ name: 'proof-b', ttl: '45m' });
    expect(a.host).toBe('proof-a.localhost');
    expect(b.host).toBe('proof-b.localhost');
  }, 8 * 60_000);

  it('isolates networks and data between sandboxes', async () => {
    await placeOrder(a.host, { product_id: 1, email: 'only-a@proof.test' });
    const ordersA = await listOrders(a.host);
    const ordersB = await listOrders(b.host);
    expect(ordersA.length).toBeGreaterThan(0);
    expect(ordersB).toEqual([]);

    // A's private network cannot reach B's containers by compose project name.
    const reach = await execIn('proof-a', 'api', [
      'wget',
      '-q',
      '-T',
      '3',
      '-O',
      '-',
      'http://sbx-proof-b-api-1:3000/health',
    ]);
    expect(reach.code).not.toBe(0);
    expect(reach.output.toLowerCase()).toMatch(/bad address|can't connect|network unreachable|download timed out|failed/);
  });

  it('blocks outbound internet from inside a sandbox', async () => {
    const byName = await execIn('proof-a', 'api', ['wget', '-q', '-T', '5', '-O', '-', 'https://example.com']);
    expect(byName.code).not.toBe(0);
    expect(byName.output.toLowerCase()).toMatch(/bad address|can't connect|network unreachable|failed/);

    const byIp = await execIn('proof-a', 'api', ['wget', '-q', '-T', '5', '-O', '-', 'http://1.1.1.1']);
    expect(byIp.code).not.toBe(0);
    expect(byIp.output.toLowerCase()).toMatch(/network unreachable|can't connect|failed|bad address/);
  });

  it('keeps side effects (email) inside the sandbox that caused them', async () => {
    const beforeB = await listMails(b.mailHost);
    await placeOrder(a.host, { product_id: 2, email: 'mail-a@proof.test' });
    await waitUntil(
      'mail in proof-a Mailpit',
      async () => {
        const mail = await listMails(a.mailHost);
        return mail.subjects.some((s) => /order/i.test(s));
      },
      60_000,
      2_000,
    );
    const mailA = await listMails(a.mailHost);
    const mailB = await listMails(b.mailHost);
    expect(mailA.total).toBeGreaterThan(0);
    expect(mailA.subjects.some((s) => /order/i.test(s))).toBe(true);
    expect(mailB.total).toBe(beforeB.total);
  });

  it('resets the database back to freshly seeded data', async () => {
    await placeOrder(a.host, { product_id: 3, email: 'reset@proof.test' });
    expect((await listOrders(a.host)).length).toBeGreaterThan(0);
    const productsBefore = await listProducts(a.host);

    await resetSandbox('proof-a');

    expect(await listOrders(a.host)).toEqual([]);
    const productsAfter = await listProducts(a.host);
    expect(productsAfter.length).toBe(productsBefore.length);
    expect(productsAfter.length).toBeGreaterThan(0);

    await destroySandbox('proof-a');
    await destroySandbox('proof-b');
  }, 5 * 60_000);

  it('removes every Docker leftover and the worktree on teardown', async () => {
    const sandbox = await createSandbox({ name: 'proof-feature', branch: 'feature/discounts', ttl: '20m' });
    expect(sandbox.worktree).toBeTruthy();
    expect(worktreeExists('proof-feature')).toBe(true);
    expect((await labeledLeftovers('proof-feature')).containers.length).toBeGreaterThan(0);

    await destroySandbox('proof-feature');

    const left = await labeledLeftovers('proof-feature');
    expect(left.containers).toEqual([]);
    expect(left.networks).toEqual([]);
    expect(left.volumes).toEqual([]);
    expect(worktreeExists('proof-feature')).toBe(false);
  }, 6 * 60_000);

  it('runs two branches as two different /version responses', async () => {
    const main = await createSandbox({ name: 'proof-main', branch: 'main', ttl: '20m' });
    const feature = await createSandbox({ name: 'proof-feature', branch: 'feature/discounts', ttl: '20m' });
    try {
      const versionMain = await sandboxJson<{ branch: string; commit: string; sandbox: string }>(main.host, '/version');
      const versionFeature = await sandboxJson<{ branch: string; commit: string; sandbox: string }>(
        feature.host,
        '/version',
      );
      expect(versionMain.sandbox).toBe('proof-main');
      expect(versionFeature.sandbox).toBe('proof-feature');
      expect(versionMain.branch).toBe('main');
      expect(versionFeature.branch).toBe('feature/discounts');
      expect(versionMain.commit).not.toBe(versionFeature.commit);
      expect(versionMain.commit).toMatch(/^[0-9a-f]{7,40}$/i);
      expect(versionFeature.commit).toMatch(/^[0-9a-f]{7,40}$/i);
    } finally {
      await destroySandbox('proof-main');
      await destroySandbox('proof-feature');
    }
  }, 8 * 60_000);

  it('deletes a sandbox when its TTL expires', async () => {
    // TTL starts at create; create can take ~1m, so use 2m and wait for the reaper.
    await createSandbox({ name: 'proof-ttl', ttl: '2m' });
    await waitUntil(
      'proof-ttl removed by reaper',
      async () => {
        try {
          const res = await fetch(`${TEST_URL}/sandboxes/proof-ttl`);
          return res.status === 404;
        } catch {
          return false;
        }
      },
      5 * 60_000,
      5_000,
    );
    const left = await labeledLeftovers('proof-ttl');
    expect(left.containers).toEqual([]);
    expect(left.networks).toEqual([]);
    expect(left.volumes).toEqual([]);
  }, 7 * 60_000);
});
