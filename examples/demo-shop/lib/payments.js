const baseUrl = process.env.PAYMENTS_BASE_URL;

export async function charge({ amountCents, currency, card }) {
  if (!baseUrl) {
    return { status: 'skipped', id: null };
  }

  const res = await fetch(`${baseUrl}/charge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ amount_cents: amountCents, currency, card }),
    signal: AbortSignal.timeout(5000),
  });
  const body = await res.json().catch(() => ({}));

  if (!res.ok) {
    return { status: 'declined', id: null, reason: body.error ?? `HTTP ${res.status}` };
  }
  return { status: body.status ?? 'succeeded', id: body.id ?? null };
}
