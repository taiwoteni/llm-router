import { ms, usd } from '../trace/view.ts';
import type { Comparison, SuiteReport, Summary } from './suite.ts';

function pct(x: number): string {
  return Number.isFinite(x) ? `${(x * 100).toFixed(0)}%` : 'n/a';
}

function table(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const line = (cells: readonly string[]) =>
    cells
      .map((c, i) => (i === 0 ? c.padEnd(widths[i] ?? 0) : c.padStart(widths[i] ?? 0)))
      .join('  ');
  return [line(header), widths.map((w) => '-'.repeat(w)).join('  '), ...rows.map(line)].join('\n');
}

function summaryRow(name: string, s: Summary): string[] {
  return [
    name,
    String(s.cases),
    `${String(s.passed)} (${pct(s.passRate)})`,
    usd(s.costUsd),
    usd(s.costPerCase),
    String(s.escalated),
    ms(s.p50Ms),
  ];
}

const SUMMARY_HEADER = ['', 'cases', 'passed', 'cost', 'per case', 'escalated', 'p50 time'];

/** A suite report as plain text for the terminal. */
export function renderReport(report: SuiteReport): string {
  const failures = report.cases.filter((c) => !c.pass);
  return [
    report.label,
    '',
    table(SUMMARY_HEADER, [summaryRow('all', report.summary)]),
    '',
    'By model that answered:',
    table(
      SUMMARY_HEADER,
      Object.entries(report.byModel).map(([k, s]) => summaryRow(k, s)),
    ),
    '',
    'By tag:',
    table(
      SUMMARY_HEADER,
      Object.entries(report.byTag)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, s]) => summaryRow(k, s)),
    ),
    ...(failures.length
      ? [
          '',
          'Failed cases:',
          ...failures.map((c) => {
            const why = c.expect
              .filter((e) => !e.pass)
              .map((e) => (e.reason ? `${e.check}: ${e.reason}` : e.check));
            return `  ${c.id} [${c.model}${c.escalated ? ', escalated' : ''}] ${c.error ?? why.join('; ')}`;
          }),
        ]
      : []),
    ...(report.runId ? ['', `Trace run: ${report.runId}`] : []),
  ].join('\n');
}

/** The routed-vs-baseline comparison as plain text. */
export function renderComparison(c: Comparison): string {
  return [
    `Routing vs always ${c.baseline.mode}, on ${String(c.routed.summary.cases)} cases of ${c.routed.suite}`,
    '',
    table(SUMMARY_HEADER, [
      summaryRow('routed', c.routed.summary),
      summaryRow(c.baseline.mode, c.baseline.summary),
    ]),
    '',
    `Routed cost is ${pct(c.costRatio)} of the baseline's; pass rate ${points(c.passRateDelta)}.`,
    ...(c.disagreements.length
      ? [
          '',
          'Cases where they disagree:',
          ...c.disagreements.map(
            (d) =>
              `  ${d.id}: routed ${d.routed ? 'pass' : 'fail'} (on ${d.routedModel}), baseline ${d.baseline ? 'pass' : 'fail'}`,
          ),
        ]
      : []),
  ].join('\n');
}

/** The comparison as a Markdown section, for docs/bench.md. */
export function comparisonMarkdown(
  c: Comparison,
  meta: { date: string; pricingVerified: string },
): string {
  const row = (name: string, s: Summary) =>
    `| ${name} | ${String(s.cases)} | ${String(s.passed)} (${pct(s.passRate)}) | ${usd(s.costUsd)} | ${usd(s.costPerCase)} | ${String(s.escalated)} | ${ms(s.p50Ms)} |`;
  const answered = Object.entries(c.routed.byModel)
    .map(([k, s]) => `${k} ${String(s.cases)}`)
    .join(', ');
  return [
    `Run ${meta.date}; prices last verified ${meta.pricingVerified}.`,
    '',
    '| | cases | passed | cost | per case | escalated | p50 time |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    row('routed', c.routed.summary),
    row(`always ${c.baseline.mode}`, c.baseline.summary),
    '',
    `Routed cost was ${pct(c.costRatio)} of the baseline's, and its pass rate ${points(c.passRateDelta)}. ` +
      `Answers by model when routed: ${answered}.`,
    ...(c.disagreements.length
      ? [
          '',
          'Cases where the two disagree:',
          '',
          ...c.disagreements.map(
            (d) =>
              `- \`${d.id}\`: routed ${d.routed ? 'passed' : 'failed'} (answered by ${d.routedModel}), baseline ${d.baseline ? 'passed' : 'failed'}`,
          ),
        ]
      : []),
  ].join('\n');
}

function points(delta: number): string {
  const p = Math.round(delta * 100);
  return p === 0
    ? 'was the same'
    : `was ${String(Math.abs(p))} points ${p > 0 ? 'higher' : 'lower'}`;
}
