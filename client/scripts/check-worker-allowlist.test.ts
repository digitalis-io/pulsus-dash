/**
 * `ci:worker-allowlist` (ADR-0042 decision 3, T05 §7.1): every worker entry of a build is on exactly
 * one list, the engine's (`engine/wasm/workerUrls.ts`) or the application's (`workers/urls.ts`);
 * every `src/**\/*.worker.ts` is listed; application workers are `assets/app-*` bundles, never
 * `dash-engine-*`; no worker chunk holds the message catalogue. Each fixture failure names the file.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { checkWorkerAllowlist } from './check-worker-allowlist.ts';

const clientRoot = fileURLToPath(new URL('..', import.meta.url));
const fx = fileURLToPath(new URL('./__fixtures__/worker-allowlist/', import.meta.url));
const CACHE = `${fx}cache`;

function cli(src: string, dir: string): { status: number | null; stderr: string } {
  const r = spawnSync(
    process.execPath,
    ['scripts/check-worker-allowlist.ts', '--src', `${fx}${src}`, '--cache', CACHE, dir],
    { cwd: clientRoot, encoding: 'utf8' },
  );
  return { status: r.status, stderr: r.stderr };
}

describe('ci:worker-allowlist', () => {
  it('passes when the lists are disjoint and match the built worker entries', () => {
    expect(checkWorkerAllowlist(`${fx}src-ok`, CACHE, ['dist'])).toEqual([]);
    expect(cli('src-ok', 'dist')).toEqual({ status: 0, stderr: '' });
  });

  it('fails on an unlisted *.worker.ts and names it', () => {
    const f = checkWorkerAllowlist(`${fx}src-unlisted`, CACHE, ['dist']);
    expect(f.map((x) => [x.rule, x.file])).toEqual([
      ['worker-unlisted', 'src/vis/extra/extra.worker.ts'],
    ]);
    const r = cli('src-unlisted', 'dist');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('error[worker-unlisted] src/vis/extra/extra.worker.ts');
  });

  it('fails on a worker on both lists and names it', () => {
    const f = checkWorkerAllowlist(`${fx}src-both`, CACHE, ['dist']);
    expect(f.map((x) => [x.rule, x.file])).toContainEqual([
      'worker-on-both-lists',
      'src/engine/wasm/render.worker.ts',
    ]);
    const r = cli('src-both', 'dist');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('error[worker-on-both-lists] src/engine/wasm/render.worker.ts');
  });

  it('fails on an application worker emitted as dash-engine-* and names it', () => {
    const f = checkWorkerAllowlist(`${fx}src-ok`, CACHE, ['engine-named']);
    expect(f.map((x) => [x.rule, x.file, x.subject])).toEqual([
      ['app-worker-name', 'src/vis/table/table.worker.ts', 'assets/dash-engine-table.worker-f6.js'],
    ]);
    const r = cli('src-ok', 'engine-named');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('error[app-worker-name] src/vis/table/table.worker.ts');
  });

  it('fails on a worker chunk that holds the message catalogue and names it', () => {
    const f = checkWorkerAllowlist(`${fx}src-ok`, CACHE, ['catalogue']);
    expect(f.map((x) => [x.rule, x.file, x.subject])).toEqual([
      ['worker-catalogue', 'src/vis/table/table.worker.ts', 'assets/app-table.worker-f6.js'],
    ]);
    const r = cli('src-ok', 'catalogue');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('error[worker-catalogue] src/vis/table/table.worker.ts');
  });

  it('a missing module graph is an input error (exit 2)', () => {
    expect(cli('src-ok', 'no-such-build').status).toBe(2);
  });
});
