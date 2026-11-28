import { describe, expect, it } from 'vitest';
import { formatBytes, LABEL_RE, SEED_DB, snapshotDb } from '../src/snapshots';

describe('snapshot labels', () => {
  it('accepts short lowercase labels', () => {
    for (const label of ['a', 'before-checkout', 'v2']) expect(LABEL_RE.test(label)).toBe(true);
  });

  it('rejects labels that could not be database names', () => {
    for (const label of ['', '2fast', 'Upper', 'has space', 'semi;colon', 'x'.repeat(31)]) {
      expect(LABEL_RE.test(label)).toBe(false);
    }
  });

  it('maps labels to database names that never collide with the seed', () => {
    expect(snapshotDb('before-checkout')).toBe('sbx_snap_before_checkout');
    expect(snapshotDb('seed')).not.toBe(SEED_DB);
  });
});

describe('formatBytes', () => {
  it('rounds to a readable unit', () => {
    expect(formatBytes(2048)).toBe('2 KB');
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MB');
  });
});
