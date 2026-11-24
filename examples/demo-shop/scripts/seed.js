import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { pool } from '../lib/db.js';
import { log } from '../lib/log.js';

const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'seed', 'seed.sql');

try {
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM products');
  if (rows[0].n > 0) {
    log.info('seed skipped, products already present', { products: rows[0].n });
  } else {
    await pool.query(await readFile(file, 'utf8'));
    log.info('seed applied');
  }
} finally {
  await pool.end();
}
