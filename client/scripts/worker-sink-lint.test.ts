/**
 * `unit:worker-sink-lint` (ADR-0042 decision 3, T18-005, T03-026): the `security/worker-sink` rule
 * under ESLint's RuleTester. `new Worker` passes only in the two worker policy modules; a
 * `new Worker(new URL(…, import.meta.url))`, a `?worker` or `?worker&url` import outside the two URL
 * modules, `new SharedWorker`, `navigator.serviceWorker.register`, `importScripts`, `createPolicy`
 * outside the T18-005 policy modules, and an import between `src/workers/` and `src/engine/` (either
 * way) each fail. The full config applies the rule to every `src/` file.
 */
import { ESLint, RuleTester } from 'eslint';
import { fileURLToPath } from 'node:url';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';
import security from '../eslint/security-plugin.ts';

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const cwd = fileURLToPath(new URL('..', import.meta.url));
const file = (rel: string): string => `${cwd}${rel}`;

const tester = new RuleTester({
  languageOptions: { parser: tseslint.parser, ecmaVersion: 'latest', sourceType: 'module' },
});

const rule = security.rules['worker-sink'];

const ENGINE_POLICY = 'src/engine/wasm/workers.ts';
const APP_POLICY = 'src/workers/policy.ts';
const ENGINE_URLS = 'src/engine/wasm/workerUrls.ts';
const APP_URLS = 'src/workers/urls.ts';

const bad = (code: string, rel: string) => ({
  code,
  filename: file(rel),
  errors: 1,
});

tester.run('security/worker-sink', rule, {
  valid: [
    // The two worker policy modules start workers through their policies.
    {
      code: "new Worker(scriptUrl(RENDER_URL), { type: 'module' });",
      filename: file(ENGINE_POLICY),
    },
    {
      code: "new Worker(appUrl(name), { type: 'module', name: `dash-${name}` });",
      filename: file(APP_POLICY),
    },
    // The two URL modules hold the `?worker&url` imports.
    {
      code: "export { default as RENDER_URL } from './render.worker.ts?worker&url';",
      filename: file(ENGINE_URLS),
    },
    {
      code: "import table from '../vis/table/table.worker.ts?worker&url';\nexport const A = { table };",
      filename: file(APP_URLS),
    },
    // The T18-005 policy modules create their policies.
    {
      code: "trustedTypes.createPolicy('pulsus-engine', { createScriptURL: admit });",
      filename: file(ENGINE_POLICY),
    },
    {
      code: "trustedTypes.createPolicy('pulsus-app-workers', { createScriptURL: admit });",
      filename: file(APP_POLICY),
    },
    {
      code: "trustedTypes.createPolicy('pulsus-sanitised', { createHTML: h });",
      filename: file('src/security/trusted-types.ts'),
    },
    // Callers spawn by name; a worker's own imports are ordinary.
    {
      code: "import { spawnAppWorker } from '../../workers/policy';\nspawnAppWorker('table');",
      filename: file('src/vis/table/viewClient.ts'),
    },
    { code: "import { scriptUrl } from './workers';", filename: file('src/engine/wasm/engine.ts') },
    { code: "import { APP_WORKERS } from './urls';", filename: file(APP_POLICY) },
    { code: "import { x } from '../vis/table/view';", filename: file('src/workers/x.ts') },
    { code: "import { y } from '../api';", filename: file('src/engine/wasm/x.ts') },
    // A test double declared in the file is not the global `Worker`.
    {
      code: 'class Worker {\n  constructor(readonly f: unknown) {}\n}\nexport const w = new Worker(() => 1);',
      filename: file('src/engine/bootChain.test.ts'),
    },
    {
      code: 'class Worker {}\nexport const w = new Worker();',
      filename: file('src/test/fakeWorker.ts'),
    },
    // Plain URLs and a fake `createPolicy` property are not sinks.
    { code: "const u = new URL('./x', import.meta.url);", filename: file('src/x.ts') },
    { code: 'const tt = { createPolicy: () => null };', filename: file('src/x.test.ts') },
  ],
  invalid: [
    // `new Worker` outside the two policy modules, in any spelling.
    bad("new Worker('/assets/x.js');", 'src/vis/table/viewClient.ts'),
    bad("new window.Worker('/assets/x.js');", 'src/x.ts'),
    bad("new globalThis['Worker']('/assets/x.js');", 'src/x.ts'),
    bad("new Worker('/assets/x.js');", 'src/engine/wasm/engine.ts'),
    bad("new Worker('/assets/x.js');", 'src/dev/engineProbe.ts'),
    // Outside test files a local `Worker` is not a test double: an alias cannot evade the rule.
    bad(
      "const Worker = globalThis.Worker;\nexport const w = new Worker('/assets/x.js');",
      'src/x.ts',
    ),
    bad('class Worker {}\nexport const w = new Worker();', 'src/vis/x.ts'),
    bad("const SharedWorker = window.SharedWorker;\nnew SharedWorker('/x.js');", 'src/x.ts'),
    // The bundler's worker pattern bypasses the allowlist, even in a policy module.
    bad(
      "new Worker(new URL('./table.worker.ts', import.meta.url), { type: 'module' });",
      'src/vis/table/viewClient.ts',
    ),
    bad("new Worker(new URL('./x.worker.ts', import.meta.url));", APP_POLICY),
    bad("new Worker(new URL('./x.worker.ts', import.meta.url));", ENGINE_POLICY),
    // `?worker` and `?worker&url` imports outside the two URL modules.
    bad("import W from './table.worker.ts?worker';", 'src/vis/table/viewClient.ts'),
    bad("import u from './table.worker.ts?worker&url';", 'src/vis/table/viewClient.ts'),
    bad("export { default } from '../vis/x.worker.ts?worker&url';", APP_POLICY),
    bad("const m = import('./x.worker.ts?worker');", 'src/x.ts'),
    bad("import u from './x.worker.ts?url&worker';", 'src/x.ts'),
    bad("import W from './x.ts?sharedworker';", APP_URLS),
    // Other worker sinks, anywhere.
    bad("new SharedWorker('/assets/x.js');", APP_POLICY),
    bad("new window.SharedWorker('/assets/x.js');", 'src/x.ts'),
    bad("navigator.serviceWorker.register('/sw.js');", 'src/x.ts'),
    bad("window.navigator.serviceWorker.register('/sw.js');", 'src/x.ts'),
    bad("importScripts('/assets/x.js');", 'src/vis/table/table.worker.ts'),
    bad("self.importScripts('/assets/x.js');", 'src/x.worker.ts'),
    // `createPolicy` outside the T18-005 policy modules.
    bad("trustedTypes.createPolicy('x', {});", 'src/x.ts'),
    bad("window.trustedTypes.createPolicy('pulsus-app-workers', {});", 'src/vis/x.ts'),
    bad("trustedTypes['createPolicy']('pulsus-engine', {});", 'src/engine/wasm/engine.ts'),
    // The import boundary between src/workers/ and src/engine/ (ADR-0042 decision 4).
    bad("import { scriptUrl } from '../engine/wasm/workers';", APP_POLICY),
    bad("import { RENDER_URL } from '../engine/wasm/workerUrls';", APP_URLS),
    bad("export * from '../engine/api';", 'src/workers/x.ts'),
    bad("import { spawnAppWorker } from '../../workers/policy';", 'src/engine/wasm/engine.ts'),
    bad("import { APP_WORKERS } from '../workers/urls';", 'src/engine/index.ts'),
    bad("const p = import('../../workers/policy');", 'src/engine/wasm/x.ts'),
  ],
});

describe('unit:worker-sink-lint: configuration', () => {
  it('the full config applies security/worker-sink to src/ files, tests included', async () => {
    const full = new ESLint({ cwd });
    for (const f of ['src/x.ts', 'src/x.tsx', 'src/x.test.ts', APP_POLICY, ENGINE_POLICY]) {
      const c = (await full.calculateConfigForFile(f)) as { rules?: Record<string, unknown> };
      expect(c.rules?.['security/worker-sink'], f).toEqual([2]);
    }
    // The full config loads the type-aware parser once per file: slow on a loaded host.
  }, 30_000);
});
