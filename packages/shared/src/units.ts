const MEMORY_RE = /^(\d+)(m|g)$/;
const DURATION_RE = /^(\d+)(m|h|d)$/;

const MS_PER_UNIT = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

export function isMemory(value: string): boolean {
  return MEMORY_RE.test(value);
}

export function isDuration(value: string): boolean {
  return DURATION_RE.test(value);
}

/** "256m" -> 256, "1g" -> 1024 */
export function parseMemoryMb(value: string): number {
  const match = MEMORY_RE.exec(value);
  if (!match) throw new Error(`invalid memory value: ${value}`);
  const amount = Number(match[1]);
  return match[2] === 'g' ? amount * 1024 : amount;
}

/** "30m" | "4h" | "2d" -> milliseconds */
export function parseDurationMs(value: string): number {
  const match = DURATION_RE.exec(value);
  if (!match) throw new Error(`invalid duration value: ${value}`);
  return Number(match[1]) * MS_PER_UNIT[match[2] as keyof typeof MS_PER_UNIT];
}
