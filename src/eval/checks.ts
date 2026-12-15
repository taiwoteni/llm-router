import { Ajv, type ValidateFunction } from 'ajv';
import { z } from 'zod';

/**
 * One check on a task's result. The same kinds serve two purposes:
 * - `accept` checks run inside the router, need no right answer, and decide escalation;
 * - `expect` checks are the eval's grading, and may use the right answer.
 */
export const checkSchema = z.discriminatedUnion('type', [
  /** The output (or a fenced ```json block in it) parses as JSON and matches the schema. */
  z.object({ type: z.literal('json_schema'), schema: z.record(z.string(), z.unknown()) }),
  z.object({ type: z.literal('contains'), value: z.string(), ignoreCase: z.boolean().optional() }),
  z.object({
    type: z.literal('not_contains'),
    value: z.string(),
    ignoreCase: z.boolean().optional(),
  }),
  z.object({ type: z.literal('regex'), pattern: z.string(), flags: z.string().optional() }),
  /** The whole output, trimmed, equals the value; case-insensitive unless `caseSensitive`. */
  z.object({ type: z.literal('equals'), value: z.string(), caseSensitive: z.boolean().optional() }),
  /** The last number in the output is within `tolerance` of the value. */
  z.object({
    type: z.literal('number'),
    value: z.number(),
    tolerance: z.number().nonnegative().optional(),
  }),
  /** A JSON field (dot path) of the parsed output equals the value. */
  z.object({ type: z.literal('json_field'), path: z.string(), value: z.unknown() }),
  /**
   * The model called the tool at least `min` times (default 1). Calls that returned an error count
   * only with `includeErrors`: for cases where the right call is one that fails, like a missing record.
   */
  z.object({
    type: z.literal('tool_called'),
    name: z.string(),
    min: z.number().int().positive().optional(),
    includeErrors: z.boolean().optional(),
  }),
  /** A named checker registered in code, for anything the built-in kinds can't express. */
  z.object({ type: z.literal('custom'), name: z.string(), args: z.unknown().optional() }),
]);

export type Check = z.infer<typeof checkSchema>;

export interface CheckInput {
  readonly text: string;
  readonly toolCalls: readonly {
    readonly name: string;
    readonly input: unknown;
    readonly isError: boolean;
  }[];
}

export interface CheckResult {
  readonly pass: boolean;
  readonly check: string;
  readonly reason?: string | undefined;
}

export type CustomCheck = (
  input: CheckInput,
  args: unknown,
) => boolean | { pass: boolean; reason?: string };

const ajv = new Ajv({ allErrors: true, strict: false });
const compiled = new WeakMap<object, ValidateFunction>();

export function runChecks(
  checks: readonly Check[],
  input: CheckInput,
  custom: Readonly<Record<string, CustomCheck>> = {},
): CheckResult[] {
  return checks.map((check) => runCheck(check, input, custom));
}

export function runCheck(
  check: Check,
  input: CheckInput,
  custom: Readonly<Record<string, CustomCheck>> = {},
): CheckResult {
  const label = describe(check);
  const result = (pass: boolean, reason?: string): CheckResult => ({ pass, check: label, reason });
  const text = input.text.trim();
  switch (check.type) {
    case 'json_schema': {
      const value = parseJson(text);
      if (value === undefined) return result(false, 'output is not JSON');
      let validate = compiled.get(check.schema);
      if (!validate) {
        validate = ajv.compile(check.schema);
        compiled.set(check.schema, validate);
      }
      return validate(value)
        ? result(true)
        : result(false, ajv.errorsText(validate.errors, { separator: '; ' }));
    }
    case 'contains':
    case 'not_contains': {
      const found = check.ignoreCase
        ? text.toLowerCase().includes(check.value.toLowerCase())
        : text.includes(check.value);
      return check.type === 'contains'
        ? result(found, found ? undefined : `"${check.value}" not found`)
        : result(!found, found ? `"${check.value}" found` : undefined);
    }
    case 'regex':
      return new RegExp(check.pattern, check.flags).test(text)
        ? result(true)
        : result(false, `no match for /${check.pattern}/`);
    case 'equals': {
      const same = check.caseSensitive
        ? text === check.value
        : text.toLowerCase() === check.value.toLowerCase();
      return result(same, same ? undefined : `got "${text.slice(0, 80)}"`);
    }
    case 'number': {
      const n = lastNumber(text);
      if (n === undefined) return result(false, 'no number in the output');
      const ok = Math.abs(n - check.value) <= (check.tolerance ?? 1e-9);
      return result(ok, ok ? undefined : `got ${n}`);
    }
    case 'json_field': {
      const value = parseJson(text);
      if (value === undefined) return result(false, 'output is not JSON');
      const got = check.path
        .split('.')
        .reduce<unknown>(
          (v, key) =>
            v !== null && typeof v === 'object' ? (v as Record<string, unknown>)[key] : undefined,
          value,
        );
      const ok = JSON.stringify(got) === JSON.stringify(check.value);
      return result(ok, ok ? undefined : `${check.path} was ${JSON.stringify(got)}`);
    }
    case 'tool_called': {
      const n = input.toolCalls.filter(
        (c) => c.name === check.name && (check.includeErrors === true || !c.isError),
      ).length;
      const min = check.min ?? 1;
      return result(n >= min, n >= min ? undefined : `${check.name} called ${n} time(s)`);
    }
    case 'custom': {
      const fn = custom[check.name];
      if (!fn) return result(false, `no custom check named "${check.name}"`);
      const r = fn(input, check.args);
      return typeof r === 'boolean' ? result(r) : result(r.pass, r.reason);
    }
  }
}

/** JSON from the whole output, or from the first fenced block in it. */
export function parseJson(text: string): unknown {
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n?```/.exec(text)?.[1];
  for (const candidate of [text, fenced]) {
    if (candidate === undefined) continue;
    try {
      return JSON.parse(candidate) as unknown;
    } catch {
      // try the next candidate
    }
  }
  return undefined;
}

function lastNumber(text: string): number | undefined {
  const matches = text.replace(/(\d),(?=\d{3}\b)/g, '$1').match(/-?\d+(?:\.\d+)?/g);
  const last = matches?.at(-1);
  return last === undefined ? undefined : Number(last);
}

function describe(check: Check): string {
  switch (check.type) {
    case 'json_schema':
      return 'json_schema';
    case 'contains':
    case 'not_contains':
    case 'equals':
      return `${check.type} "${check.value}"`;
    case 'regex':
      return `regex /${check.pattern}/`;
    case 'number':
      return `number ${check.value}`;
    case 'json_field':
      return `json_field ${check.path}`;
    case 'tool_called':
      return `tool_called ${check.name}`;
    case 'custom':
      return `custom ${check.name}`;
  }
}
