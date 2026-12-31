/**
 * `names/no-built-in-names` (`ci:no-built-in-names`, SRF-085, T06-031): the code of traces has no attribute built in,
 * neither by its whole name nor by its beginning. Which attribute splits a trace, a list or the map comes from the data.
 * It looks at string and template literals, not at import paths. Tests and the made-up data of the stub may have them.
 * The server's half is `TestNoBuiltInNames` (`server/internal/gateway`), which reads GROUPS from here.
 */
import type { ESLint, Linter, Rule } from 'eslint';
import type * as ESTree from 'estree';

/** The groups of the semantic conventions, and names of other makers for the same. */
const GROUPS =
  'app|aws|azure|browser|cicd|client|cloud|code|container|db|deployment|destination|device|dns|enduser|error|exception|faas|feature_flag|gcp|gen_ai|graphql|host|http|jvm|k8s|messaging|net|network|os|otel|peer|process|rpc|server|service|session|source|system|telemetry|thread|tls|url|user|user_agent|vcs';

const SCOPE = '(?:resource|span|event|scope|link)?\\.';

/**
 * A name (`http.route`, `span.http.route`), or the beginning of one at the end of the text: after its scope (`span.http.`)
 * or alone (`http.`). Else it is a sentence that ends with such a word.
 */
export const BUILT_IN_NAME = new RegExp(
  [
    `(?<![\\w./-])(?:${SCOPE})?(?:${GROUPS})\\.[a-z_]`,
    `(?<![\\w./-])${SCOPE}(?:${GROUPS})\\.$`,
    `^(?:${GROUPS})\\.$`,
    '\\b(?:service_name|serviceName|rootServiceName)\\b',
  ].join('|'),
);

/** What an import path stands in. */
const PATHS = new Set([
  'ImportDeclaration',
  'ExportNamedDeclaration',
  'ExportAllDeclaration',
  'ImportExpression',
]);

const rule: Rule.RuleModule = {
  meta: { type: 'problem', schema: [] },
  create(context) {
    const check = (node: ESTree.Node, text: string): void => {
      if (!BUILT_IN_NAME.test(text)) return;
      context.report({
        node,
        message: `No attribute is built in: "${text}". Take it from the data or the control (SRF-085).`,
      });
    };
    return {
      Literal(node) {
        const parent = (node as Partial<Rule.NodeParentExtension>).parent?.type ?? '';
        if (typeof node.value === 'string' && !PATHS.has(parent)) check(node, node.value);
      },
      TemplateElement(node) {
        check(node, node.value.cooked ?? node.value.raw);
      },
    };
  },
};

export const noBuiltInNames: Linter.Config = {
  files: [
    'src/api/traces.ts',
    'src/api/http/traces.ts',
    'src/boards/tracePanel.ts',
    'src/boards/useTracePanelRun.ts',
    'src/editor/lang/traceql/**/*.ts',
    'src/i18n/messages.traces*.ts',
    'src/pages/board/trace/**/*.{ts,tsx}',
    'src/pages/traces/**/*.{ts,tsx}',
    'src/state/tracesParams.ts',
    'src/traces/**/*.{ts,tsx}',
  ],
  ignores: ['**/*.test.{ts,tsx}'],
  plugins: { names: { rules: { 'no-built-in-names': rule } } satisfies ESLint.Plugin },
  rules: { 'names/no-built-in-names': 'error' },
};
