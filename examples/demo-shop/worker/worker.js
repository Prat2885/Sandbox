import nodemailer from 'nodemailer';
import { pool } from '../lib/db.js';
import { log } from '../lib/log.js';

if (!process.env.SMTP_HOST) {
  throw new Error('SMTP_HOST is required');
}

const intervalMs = Number(process.env.WORKER_INTERVAL_MS ?? 3000);
const transport = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT ?? 1025),
  secure: false,
  ignoreTLS: true,
});

let stopping = false;

async function sendPendingEmails() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT o.id, o.email, o.quantity, o.amount_cents, o.currency, p.name AS product_name
         FROM orders o JOIN products p ON p.id = o.product_id
        WHERE o.email_status = 'pending'
        ORDER BY o.id
        LIMIT 10
        FOR UPDATE OF o SKIP LOCKED`,
    );

    for (const order of rows) {
      await transport.sendMail({
        from: 'Demo Shop <orders@demo-shop.test>',
        to: order.email,
        subject: `Thanks for your order #${order.id}`,
        text: `You ordered ${order.quantity} x ${order.product_name} for ${(order.amount_cents / 100).toFixed(2)} ${order.currency}.`,
      });
      await client.query(
        `UPDATE orders SET email_status = 'sent', email_sent_at = now() WHERE id = $1`,
        [order.id],
      );
      log.info('order email sent', { order_id: order.id });
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    log.error('email batch failed', { error: err.message });
  } finally {
    client.release();
  }
}

async function loop() {
  while (!stopping) {
    await sendPendingEmails();
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  await pool.end();
  process.exit(0);
}

process.on('SIGTERM', () => {
  stopping = true;
});

log.info('worker started', { interval_ms: intervalMs });
loop();
