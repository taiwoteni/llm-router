import type { ToolSpec } from '../core/types.ts';

/** A tool the router can run for a model: its spec, and the function behind it. */
export interface Tool extends ToolSpec {
  /** Returns the text the model sees. Throwing becomes an error result the model can read. */
  run(input: unknown): Promise<string> | string;
}

export type ToolRegistry = Readonly<Record<string, Tool>>;

export class ToolError extends Error {
  override name = 'ToolError';
}

function object(input: unknown): Record<string, unknown> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ToolError('input must be an object');
  }
  return input as Record<string, unknown>;
}

/**
 * Arithmetic on numbers with + - * / % ^ and parentheses, parsed here rather than handed to eval, so
 * a model can't make it run code.
 */
export function calculate(expression: string): number {
  const tokens = expression.match(/\d+(?:\.\d+)?|[-+*/%^()]|\S/g) ?? [];
  let at = 0;
  const peek = () => tokens[at];
  const next = () => tokens[at++];

  const primary = (): number => {
    const t = next();
    if (t === '(') {
      const v = sum();
      if (next() !== ')') throw new ToolError('missing )');
      return v;
    }
    if (t === '-') return -primary();
    if (t !== undefined && /^\d/.test(t)) return Number(t);
    throw new ToolError(`unexpected ${t === undefined ? 'end' : `"${t}"`}`);
  };
  const power = (): number => {
    const base = primary();
    if (peek() === '^') {
      next();
      return base ** power();
    }
    return base;
  };
  const product = (): number => {
    let v = power();
    for (let op = peek(); op === '*' || op === '/' || op === '%'; op = peek()) {
      next();
      const r = power();
      if ((op === '/' || op === '%') && r === 0) throw new ToolError('division by zero');
      v = op === '*' ? v * r : op === '/' ? v / r : v % r;
    }
    return v;
  };
  const sum = (): number => {
    let v = product();
    for (let op = peek(); op === '+' || op === '-'; op = peek()) {
      next();
      v = op === '+' ? v + product() : v - product();
    }
    return v;
  };

  const value = sum();
  if (at !== tokens.length) throw new ToolError(`unexpected "${tokens[at] ?? ''}"`);
  return value;
}

/** A made-up shop's orders, for tool-use cases with checkable answers. */
export const ORDERS: Readonly<
  Record<
    string,
    {
      customer: string;
      items: { sku: string; qty: number; unitPrice: number }[];
      currency: string;
      status: string;
      placed: string;
    }
  >
> = {
  'A-1001': {
    customer: 'Ama Mensah',
    items: [
      { sku: 'LAMP-02', qty: 2, unitPrice: 34.5 },
      { sku: 'BULB-10', qty: 6, unitPrice: 3.25 },
    ],
    currency: 'EUR',
    status: 'shipped',
    placed: '2026-10-02',
  },
  'A-1002': {
    customer: 'Kofi Boateng',
    items: [{ sku: 'DESK-01', qty: 1, unitPrice: 289 }],
    currency: 'USD',
    status: 'processing',
    placed: '2026-10-05',
  },
  'A-1003': {
    customer: 'Lindiwe Dube',
    items: [{ sku: 'CHAIR-07', qty: 4, unitPrice: 119.99 }],
    currency: 'GBP',
    status: 'delivered',
    placed: '2026-09-21',
  },
  'A-1004': {
    customer: 'Tunde Adeyemi',
    items: [
      { sku: 'LAMP-02', qty: 1, unitPrice: 34.5 },
      { sku: 'SHELF-03', qty: 3, unitPrice: 58 },
    ],
    currency: 'EUR',
    status: 'cancelled',
    placed: '2026-10-11',
  },
  'A-1005': {
    customer: 'Wanjiru Kamau',
    items: [
      { sku: 'RUG-12', qty: 1, unitPrice: 412 },
      { sku: 'BULB-10', qty: 12, unitPrice: 3.25 },
    ],
    currency: 'USD',
    status: 'shipped',
    placed: '2026-10-14',
  },
};

/** Fixed, made-up rates to US dollars, so currency answers are checkable. */
export const RATES_TO_USD: Readonly<Record<string, number>> = {
  USD: 1,
  EUR: 1.1,
  GBP: 1.25,
  NGN: 0.0007,
  KES: 0.0077,
};

export const BUILTIN_TOOLS: ToolRegistry = {
  calculator: {
    name: 'calculator',
    description:
      'Evaluates an arithmetic expression with + - * / % ^ and parentheses. Returns the number.',
    inputSchema: {
      type: 'object',
      properties: {
        expression: { type: 'string', description: 'For example (34.5 * 2) + 6 * 3.25' },
      },
      required: ['expression'],
      additionalProperties: false,
    },
    run(input) {
      const { expression } = object(input);
      if (typeof expression !== 'string') throw new ToolError('expression must be a string');
      return String(Number(calculate(expression).toFixed(10)));
    },
  },
  lookup_order: {
    name: 'lookup_order',
    description:
      'Looks up an order by id (like A-1001). Returns the customer, line items with quantity and unit price, currency, status and date placed, as JSON.',
    inputSchema: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
      required: ['order_id'],
      additionalProperties: false,
    },
    run(input) {
      const { order_id: id } = object(input);
      const order = typeof id === 'string' ? ORDERS[id.trim().toUpperCase()] : undefined;
      if (!order) throw new ToolError(`no order ${String(id)}`);
      return JSON.stringify(order);
    },
  },
  convert_currency: {
    name: 'convert_currency',
    description:
      'Converts an amount between USD, EUR, GBP, NGN and KES at fixed rates. Returns the converted amount.',
    inputSchema: {
      type: 'object',
      properties: {
        amount: { type: 'number' },
        from: { type: 'string', enum: Object.keys(RATES_TO_USD) },
        to: { type: 'string', enum: Object.keys(RATES_TO_USD) },
      },
      required: ['amount', 'from', 'to'],
      additionalProperties: false,
    },
    run(input) {
      const { amount, from, to } = object(input);
      const a = typeof from === 'string' ? RATES_TO_USD[from] : undefined;
      const b = typeof to === 'string' ? RATES_TO_USD[to] : undefined;
      if (typeof amount !== 'number' || a === undefined || b === undefined) {
        throw new ToolError('amount must be a number, and from and to supported currency codes');
      }
      return String(Number(((amount * a) / b).toFixed(2)));
    },
  },
};
