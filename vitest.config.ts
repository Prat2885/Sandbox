import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // .sbx holds branch checkouts (full copies of this repo) that must not be tested as part of it.
    exclude: [...configDefaults.exclude, '.sbx/**'],
  },
});
