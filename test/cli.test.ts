import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { run, type Io } from '../src/cli/main.ts';

function memoryIo() {
  const out: string[] = [];
  const err: string[] = [];
  const files = new Map<string, string>();
  const io: Io = {
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    readText: (path) =>
      files.has(path) ? Promise.resolve(files.get(path) ?? '') : readFile(path, 'utf8'),
    writeText: (path, t) => {
      files.set(path, t);
      return Promise.resolve();
    },
    ensureDir: () => Promise.resolve(),
    today: () => '2026-12-15',
  };
  return { io, out, err, files, text: () => out.join('\n') };
}

const DEMO = ['--config', 'examples/demo/router.json', '--pricing', 'examples/demo/pricing.json'];
// In the system temp folder: the memory Io doesn't create directories, and a fresh checkout has no work/.
const DB = join(tmpdir(), `llm-router-cli-test-${String(process.pid)}.db`);

afterAll(async () => {
  for (const suffix of ['', '-wal', '-shm']) await rm(`${DB}${suffix}`, { force: true });
});

describe('cli', () => {
  it('prints help and the version', async () => {
    const m = memoryIo();
    expect(await run(['--help'], { io: m.io })).toBe(0);
    expect(m.text()).toContain('Usage: llm-router <command>');
    expect(await run(['--version'], { io: m.io })).toBe(0);
    expect(m.out.at(-1)).toBe('0.1.0');
  });

  it('exits 2 on usage errors and 1 on bad input', async () => {
    const m = memoryIo();
    expect(await run(['launch'], { io: m.io })).toBe(2);
    expect(await run(['eval', '--nope'], { io: m.io })).toBe(2);
    expect(await run(['run', ...DEMO, '--no-trace'], { io: m.io })).toBe(2);
    expect(
      await run(['eval', ...DEMO, '--no-trace', '--suite', 'missing.json'], { io: m.io }),
    ).toBe(1);
    expect(
      await run(['eval', '--config', 'package.json', '--no-trace', '--suite', 'x'], { io: m.io }),
    ).toBe(1);
    expect(m.err.join('\n')).toMatch(
      /Unknown command: launch[\s\S]*Unknown option[\s\S]*needs a prompt[\s\S]*ENOENT[\s\S]*not valid/,
    );
  });

  it('estimates the sample suite without calling a model', async () => {
    const m = memoryIo();
    expect(await run(['estimate', '--suite', 'examples/suite.json'], { io: m.io })).toBe(0);
    expect(m.text()).toMatch(/rsn-ages\s+sonnet .* rule "reasoning or multi-step"/);
    expect(m.text()).toMatch(/Estimated: routed \$0\.\d+, always opus \$0\.\d+/);
  });

  it('runs one prompt with tools and an acceptance check', async () => {
    const m = memoryIo();
    const code = await run(
      [
        'run',
        ...DEMO,
        '--no-trace',
        '--tools',
        'calculator',
        '--accept',
        '[{"type":"regex","pattern":"^\\\\d+$"}]',
        'What is 17.5% of 2,480? Use the calculator.',
      ],
      { io: m.io },
    );
    expect(code).toBe(0);
    expect(m.out[0]).toBe('434');
    expect(m.err.join('\n')).toMatch(/\[ok\] small \(ok\); started by default/);
    expect(
      await run(['run', ...DEMO, '--no-trace', '--accept', '{"type":1}', 'x'], { io: m.io }),
    ).toBe(1);
  });

  it('benches, then lists, shows, views and replays from the trace store', async () => {
    const m = memoryIo();
    const opts = [...DEMO, '--db', DB];
    expect(
      await run(['bench', ...opts, '--suite', 'examples/demo/suite.json', '--out', 'bench.md'], {
        io: m.io,
        sleep: () => Promise.resolve(),
      }),
    ).toBe(0);
    expect(m.text()).toMatch(/routed\s+7\s+6 \(86%\)/);
    expect(m.text()).toContain('weekdays-march: routed fail (on small), baseline pass');
    expect(m.files.get('bench.md')).toContain('| always large | 7 | 7 (100%) |');

    m.out.length = 0;
    expect(await run(['runs', ...opts], { io: m.io })).toBe(0);
    const routedRun = m.out.find((l) => l.includes('demo (routed)'))?.slice(0, 8) ?? '';
    expect(m.text()).toMatch(/6\/7 passed/);

    m.out.length = 0;
    expect(await run(['show', routedRun, ...opts], { io: m.io })).toBe(0);
    const weekdays =
      m.out
        .find((l) => l.includes('weekdays-march'))
        ?.trim()
        .slice(0, 12) ?? '';
    expect(m.text()).toMatch(/weekdays-march\s+ok\s+small .* FAIL/);

    m.out.length = 0;
    expect(
      await run(
        ['replay', weekdays, ...opts, '--model', 'large', '--suite', 'examples/demo/suite.json'],
        { io: m.io },
      ),
    ).toBe(0);
    expect(m.text()).toMatch(/graded\s+fail\s+pass/);
    expect(m.text()).toContain('  - 22\n  + 23');

    m.out.length = 0;
    expect(await run(['view', routedRun, ...opts, '--out', 'trace.html'], { io: m.io })).toBe(0);
    expect(m.files.get('trace.html')).toContain('demo (routed)');
    expect(await run(['stats', ...opts], { io: m.io })).toBe(0);
    expect(m.text()).toMatch(/small\s+\d+ calls/);
    expect(await run(['show', 'ffffffff', ...opts], { io: m.io })).toBe(1);
  });
});
