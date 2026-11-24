CREATE TABLE products (
  id          serial PRIMARY KEY,
  name        text NOT NULL,
  price_cents integer NOT NULL CHECK (price_cents > 0),
  currency    text NOT NULL DEFAULT 'INR'
);

CREATE TABLE orders (
  id             serial PRIMARY KEY,
  product_id     integer NOT NULL REFERENCES products(id),
  quantity       integer NOT NULL CHECK (quantity > 0),
  email          text NOT NULL,
  amount_cents   integer NOT NULL,
  currency       text NOT NULL,
  payment_status text NOT NULL,
  payment_ref    text,
  email_status   text NOT NULL,
  email_sent_at  timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX orders_pending_email_idx ON orders (id) WHERE email_status = 'pending';
