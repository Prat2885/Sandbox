/** Credentials that only exist for real (production) accounts. Test-mode keys don't match. */
const LIVE_SECRETS: { kind: string; re: RegExp }[] = [
  { kind: 'a live Stripe key', re: /\b[spr]k_live_[0-9A-Za-z]{10,}/ },
  { kind: 'a live Razorpay key', re: /\brzp_live_[0-9A-Za-z]{10,}/ },
  { kind: 'an AWS access key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { kind: 'a GitHub token', re: /\b(?:gh[pousr]_[0-9A-Za-z]{36}|github_pat_[0-9A-Za-z_]{22,})/ },
  { kind: 'a Slack token', re: /\bxox[abposr]-[0-9A-Za-z-]{10,}/ },
  { kind: 'a SendGrid key', re: /\bSG\.[\w-]{16,}\.[\w-]{16,}/ },
  { kind: 'a Google API key', re: /\bAIza[0-9A-Za-z_-]{35}/ },
  { kind: 'a private key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
];

export interface LiveSecret {
  kind: string;
  /** Enough of the value to recognise it, never the whole secret. */
  masked: string;
}

export function maskSecret(value: string): string {
  if (value.startsWith('-----BEGIN')) return value.slice(0, value.indexOf('-----', 5) + 5) + '…';
  const prefix = /^[A-Za-z]+_(?:live_)?|^[A-Za-z]{2,4}[.-]?/.exec(value)?.[0] ?? '';
  return `${prefix}…${value.slice(-4)}`;
}

/** Returns what kind of live credential `value` contains, or null. */
export function findLiveSecret(value: string): LiveSecret | null {
  for (const { kind, re } of LIVE_SECRETS) {
    const match = re.exec(value);
    if (match) return { kind, masked: maskSecret(match[0]) };
  }
  return null;
}
