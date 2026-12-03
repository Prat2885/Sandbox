import { describe, expect, it } from 'vitest';
import { sandboxFromHost } from '../src/reaper';

describe('sandboxFromHost', () => {
  const known = new Set(['alpha', 'feature-discounts']);

  it('matches the primary host and service-prefixed hosts', () => {
    expect(sandboxFromHost('alpha.localhost', known)).toBe('alpha');
    expect(sandboxFromHost('mail.alpha.localhost', known)).toBe('alpha');
    expect(sandboxFromHost('feature-discounts.localhost', known)).toBe('feature-discounts');
    expect(sandboxFromHost('api.feature-discounts.localhost:80', known)).toBe('feature-discounts');
  });

  it('ignores unknown hosts and the platform dashboard', () => {
    expect(sandboxFromHost('beta.localhost', known)).toBeNull();
    expect(sandboxFromHost('traefik.localhost', known)).toBeNull();
    expect(sandboxFromHost('example.com', known)).toBeNull();
  });
});
