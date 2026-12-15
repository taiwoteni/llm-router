import { describe, expect, it } from 'vitest';
import { BUILTIN_TOOLS, calculate, ToolError } from '../src/tools/tools.ts';

const run = (name: string, input: unknown) => BUILTIN_TOOLS[name]?.run(input);

describe('calculate', () => {
  it.each([
    ['1 + 2 * 3', 7],
    ['(1 + 2) * 3', 9],
    ['2 ^ 3 ^ 2', 512],
    ['-4 + 10 % 4', -2],
    ['-(3 - 5) * 2.5', 5],
    ['2480 * 0.175', 434],
  ])('%s = %d', (expression, value) => {
    expect(calculate(expression)).toBeCloseTo(value, 10);
  });

  it.each(['1 / 0', '2 +', '(1 + 2', 'process.exit()', '1 2'])('rejects %s', (expression) => {
    expect(() => calculate(expression)).toThrow(ToolError);
  });
});

describe('built-in tools', () => {
  it('calculator, lookup_order and convert_currency answer as text', () => {
    expect(run('calculator', { expression: '(1284 * 37) - (19.5 * 412)' })).toBe('39474');
    expect(JSON.parse(run('lookup_order', { order_id: ' a-1002 ' }) as string)).toMatchObject({
      customer: 'Kofi Boateng',
      currency: 'USD',
    });
    expect(run('convert_currency', { amount: 88.5, from: 'EUR', to: 'GBP' })).toBe('77.88');
  });

  it('throw ToolErrors the router turns into error results', () => {
    expect(() => run('lookup_order', { order_id: 'A-1009' })).toThrow('no order A-1009');
    expect(() => run('convert_currency', { amount: 1, from: 'XYZ', to: 'USD' })).toThrow(ToolError);
    expect(() => run('calculator', 'not an object')).toThrow('input must be an object');
  });
});
