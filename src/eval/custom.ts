import { parseJson, type CustomCheck } from './checks.ts';
import { stable } from '../trace/replay.ts';

/**
 * Checks for the sample suite that the built-in kinds can't express. Register more by passing
 * `checks` to the router and the suite runner.
 */
export const BUILTIN_CHECKS: Readonly<Record<string, CustomCheck>> = {
  /** The output is a JSON array holding the same objects as `args`, in any order. */
  same_items: (input, args) => {
    const got = parseJson(input.text.trim());
    if (!Array.isArray(got) || !Array.isArray(args))
      return { pass: false, reason: 'output is not a JSON array' };
    const a = got.map((x) => stable(x)).sort();
    const b = args.map((x) => stable(x)).sort();
    const pass = a.length === b.length && a.every((x, i) => x === b[i]);
    return pass ? true : { pass, reason: `got ${a.join(', ')}` };
  },
};
