import type { RunRow, SpanRow } from './store.ts';

/**
 * One trace run as a self-contained HTML page: the call tree as an indented table with a waterfall
 * bar per span, and each span's input and output a click away. No scripts and nothing fetched, so the
 * file can be attached to an issue or opened offline.
 */
export function renderTrace(run: RunRow, spans: readonly SpanRow[]): string {
  const ordered = treeOrder(spans);
  const t0 = Math.min(...spans.map((s) => s.startMs));
  const t1 = Math.max(...spans.map((s) => s.startMs + s.durationMs));
  const span = Math.max(1, t1 - t0);
  const calls = spans.filter((s) => s.kind === 'model_call');
  const tools = spans.filter((s) => s.kind === 'tool_call');
  const tasks = spans.filter((s) => s.kind === 'task' && s.parentId === null);
  const cost = tasks.reduce((sum, s) => sum + (s.costUsd ?? 0), 0);
  const input = calls.reduce(
    (sum, s) => sum + (s.usage?.inputTokens ?? 0) + (s.usage?.cacheReadTokens ?? 0),
    0,
  );
  const output = calls.reduce((sum, s) => sum + (s.usage?.outputTokens ?? 0), 0);
  const problems = spans.filter((s) => s.status !== 'ok' && s.kind !== 'task').length;
  const passed = tasks.filter((s) => s.attrs['pass'] === true).length;
  const graded = tasks.filter((s) => typeof s.attrs['pass'] === 'boolean').length;

  const rows = ordered
    .map(({ s, depth }) => {
      const left = ((s.startMs - t0) / span) * 100;
      const width = Math.max(0.4, (s.durationMs / span) * 100);
      const tokens = s.usage
        ? `${fmt(s.usage.inputTokens + s.usage.cacheReadTokens)} / ${fmt(s.usage.outputTokens)}`
        : '';
      const grade =
        typeof s.attrs['pass'] === 'boolean'
          ? s.attrs['pass']
            ? ' · graded pass'
            : ' · graded fail'
          : '';
      return `<details class="row ${s.kind}">
  <summary>
    <span class="name" style="padding-left:${String(depth * 16)}px"><span class="kind">${label(s.kind)}</span> ${esc(s.name)}</span>
    <span class="model">${esc(s.model ?? '')}</span>
    <span class="status ${s.status}">${esc(s.status)}${esc(grade)}</span>
    <span class="num">${tokens}</span>
    <span class="num">${s.costUsd === null ? '' : usd(s.costUsd)}</span>
    <span class="num">${ms(s.durationMs)}</span>
    <span class="track"><span class="bar" style="left:${left.toFixed(2)}%;width:${width.toFixed(2)}%"></span></span>
  </summary>
  <div class="detail">
    ${s.error ? `<p class="error">${esc(s.error)}</p>` : ''}
    ${block('Input', s.input)}
    ${block('Output', s.output)}
    ${Object.keys(s.attrs).length ? block('Attributes', s.attrs) : ''}
    <p class="meta">span ${esc(s.id)} · started ${esc(s.startedAt)}</p>
  </div>
</details>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(run.label)} · llm-router trace</title>
<style>
:root { color-scheme: light dark; --bg:#ffffff; --fg:#1d1d1d; --muted:#6b6b6b; --line:#e7e7e7; --panel:#f6f6f6;
  --task:#257de0; --attempt:#f47230; --model_call:#00b894; --tool_call:#f2a600; --bad:#c62828; }
@media (prefers-color-scheme: dark) { :root { --bg:#191919; --fg:#efefef; --muted:#9c9c9c; --line:#303030; --panel:#222222;
  --task:#338ced; --attempt:#e76624; --model_call:#00a888; --tool_call:#d28e05; --bad:#ef6b6b; } }
* { box-sizing: border-box; }
body { margin: 0; padding: 24px; background: var(--bg); color: var(--fg); font: 14px/1.45 system-ui, sans-serif; }
h1 { font-size: 18px; margin: 0 0 4px; }
.sub { color: var(--muted); margin: 0 0 16px; }
.stats { display: flex; flex-wrap: wrap; gap: 24px; margin: 0 0 20px; padding: 0; list-style: none; }
.stats b { display: block; font-size: 20px; font-variant-numeric: tabular-nums; }
.stats span { color: var(--muted); font-size: 12px; }
.legend { display: flex; gap: 16px; color: var(--muted); font-size: 12px; margin-bottom: 8px; }
.legend i { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 4px; vertical-align: -1px; }
.head, summary { display: grid; grid-template-columns: minmax(220px, 2.2fr) 1.2fr 1.1fr 1fr .7fr .7fr 3fr; gap: 12px; align-items: center; }
.head { color: var(--muted); font-size: 12px; padding: 6px 8px; border-bottom: 1px solid var(--line); }
.row { border-bottom: 1px solid var(--line); }
summary { padding: 6px 8px; cursor: pointer; list-style: none; }
summary::-webkit-details-marker { display: none; }
summary:hover, .row[open] > summary { background: var(--panel); }
summary:focus-visible { outline: 2px solid var(--task); outline-offset: -2px; }
.name { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.kind { color: var(--muted); font-size: 12px; }
.model { color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.status.error, .status.refused, .status.rejected { color: var(--bad); font-weight: 600; }
.track { position: relative; height: 8px; }
.bar { position: absolute; top: 0; height: 8px; border-radius: 4px; background: var(--muted); }
.task .bar { background: var(--task); } .attempt .bar { background: var(--attempt); }
.model_call .bar { background: var(--model_call); } .tool_call .bar { background: var(--tool_call); }
.detail { padding: 8px 16px 16px; background: var(--panel); }
.detail h3 { font-size: 12px; color: var(--muted); margin: 12px 0 4px; font-weight: 600; }
.detail pre { margin: 0; padding: 10px; background: var(--bg); border: 1px solid var(--line); border-radius: 6px;
  max-height: 360px; overflow: auto; white-space: pre-wrap; word-break: break-word; font-size: 12px; }
.error { color: var(--bad); margin: 0; }
.meta { color: var(--muted); font-size: 12px; margin: 12px 0 0; }
@media (max-width: 900px) { .head { display: none; } summary { grid-template-columns: 1fr auto auto; }
  .model, .track, summary .num:nth-of-type(1) { display: none; } }
</style>
</head>
<body>
<h1>${esc(run.label)}</h1>
<p class="sub">${esc(run.kind)} run ${esc(run.id)} · ${esc(run.createdAt)}</p>
<ul class="stats">
  <li><b>${String(tasks.length)}</b><span>tasks</span></li>
  ${graded ? `<li><b>${String(passed)} / ${String(graded)}</b><span>passed grading</span></li>` : ''}
  <li><b>${usd(cost)}</b><span>cost</span></li>
  <li><b>${String(calls.length)}</b><span>model calls</span></li>
  <li><b>${String(tools.length)}</b><span>tool calls</span></li>
  <li><b>${fmt(input)} / ${fmt(output)}</b><span>tokens in / out</span></li>
  <li><b>${ms(t1 - t0)}</b><span>wall time</span></li>
  <li><b>${String(problems)}</b><span>failed, refused or rejected spans</span></li>
</ul>
<div class="legend" aria-hidden="true">
  <span><i style="background:var(--task)"></i>task</span><span><i style="background:var(--attempt)"></i>attempt</span>
  <span><i style="background:var(--model_call)"></i>model call</span><span><i style="background:var(--tool_call)"></i>tool call</span>
</div>
<div class="head"><span>Span</span><span>Model</span><span>Status</span><span class="num">Tokens in / out</span><span class="num">Cost</span><span class="num">Time</span><span>Timeline</span></div>
${rows}
</body>
</html>
`;
}

/** Depth-first, children in start order; orphans (a parent from another run) at the top level. */
function treeOrder(spans: readonly SpanRow[]): { s: SpanRow; depth: number }[] {
  const ids = new Set(spans.map((s) => s.id));
  const children = new Map<string | null, SpanRow[]>();
  for (const s of [...spans].sort((a, b) => a.startMs - b.startMs)) {
    const parent = s.parentId !== null && ids.has(s.parentId) ? s.parentId : null;
    const list = children.get(parent) ?? [];
    list.push(s);
    children.set(parent, list);
  }
  const out: { s: SpanRow; depth: number }[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const s of children.get(parent) ?? []) {
      out.push({ s, depth });
      walk(s.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

function block(title: string, value: unknown): string {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return `<h3>${title}</h3><pre>${esc(text)}</pre>`;
}

function label(kind: SpanRow['kind']): string {
  return kind.replace('_', ' ');
}

export function esc(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${String(c.charCodeAt(0))};`);
}

export function usd(value: number): string {
  if (value === 0) return '$0';
  return value < 0.01 ? `$${value.toFixed(5)}` : `$${value.toFixed(4)}`;
}

export function ms(value: number): string {
  return value < 1000 ? `${String(Math.round(value))} ms` : `${(value / 1000).toFixed(1)} s`;
}

function fmt(n: number): string {
  return n.toLocaleString('en-US');
}
