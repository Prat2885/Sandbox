import { describe, expect, it } from 'vitest';
import {
  eventLine,
  expiresIn,
  formatBytes,
  formatCount,
  formatDuration,
  formatElapsed,
  primaryUrl,
  sourceOf,
  stateHint,
  table,
} from '../src/format';

describe('formatBytes', () => {
  it('uses KB below a megabyte and MB above', () => {
    expect(formatBytes(500)).toBe('1 KB');
    expect(formatBytes(8 * 1024 * 1024 + 300_000)).toBe('8.3 MB');
  });
});

describe('stateHint for database operations', () => {
  it('explains that the app is briefly stopped', () => {
    expect(stateHint({ name: 'a', state: 'restoring' })).toContain('restored');
    expect(stateHint({ name: 'a', state: 'snapshotting' })).toContain('saved');
  });
});

describe('stateHint for stopped sandboxes', () => {
  it('points at sbx start instead of recreate', () => {
    expect(stateHint({ name: 'alpha', state: 'stopped' })).toContain('sbx start alpha');
  });
});

describe('formatDuration', () => {
  it.each([
    [0, '0s'],
    [45_000, '45s'],
    [12 * 60_000, '12m'],
    [3 * 3_600_000, '3h'],
    [3 * 3_600_000 + 5 * 60_000, '3h 5m'],
    [2 * 86_400_000, '2d'],
    [2 * 86_400_000 + 4 * 3_600_000, '2d 4h'],
    [-5_000, '0s'],
  ])('%d ms -> %s', (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });
});

describe('formatElapsed', () => {
  it('keeps seconds after the first minute', () => {
    expect(formatElapsed(45_000)).toBe('45s');
    expect(formatElapsed(64_000)).toBe('1m 4s');
    expect(formatElapsed(750_000)).toBe('12m 30s');
  });
});

describe('expiresIn', () => {
  const now = Date.parse('2026-11-24T10:00:00Z');
  it('counts down before expiry', () => {
    expect(expiresIn('2026-11-24T12:30:00Z', now)).toBe('in 2h 30m');
  });
  it('says how long ago it expired', () => {
    expect(expiresIn('2026-11-23T08:00:00Z', now)).toBe('expired 1d 2h ago');
  });
  it('handles missing dates', () => {
    expect(expiresIn('', now)).toBe('-');
  });
});

describe('table', () => {
  it('pads columns to the widest cell and trims the last one', () => {
    expect(table(['NAME', 'STATE'], [['alpha', 'running'], ['b', 'stopped']])).toBe(
      ['NAME   STATE', 'alpha  running', 'b      stopped'].join('\n'),
    );
  });
});

describe('primaryUrl', () => {
  const urls = [
    { service: 'mail', host: 'mail.alpha.localhost', url: 'http://mail.alpha.localhost' },
    { service: 'api', host: 'alpha.localhost', url: 'http://alpha.localhost' },
  ];
  it('picks the bare <name>.localhost host even when it is not first', () => {
    expect(primaryUrl('alpha', urls)?.service).toBe('api');
  });
  it('falls back to the first URL', () => {
    expect(primaryUrl('beta', urls)?.service).toBe('mail');
    expect(primaryUrl('beta', [])).toBeUndefined();
  });
});

describe('eventLine', () => {
  it('aligns the type and indents extra lines under the message', () => {
    expect(eventLine('   +5s', 'failed', 'api exited\n  boom\n\n  at x')).toBe(
      ['   +5s  failed    api exited', '                     boom', '                     at x'].join('\n'),
    );
  });
});

describe('sourceOf', () => {
  it('describes where the code comes from', () => {
    expect(sourceOf({ branch: null, commit: null, mode: 'image' })).toBe('working folder');
    expect(sourceOf({ branch: null, commit: null, mode: 'mount' })).toBe('working folder (live)');
    expect(sourceOf({ branch: 'feature/x', commit: '0b5b23d6a1c2e3f4', mode: 'image' })).toBe('feature/x @ 0b5b23d');
  });
});

describe('formatCount and stateHint', () => {
  it('shows container counts, or ? when Docker was not reachable', () => {
    expect(formatCount({ running: 3, total: 4 })).toBe('3/4');
    expect(formatCount(null)).toBe('?');
  });
  it('only nags about sandboxes that need attention', () => {
    expect(stateHint({ name: 'alpha', state: 'running' })).toBeNull();
    expect(stateHint({ name: 'alpha', state: 'stopped' })).toContain('sbx start alpha');
    expect(stateHint({ name: 'alpha', state: 'failed' })).toContain('sbx logs alpha');
  });
});
