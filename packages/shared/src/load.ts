import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { parseDocument } from 'yaml';
import type { ZodIssue } from 'zod';
import { sandboxSpecSchema, type SandboxSpec } from './spec';

export class SpecError extends Error {
  constructor(
    readonly file: string,
    readonly problems: string[],
  ) {
    super(`${file} is invalid:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'SpecError';
  }
}

export interface LoadedSpec {
  spec: SandboxSpec;
  /** Absolute path of the spec file. */
  file: string;
  /** Directory the spec's relative paths are resolved against. */
  dir: string;
}

function formatIssue(issue: ZodIssue): string {
  const at = issue.path.length > 0 ? issue.path.join('.') : '(root)';
  switch (issue.code) {
    case 'unrecognized_keys':
      return `${at}: unknown field ${issue.keys.map((k) => `'${k}'`).join(', ')}`;
    case 'invalid_enum_value':
      return `${at}: must be one of ${issue.options.join(', ')} (got '${String(issue.received)}')`;
    case 'invalid_literal':
      return `${at}: must be ${JSON.stringify(issue.expected)}`;
    case 'invalid_type':
      return issue.received === 'undefined'
        ? `${at}: is required`
        : `${at}: must be ${issue.expected === 'array' ? 'a list' : `a ${issue.expected}`} (got ${issue.received})`;
    default:
      return `${at}: ${issue.message}`;
  }
}

/** Parses and validates spec text. Throws SpecError listing every problem found. */
export function parseSpec(text: string, file = 'sandbox.yaml'): SandboxSpec {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) {
    throw new SpecError(
      file,
      doc.errors.map((e) => {
        const line = e.linePos?.[0];
        const where = line ? `line ${line.line}, column ${line.col}` : 'YAML';
        const message = (e.message.split('\n')[0] ?? '').replace(/ at line \d+, column \d+:?$/, '');
        return `${where}: ${message}`;
      }),
    );
  }

  const raw: unknown = doc.toJS();
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SpecError(file, ['file is empty or is not a YAML mapping (expected keys like version, name, services)']);
  }

  const result = sandboxSpecSchema.safeParse(raw);
  if (!result.success) {
    throw new SpecError(file, result.error.issues.map(formatIssue));
  }
  return result.data;
}

/** Reads, validates and checks referenced paths of a spec file. */
export function loadSpec(input: string): LoadedSpec {
  const file = path.normalize(input);
  const abs = path.resolve(file);
  if (!existsSync(abs)) {
    throw new SpecError(file, ['file not found']);
  }

  const spec = parseSpec(readFileSync(abs, 'utf8'), file);
  const dir = path.dirname(abs);
  const problems: string[] = [];
  const isDir = (p: string) => existsSync(p) && statSync(p).isDirectory();

  for (const [name, svc] of Object.entries(spec.services)) {
    if (!svc.build) continue;
    const context = path.resolve(dir, svc.build.context);
    if (!isDir(context)) {
      problems.push(`services.${name}.build: folder '${svc.build.context}' does not exist`);
      continue;
    }
    const dockerfile = svc.build.dockerfile ?? 'Dockerfile';
    if (!existsSync(path.resolve(context, dockerfile))) {
      problems.push(`services.${name}.build: '${dockerfile}' not found in '${svc.build.context}'`);
    }
  }

  for (const [name, mock] of Object.entries(spec.mocks)) {
    if (mock.stubs && !isDir(path.resolve(dir, mock.stubs))) {
      problems.push(`mocks.${name}.stubs: folder '${mock.stubs}' does not exist`);
    }
  }

  if (problems.length > 0) {
    throw new SpecError(file, problems);
  }
  return { spec, file: abs, dir };
}
