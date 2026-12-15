import { describe, expect, it } from 'vitest';
import { parseJson, runCheck, runChecks, type Check } from '../../src/eval/checks.ts';
import { BUILTIN_CHECKS } from '../../src/eval/custom.ts';

const out = (
  text: string,
  toolCalls: { name: string; input: unknown; isError: boolean }[] = [],
) => ({ text, toolCalls });
const pass = (check: Check, text: string) => runCheck(check, out(text), BUILTIN_CHECKS).pass;

describe('checks', () => {
  it('json_schema validates the output or its first fenced block', () => {
    const check: Check = {
      type: 'json_schema',
      schema: { type: 'object', required: ['a'], properties: { a: { type: 'number' } } },
    };
    expect(pass(check, '{"a": 1}')).toBe(true);
    expect(pass(check, 'Here you go:\n```json\n{"a": 2}\n```')).toBe(true);
    expect(runCheck(check, out('{"a": "x"}')).reason).toMatch(/must be number/);
    expect(runCheck(check, out('not json')).reason).toBe('output is not JSON');
  });

  it('contains, not_contains, regex and equals', () => {
    expect(pass({ type: 'contains', value: 'Lagos' }, 'in Lagos.')).toBe(true);
    expect(pass({ type: 'contains', value: 'lagos' }, 'in Lagos.')).toBe(false);
    expect(pass({ type: 'contains', value: 'lagos', ignoreCase: true }, 'in Lagos.')).toBe(true);
    expect(pass({ type: 'not_contains', value: 'sorry' }, 'Here it is')).toBe(true);
    expect(runCheck({ type: 'not_contains', value: 'x' }, out('x')).reason).toBe('"x" found');
    expect(pass({ type: 'regex', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }, '2027-05-31')).toBe(true);
    expect(pass({ type: 'equals', value: 'Mixed' }, '  mixed \n')).toBe(true);
    expect(pass({ type: 'equals', value: 'Mixed', caseSensitive: true }, 'mixed')).toBe(false);
  });

  it('number reads the last number, ignoring thousands separators', () => {
    expect(
      pass({ type: 'number', value: 22727.27, tolerance: 0.01 }, 'It comes to\n22,727.27'),
    ).toBe(true);
    expect(pass({ type: 'number', value: 18 }, 'From 1,250 to 1,475 is 18%')).toBe(true);
    expect(pass({ type: 'number', value: 5 }, 'The ball costs 10 cents')).toBe(false);
    expect(runCheck({ type: 'number', value: 1 }, out('none')).reason).toBe(
      'no number in the output',
    );
  });

  it('json_field follows a dot path and compares JSON values', () => {
    const text = '{"a": {"b": [1, 2]}, "c": "x"}';
    expect(pass({ type: 'json_field', path: 'a.b', value: [1, 2] }, text)).toBe(true);
    expect(pass({ type: 'json_field', path: 'a.b.1', value: 2 }, text)).toBe(true);
    expect(runCheck({ type: 'json_field', path: 'c', value: 'y' }, out(text)).reason).toBe(
      'c was "x"',
    );
  });

  it('tool_called counts successful calls', () => {
    const calls = [
      { name: 'lookup_order', input: {}, isError: false },
      { name: 'lookup_order', input: {}, isError: true },
    ];
    expect(runCheck({ type: 'tool_called', name: 'lookup_order' }, out('', calls)).pass).toBe(true);
    expect(
      runCheck({ type: 'tool_called', name: 'lookup_order', min: 2 }, out('', calls)).reason,
    ).toBe('lookup_order called 1 time(s)');
    const withErrors = {
      type: 'tool_called',
      name: 'lookup_order',
      min: 2,
      includeErrors: true,
    } as const;
    expect(runCheck(withErrors, out('', calls)).pass).toBe(true);
  });

  it('custom checks, including same_items in any order', () => {
    const check: Check = {
      type: 'custom',
      name: 'same_items',
      args: [
        { sku: 'A', qty: 1 },
        { qty: 2, sku: 'B' },
      ],
    };
    expect(pass(check, '[{"sku": "B", "qty": 2}, {"qty": 1, "sku": "A"}]')).toBe(true);
    expect(pass(check, '[{"sku": "B", "qty": 2}]')).toBe(false);
    expect(pass(check, '{"sku": "B"}')).toBe(false);
    expect(runCheck({ type: 'custom', name: 'missing' }, out('')).reason).toBe(
      'no custom check named "missing"',
    );
    expect(
      runChecks([{ type: 'custom', name: 'yes' }], out(''), { yes: () => true })[0]?.pass,
    ).toBe(true);
  });

  it('parseJson returns undefined for non-JSON', () => {
    expect(parseJson('{oops')).toBeUndefined();
  });
});
