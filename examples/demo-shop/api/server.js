import express from 'express';
import { pool } from '../lib/db.js';
import { log } from '../lib/log.js';
import { charge } from '../lib/payments.js';

const app = express();
app.use(express.json());

app.get('/', (req, res) => {
  const base = `${req.protocol}://${req.get('host')}`;
  res.json({
    app: 'demo-shop',
    sandbox: process.env.SANDBOX_NAME ?? null,
    branch: process.env.GIT_BRANCH ?? 'unknown',
    endpoints: {
      health: `${base}/health`,
      version: `${base}/version`,
      products: `${base}/products`,
      orders: `${base}/orders`,
      place_order: `POST ${base}/orders {"product_id": 1, "quantity": 1, "email": "you@example.com", "card": "4242424242424242"}`,
    },
    test_cards: {
      '4242424242424242': 'payment succeeds',
      '4000000000000002': 'card declined',
      '4000000000009995': 'insufficient funds',
      '4000000000000119': 'payment provider down (slow 503)',
    },
  });
});

app.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok' });
  } catch (err) {
    res.status(503).json({ status: 'db_unavailable', error: err.message });
  }
});

app.get('/version', (_req, res) => {
  res.json({
    app: 'demo-shop',
    branch: process.env.GIT_BRANCH ?? 'unknown',
    commit: process.env.GIT_SHA ?? 'unknown',
    sandbox: process.env.SANDBOX_NAME ?? null,
  });
});

app.get('/products', async (_req, res) => {
  const { rows } = await pool.query(
    'SELECT id, name, price_cents, currency FROM products ORDER BY id',
  );
  res.json(rows);
});

app.get('/orders', async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT id, product_id, quantity, email, amount_cents, currency,
            payment_status, payment_ref, email_status, created_at
       FROM orders ORDER BY id DESC LIMIT 100`,
  );
  res.json(rows);
});

app.post('/orders', async (req, res) => {
  const { product_id, quantity = 1, email, card = '4242424242424242' } = req.body ?? {};

  if (!Number.isInteger(product_id) || !Number.isInteger(quantity) || quantity < 1) {
    return res.status(400).json({ error: 'product_id and quantity must be positive integers' });
  }
  if (typeof email !== 'string' || !email.includes('@')) {
    return res.status(400).json({ error: 'a valid email is required' });
  }

  const { rows: products } = await pool.query(
    'SELECT id, price_cents, currency FROM products WHERE id = $1',
    [product_id],
  );
  if (products.length === 0) {
    return res.status(404).json({ error: 'product not found' });
  }

  const product = products[0];
  const amountCents = product.price_cents * quantity;
  const payment = await charge({ amountCents, currency: product.currency, card });
  const paymentFailed = payment.status === 'declined';

  const { rows } = await pool.query(
    `INSERT INTO orders (product_id, quantity, email, amount_cents, currency,
                         payment_status, payment_ref, email_status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING *`,
    [
      product.id,
      quantity,
      email,
      amountCents,
      product.currency,
      payment.status,
      payment.id,
      paymentFailed ? 'not_needed' : 'pending',
    ],
  );

  log.info('order created', { order_id: rows[0].id, payment_status: payment.status });
  res.status(paymentFailed ? 402 : 201).json({ ...rows[0], payment_reason: payment.reason ?? null });
});

app.use((err, _req, res, _next) => {
  log.error('request failed', { error: err.message });
  res.status(500).json({ error: 'internal_error' });
});

const port = Number(process.env.PORT ?? 3000);
const server = app.listen(port, () => log.info('api listening', { port }));

process.on('SIGTERM', () => {
  server.close(() => pool.end().then(() => process.exit(0)));
});
