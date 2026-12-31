/** ci:no-built-in-names: the code of traces names no attribute (SRF-085). */
import { ESLint } from 'eslint';
import { fileURLToPath } from 'node:url';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';
import { noBuiltInNames } from '../eslint/built-in-names.ts';

const eslint = new ESLint({
  cwd: fileURLToPath(new URL('..', import.meta.url)),
  overrideConfigFile: true,
  overrideConfig: [
    {
      files: ['**/*.{ts,tsx}'],
      languageOptions: {
        parser: tseslint.parser,
        parserOptions: { ecmaFeatures: { jsx: true } },
      },
    },
    noBuiltInNames,
  ],
});

async function found(code: string, filePath = 'src/pages/traces/find/x.tsx'): Promise<number> {
  const [r] = await eslint.lintText(`${code}\n`, { filePath });
  expect(r?.messages.filter((m) => m.fatal === true)).toEqual([]);
  return r?.messages.length ?? 0;
}

describe('ci:no-built-in-names', () => {
  it.each([
    "const a = 'service.name';",
    "const a = 'resource.service.name';",
    "const a = '{ .http.route = 1 }';",
    'const a = `{ span.db.system = "${x}" }`;',
    "const a = k.startsWith('k8s.');",
    "const a = r['rootServiceName'];",
    'const a = <b title="host.name" />;',
  ])('refuses %s', async (code) => {
    expect(await found(code)).toBe(1);
  });

  it.each([
    "const a = 'trace:duration';",
    "const a = 'name';",
    "const a = 'title.find';",
    "import { x } from '../../http/service.name';",
    'const a = `${attribute.scope}.${attribute.key}`;',
    'const a = props.service.name;',
    "const a = 'https://docs.example/service.html';",
  ])('takes %s', async (code) => {
    expect(await found(code)).toBe(0);
  });

  it('looks at the code of traces alone, not at tests and made-up data', async () => {
    const code = "const a = 'service.name';";
    expect(await found(code, 'src/traces/read/x.ts')).toBe(1);
    expect(await found(code, 'src/editor/lang/traceql/x.ts')).toBe(1);
    for (const path of [
      'src/traces/read/x.test.ts',
      'src/api/stub/traces/index.ts',
      'src/logs/x.ts',
    ]) {
      expect(await found(code, path), path).toBe(0);
    }
  });
});
