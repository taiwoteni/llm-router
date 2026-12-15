import { describe, expect, it } from 'vitest';
import { comparisonMarkdown, renderComparison, renderReport } from '../../src/eval/report.ts';
import { compare, parseSuite, runSuite } from '../../src/eval/suite.ts';
import { fakeProvider } from '../../src/providers/fake.ts';
import { router } from '../helpers.ts';

const suite = parseSuite({
  name: 'mini',
  system: 'Be brief.',
  cases: [
    { id: 'easy', tags: ['a'], prompt: 'easy one', expect: [{ type: 'equals', value: 'yes' }] },
    {
      id: 'hard',
      tags: ['a', 'b'],
      prompt: 'hard one',
      accept: [{ type: 'regex', pattern: '^\\d+$' }],
      expect: [{ type: 'number', value: 7 }],
    },
    { id: 'trap', tags: ['b'], prompt: 'trap', expect: [{ type: 'number', value: 3 }] },
  ],
});

// small: right on easy, gives up on hard (escalates), quietly wrong on trap. big: right on all.
const provider = () =>
  fakeProvider('p', (request) => {
    const prompt = request.messages[0]?.content[0];
    const text = prompt?.type === 'text' ? prompt.text : '';
    const big = request.model !== 'small';
    if (text === 'easy one') return 'yes';
    if (text === 'hard one') return big ? '7' : 'no idea';
    return big ? '3' : '4';
  });

describe('runSuite', () => {
  it('grades every case and summarises by model and tag', async () => {
    const { router: r, store } = router(provider());
    const report = await runSuite(r, suite, { store, concurrency: 2 });
    expect(report.cases.map((c) => [c.id, c.pass, c.model, c.escalated])).toEqual([
      ['easy', true, 'small', false],
      ['hard', true, 'mid', true],
      ['trap', false, 'small', false],
    ]);
    expect(report.summary).toMatchObject({ cases: 3, passed: 2, escalated: 1 });
    expect(report.summary.passRate).toBeCloseTo(2 / 3);
    expect(report.byModel['small']?.cases).toBe(2);
    expect(report.byTag['b']).toMatchObject({ cases: 2, passed: 1 });
    // The grading is stored on each task span, and the summary on the run.
    const tasks = store.spans(report.runId ?? '').filter((s) => s.kind === 'task');
    expect(tasks.map((t) => t.attrs['pass'])).toEqual(expect.arrayContaining([true, true, false]));
    expect(store.run(report.runId ?? '')?.result).toMatchObject({
      mode: 'routed',
      summary: { passed: 2 },
    });
    expect(renderReport(report)).toContain('trap [small] number 3: got 4');
  });

  it('pins every case to one model, filters with --only, and compares', async () => {
    const { router: r } = router(provider());
    const routed = await runSuite(r, suite);
    const baseline = await runSuite(r, suite, { model: 'big' });
    expect(baseline.mode).toBe('big');
    expect(baseline.summary.passed).toBe(3);
    const c = compare(routed, baseline);
    expect(c.passRateDelta).toBeCloseTo(-1 / 3);
    expect(c.costRatio).toBeGreaterThan(0);
    expect(c.costRatio).toBeLessThan(1);
    expect(c.disagreements).toEqual([
      { id: 'trap', routed: false, baseline: true, routedModel: 'small' },
    ]);
    expect(renderComparison(c)).toMatch(/pass rate was 33 points lower/);
    const md = comparisonMarkdown(c, { date: '2026-12-15', pricingVerified: '2026-12-15' });
    expect(md).toContain('| always big | 3 | 3 (100%) |');
    expect(md).toContain('- `trap`: routed failed (answered by small), baseline passed');
    expect((await runSuite(r, suite, { only: ['b'] })).cases.map((x) => x.id)).toEqual([
      'hard',
      'trap',
    ]);
  });

  it('rejects a malformed suite or repeated ids', () => {
    expect(() => parseSuite({ name: 'x', cases: [] })).toThrow(/cases/);
    expect(() =>
      parseSuite({
        name: 'x',
        cases: [{ id: 'bad id', prompt: 'p', expect: [{ type: 'contains', value: 'a' }] }],
      }),
    ).toThrow(/letters, digits/);
    const twice = { id: 'a', prompt: 'p', expect: [{ type: 'contains', value: 'a' }] };
    expect(() => parseSuite({ name: 'x', cases: [twice, twice] })).toThrow(
      /two cases with the id "a"/,
    );
  });
});
