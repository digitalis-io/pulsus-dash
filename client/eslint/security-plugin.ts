/**
 * The `security` ESLint rules (plan #198 Part 2a §3.5), in `ci:lint-ts`:
 *
 * - `security/no-iframe` (`ci:no-iframe`; T08-009, VIZ-056), over `src/**` and `e2e/**`: no JSX
 *   `iframe`, `frame`, `frameset`, `object` or `embed`; no `createElement` of those names in any
 *   case; no JSX `srcDoc`, `srcdoc` assignment or `setAttribute('srcdoc')`; no `new DOMParser`
 *   (also `new window.DOMParser`); no `.createContextualFragment(`. Static computed keys
 *   (`document['createElement']('iframe')`) count as the plain name.
 * - `security/no-html-sink` (T18-004), over the same files: no `innerHTML` or `outerHTML`
 *   assignment; no `insertAdjacentHTML`, `setHTMLUnsafe` or `parseHTMLUnsafe` call; no literal
 *   `Reflect.set` or `Object.assign` of `innerHTML`, `outerHTML` or `srcdoc`.
 * - `security/markdown-boundary` (ADR-0024), over `src/**`: `commonmark` only under
 *   `src/security/sanitise/`; `parse5` and `parse5-sax-parser/feedback` only in `findIframes.ts` and
 *   the sanitise tests; never commonmark's `HtmlRenderer` or `XmlRenderer`; never `minimist`; the
 *   bare `parse5-sax-parser` (`SAXParser`, which needs `node:stream`) only in `findIframes.test.ts`.
 * - `security/worker-sink` (`unit:worker-sink-lint`; ADR-0042, T18-005, T03-026), over `src/**`:
 *   workers start only through the two Trusted Types worker policies (see the rule).
 *
 * The rule names are the plugin's own, so no `no-restricted-*` block overrides them.
 */
import type { ESLint, Rule, Scope } from 'eslint';
import type * as ESTree from 'estree';

const EMBEDDING = new Set(['iframe', 'frame', 'frameset', 'object', 'embed']);
const SANITISE = /^src\/security\/sanitise\//;
// findIframes.ts, and the type declaration of the alias it imports (feedback.d.ts).
const FIND_IFRAMES = /^src\/security\/sanitise\/(?:findIframes\.ts|feedback\.d\.ts)$/;
const SANITISE_TEST = /^src\/security\/sanitise\/[^/]+\.test\.tsx?$/;
const SAX_TEST = /^src\/security\/sanitise\/findIframes\.test\.ts$/;
const RENDERERS = new Set(['HtmlRenderer', 'XmlRenderer']);
const FEEDBACK = 'parse5-sax-parser/feedback';

function relative(context: Rule.RuleContext): string {
  const cwd = context.cwd.replace(/\\/g, '/').replace(/\/$/, '');
  const file = context.filename.replace(/\\/g, '/');
  return file.startsWith(`${cwd}/`) ? file.slice(cwd.length + 1) : file;
}

/** A JSX element name node (typed loosely: `estree` has no JSX types). */
interface JsxName {
  type: string;
  name?: unknown;
}

/**
 * The name a member or call target spells statically: an identifier (`a.b`, `b`), a string literal
 * (`a['b']`) or a template literal without expressions (``a[`b`]``); `null` for a dynamic one.
 */
function staticName(node: ESTree.Node | null | undefined): string | null {
  if (node === null || node === undefined) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'Literal') return typeof node.value === 'string' ? node.value : null;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? null;
  }
  return null;
}

/** The property name of `a.b`, `a['b']` or ``a[`b`]``; `null` if computed from an expression. */
function memberName(node: ESTree.Node): string | null {
  if (node.type !== 'MemberExpression') return null;
  if (!node.computed) return node.property.type === 'Identifier' ? node.property.name : null;
  return node.property.type === 'Identifier' ? null : staticName(node.property);
}

/** The called or constructed name: `f`, `a.f`, `a['f']`, ``a[`f`]``. */
function calleeName(node: ESTree.Node): string | null {
  return node.type === 'Identifier' ? node.name : memberName(node);
}

const noIframe: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: { description: 'no embedded documents: iframes, frames, objects, srcdoc, HTML parsing' },
    schema: [],
  },
  create(context) {
    const report = (node: ESTree.Node, what: string): void => {
      context.report({
        node,
        message: `${what} is banned: external content opens as a link in a new tab (ci:no-iframe, T08-009).`,
      });
    };
    return {
      // JSX nodes are not in `estree`; the listener keys are plain selectors.
      JSXOpeningElement(node: ESTree.Node & { name: JsxName }) {
        const n = node.name;
        if (n.type === 'JSXIdentifier' && typeof n.name === 'string' && EMBEDDING.has(n.name)) {
          report(node, `<${n.name}>`);
        }
      },
      JSXAttribute(node: ESTree.Node & { name: JsxName }) {
        const n = node.name;
        if (
          n.type === 'JSXIdentifier' &&
          typeof n.name === 'string' &&
          n.name.toLowerCase() === 'srcdoc'
        ) {
          report(node, 'srcDoc');
        }
      },
      CallExpression(node) {
        const name = calleeName(node.callee);
        if (name === 'createContextualFragment') report(node, 'createContextualFragment');
        if (name === 'setAttribute' || name === 'setAttributeNS') {
          const attr = staticName(node.arguments[name === 'setAttribute' ? 0 : 1]);
          if (attr?.toLowerCase() === 'srcdoc') report(node, `setAttribute('${attr}')`);
        }
        if (name !== 'createElement' && name !== 'createElementNS') return;
        const tag = staticName(node.arguments[name === 'createElement' ? 0 : 1]);
        if (tag !== null && EMBEDDING.has(tag.toLowerCase()))
          report(node, `createElement('${tag}')`);
      },
      NewExpression(node) {
        // `new DOMParser`, `new window.DOMParser`, `new globalThis['DOMParser']`.
        if (calleeName(node.callee) === 'DOMParser') report(node, 'new DOMParser');
      },
      AssignmentExpression(node) {
        if (memberName(node.left)?.toLowerCase() === 'srcdoc') report(node, 'srcdoc');
      },
    };
  },
};

const HTML_PROPERTIES = new Set(['innerHTML', 'outerHTML']);
const UNSAFE_HTML_CALLS = new Set(['insertAdjacentHTML', 'setHTMLUnsafe', 'parseHTMLUnsafe']);

/** A key that writes HTML when set: `innerHTML`, `outerHTML`, `srcdoc` (any case). */
function isSinkKey(name: string | null): name is string {
  return name !== null && (HTML_PROPERTIES.has(name) || name.toLowerCase() === 'srcdoc');
}

/** The key of an object-literal property: `k`, `'k'`, `['k']`; `null` if computed from an expression. */
function propertyKey(p: ESTree.Property | ESTree.SpreadElement): string | null {
  if (p.type !== 'Property') return null;
  if (!p.computed) return p.key.type === 'Identifier' ? p.key.name : staticName(p.key);
  return p.key.type === 'Identifier' ? null : staticName(p.key);
}

/** `Reflect.set` / `Object.assign` (also through a static computed key). */
function isGlobalCall(callee: ESTree.Node, object: string, method: string): boolean {
  return (
    callee.type === 'MemberExpression' &&
    callee.object.type === 'Identifier' &&
    callee.object.name === object &&
    memberName(callee) === method
  );
}

/**
 * HTML string sinks in every literal spelling (T18-004, Trusted Types): `innerHTML` and `outerHTML`
 * assignments; `insertAdjacentHTML`, `setHTMLUnsafe` and `parseHTMLUnsafe` calls; and
 * `Reflect.set(x, k, …)` or `Object.assign(x, {k: …})` with a literal `innerHTML`, `outerHTML` or
 * `srcdoc` key. Names and static computed keys count alike. The plain assignment forms are also in
 * `eslint.config.js` `bannedSyntax`; this rule's name is its own, so no `no-restricted-syntax`
 * override drops it.
 *
 * Out of scope for this backstop: keys computed at run time, arbitrary aliasing (`const s =
 * el.setHTMLUnsafe; s(…)`), and a detached or bound `createContextualFragment`. The primary defence
 * is the renderer's design: it builds React elements from the parsed tree and has no HTML string
 * sink (T24-004).
 */
const noHtmlSink: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: { description: 'no HTML string sinks, also through static computed keys' },
    schema: [],
  },
  create(context) {
    const report = (node: ESTree.Node, what: string): void => {
      context.report({ node, message: `${what} is banned (Trusted Types, T18-004).` });
    };
    return {
      AssignmentExpression(node) {
        const name = memberName(node.left);
        if (name !== null && HTML_PROPERTIES.has(name)) report(node, `${name} assignment`);
      },
      CallExpression(node) {
        const name = calleeName(node.callee);
        if (name !== null && UNSAFE_HTML_CALLS.has(name)) {
          report(node, name);
          return;
        }
        if (isGlobalCall(node.callee, 'Reflect', 'set')) {
          const key = staticName(node.arguments[1]);
          if (isSinkKey(key)) report(node, `Reflect.set of ${key}`);
          return;
        }
        if (isGlobalCall(node.callee, 'Object', 'assign')) {
          for (const arg of node.arguments.slice(1)) {
            if (arg.type !== 'ObjectExpression') continue;
            for (const p of arg.properties) {
              const key = propertyKey(p);
              if (isSinkKey(key)) report(p, `Object.assign of ${key}`);
            }
          }
        }
      },
    };
  },
};

/** Why `source` may not be imported from `rel`, or null if it may. */
function boundary(source: string, rel: string): string | null {
  if (source === 'minimist' || source.startsWith('minimist/')) {
    return 'minimist is commonmark’s CLI dependency and never reaches the browser (ADR-0024).';
  }
  if (source === 'commonmark' || source.startsWith('commonmark/')) {
    return SANITISE.test(rel)
      ? null
      : 'commonmark is imported only under src/security/sanitise/ (ADR-0024, T24-004).';
  }
  if (
    source === 'parse5-sax-parser' ||
    (source.startsWith('parse5-sax-parser/') && source !== FEEDBACK)
  ) {
    return SAX_TEST.test(rel)
      ? null
      : 'parse5-sax-parser’s SAXParser needs node:stream: use parse5-sax-parser/feedback in findIframes.ts (ADR-0024).';
  }
  if (source === 'parse5' || source.startsWith('parse5/') || source === FEEDBACK) {
    return FIND_IFRAMES.test(rel) || SANITISE_TEST.test(rel)
      ? null
      : `${source} is imported only by src/security/sanitise/findIframes.ts (ADR-0024).`;
  }
  return null;
}

const markdownBoundary: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: { description: 'the Markdown and HTML parsers stay inside the sanitiser (ADR-0024)' },
    schema: [],
  },
  create(context) {
    const rel = relative(context);
    const source = (node: ESTree.Node, s: ESTree.Node | null | undefined): void => {
      if (s?.type !== 'Literal' || typeof s.value !== 'string') return;
      const why = boundary(s.value, rel);
      if (why !== null) context.report({ node, message: why });
    };
    const renderer = (node: ESTree.Node, name: string): void => {
      if (RENDERERS.has(name)) {
        context.report({
          node,
          message: `commonmark’s ${name} builds an HTML or XML string: render the tree (T24-004).`,
        });
      }
    };
    return {
      ImportDeclaration(node) {
        source(node, node.source);
      },
      ExportNamedDeclaration(node) {
        source(node, node.source);
      },
      ExportAllDeclaration(node) {
        source(node, node.source);
      },
      ImportExpression(node) {
        source(node, node.source);
      },
      ImportSpecifier(node) {
        const imported = node.imported;
        renderer(node, imported.type === 'Identifier' ? imported.name : String(imported.value));
      },
      MemberExpression(node) {
        const p = node.property;
        if (!node.computed && p.type === 'Identifier') renderer(node, p.name);
        else if (p.type === 'Literal' && typeof p.value === 'string') renderer(node, p.value);
      },
      Identifier(node: ESTree.Identifier & Rule.NodeParentExtension) {
        const parent = node.parent;
        // Import specifiers and member properties are reported above.
        if (parent.type === 'ImportSpecifier') return;
        if (parent.type === 'MemberExpression' && parent.property === node) return;
        renderer(node, node.name);
      },
    };
  },
};

/** The modules that may construct a `Worker`: the two worker policy modules (ADR-0042). */
const WORKER_SPAWNERS = new Set(['src/engine/wasm/workers.ts', 'src/workers/policy.ts']);
/** The modules that may import `?worker` / `?worker&url`: the two worker lists (ADR-0042). */
const WORKER_LISTS = new Set(['src/engine/wasm/workerUrls.ts', 'src/workers/urls.ts']);
/** The T18-005 policy modules: the only `createPolicy` callers. */
const POLICY_MODULES = new Set([
  'src/security/trusted-types.ts',
  'src/engine/wasm/workers.ts',
  'src/workers/policy.ts',
]);
/** A Vite worker import query: `?worker`, `?worker&url`, `?url&worker`, `?sharedworker`, … */
const WORKER_QUERY = /\?(?:[^#]*&)?(?:shared)?worker(?:&|#|$)/;
const SHARED_WORKER_QUERY = /\?(?:[^#]*&)?sharedworker(?:&|#|$)/;
const GLOBALS = new Set(['window', 'self', 'globalThis']);
/** Test files and test helpers: the only files where a locally declared `Worker` is a test double. */
const TEST_FILE = /\.test\.tsx?$|^src\/test\//;

/** True when `id` names a binding declared in the file, not the global. */
function isLocalBinding(context: Rule.RuleContext, id: ESTree.Identifier): boolean {
  for (
    let scope: Scope.Scope | null = context.sourceCode.getScope(id);
    scope;
    scope = scope.upper
  ) {
    const v = scope.set.get(id.name);
    if (v !== undefined) return v.defs.length > 0;
  }
  return false;
}

/**
 * `x` or `window.x` / `self.x` / `globalThis['x']`: the global named `name`. With `doubles` (a test
 * file's context), an `x` declared in the file is a test double, not the global. Elsewhere a local
 * `x` counts as the global, so an alias (`const Worker = globalThis.Worker`) cannot evade the rule.
 */
function isGlobal(node: ESTree.Node, name: string, doubles?: Rule.RuleContext): boolean {
  if (node.type === 'Identifier')
    return node.name === name && (doubles === undefined || !isLocalBinding(doubles, node));
  return (
    node.type === 'MemberExpression' &&
    node.object.type === 'Identifier' &&
    GLOBALS.has(node.object.name) &&
    memberName(node) === name
  );
}

/** `new URL(…, import.meta.url)`: the bundler's worker pattern, which bypasses the allowlist. */
function isImportMetaUrl(node: ESTree.Node | undefined): boolean {
  if (node?.type !== 'NewExpression' || !isGlobal(node.callee, 'URL')) return false;
  const base = node.arguments[1];
  return (
    base?.type === 'MemberExpression' &&
    base.object.type === 'MetaProperty' &&
    memberName(base) === 'url'
  );
}

/** `navigator.serviceWorker.register` (also through `window.navigator`). */
function isServiceWorkerRegister(callee: ESTree.Node): boolean {
  if (callee.type !== 'MemberExpression' || memberName(callee) !== 'register') return false;
  const sw = callee.object;
  return (
    sw.type === 'MemberExpression' &&
    memberName(sw) === 'serviceWorker' &&
    isGlobal(sw.object, 'navigator')
  );
}

/** The `src/`-relative path a relative import of `rel` names, or null for a bare specifier. */
function importTarget(rel: string, source: string): string | null {
  if (!source.startsWith('./') && !source.startsWith('../')) return null;
  const parts = rel.split('/').slice(0, -1);
  for (const seg of source.split('?')[0]?.split('/') ?? []) {
    if (seg === '..') parts.pop();
    else if (seg !== '.' && seg !== '') parts.push(seg);
  }
  return parts.join('/');
}

const inDir = (path: string, dir: string): boolean => path === dir || path.startsWith(`${dir}/`);

/**
 * `security/worker-sink` (ADR-0042 decision 3, T18-005, T03-026), over `src/**`: `new Worker` only
 * in the two worker policy modules (`engine/wasm/workers.ts`, `workers/policy.ts`), and never with
 * `new URL(…, import.meta.url)`; `?worker` and `?worker&url` imports only in the two worker lists
 * (`engine/wasm/workerUrls.ts`, `workers/urls.ts`), `?sharedworker` nowhere; no `new SharedWorker`,
 * `navigator.serviceWorker.register` or `importScripts` anywhere; `createPolicy` only in the
 * T18-005 policy modules; and no import between `src/workers/` and `src/engine/`, either way
 * (decision 4). Globals count through `window.`, `self.` and `globalThis.` and static computed keys;
 * a locally declared `Worker` is exempt as a test double only in test files.
 */
const workerSink: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: { description: 'workers start only through the two Trusted Types worker policies' },
    schema: [],
  },
  create(context) {
    const rel = relative(context);
    const doubles = TEST_FILE.test(rel) ? context : undefined;
    const report = (node: ESTree.Node, message: string): void => {
      context.report({ node, message });
    };
    const source = (node: ESTree.Node, s: ESTree.Node | null | undefined): void => {
      if (s?.type !== 'Literal' || typeof s.value !== 'string') return;
      const spec = s.value;
      if (SHARED_WORKER_QUERY.test(spec)) {
        report(node, `${spec}: shared workers are banned (ADR-0042, T18-005).`);
      } else if (WORKER_QUERY.test(spec) && !WORKER_LISTS.has(rel)) {
        report(
          node,
          `${spec}: worker URLs are imported only in src/workers/urls.ts (application) or src/engine/wasm/workerUrls.ts (engine); start a worker with spawnAppWorker (ADR-0042, T03-026).`,
        );
      }
      const target = importTarget(rel, spec);
      if (target === null) return;
      if (inDir(rel, 'src/workers') && inDir(target, 'src/engine')) {
        report(node, 'src/workers/ imports nothing from src/engine/ (ADR-0042 decision 4).');
      } else if (inDir(rel, 'src/engine') && inDir(target, 'src/workers')) {
        report(
          node,
          'src/engine/ imports nothing from src/workers/ (ADR-0042 decision 4, T03-001).',
        );
      }
    };
    return {
      NewExpression(node) {
        if (isGlobal(node.callee, 'SharedWorker', doubles)) {
          report(node, 'new SharedWorker is banned (ADR-0042, T18-005).');
          return;
        }
        if (!isGlobal(node.callee, 'Worker', doubles)) return;
        if (isImportMetaUrl(node.arguments[0])) {
          report(
            node,
            'new Worker(new URL(…, import.meta.url)) bypasses the worker allowlist: list the worker in src/workers/urls.ts and start it with spawnAppWorker (ADR-0042, T03-026).',
          );
        } else if (!WORKER_SPAWNERS.has(rel)) {
          report(
            node,
            'new Worker only in src/workers/policy.ts (spawnAppWorker) and src/engine/wasm/workers.ts (ADR-0042, T18-005).',
          );
        }
      },
      CallExpression(node) {
        const callee = node.callee;
        if (isGlobal(callee, 'importScripts')) {
          report(node, 'importScripts is banned (ADR-0042, T18-005).');
        } else if (isServiceWorkerRegister(callee)) {
          report(node, 'navigator.serviceWorker.register is banned (ADR-0042, T18-005).');
        } else if (memberName(callee) === 'createPolicy' && !POLICY_MODULES.has(rel)) {
          report(
            node,
            'Trusted Types policies are created only in the T18-005 policy modules (src/security/trusted-types.ts, src/engine/wasm/workers.ts, src/workers/policy.ts).',
          );
        }
      },
      ImportDeclaration(node) {
        source(node, node.source);
      },
      ExportNamedDeclaration(node) {
        source(node, node.source);
      },
      ExportAllDeclaration(node) {
        source(node, node.source);
      },
      ImportExpression(node) {
        source(node, node.source);
      },
    };
  },
};

const plugin = {
  meta: { name: 'security' },
  rules: {
    'no-iframe': noIframe,
    'no-html-sink': noHtmlSink,
    'markdown-boundary': markdownBoundary,
    'worker-sink': workerSink,
  },
} satisfies ESLint.Plugin;

export const SECURITY_RULE_IDS = Object.keys(plugin.rules).map((r) => `security/${r}`);

export default plugin;
