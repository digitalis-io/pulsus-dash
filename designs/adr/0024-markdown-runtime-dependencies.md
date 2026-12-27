# ADR-0024: Markdown runtime dependencies (`commonmark`, `parse5`, `parse5-sax-parser`); amends 0014 §7

| | |
|---|---|
| **Status** | Accepted (2026-11-25, on merge of #153, under the owner's standing authorisation for pipeline design changes) |
| **Amends** | [ADR-0014](0014-typescript-react-web-client.md) §7, the runtime dependency allowlist: three packages and their closure. The rest of ADR-0014 is unchanged |
| **Source** | Issue #153 part A (the Text / Markdown widget and the one Markdown renderer, VIZ-054, VIZ-056) |
| **Amended** | 2026-12-17 by #752: decision 4, one `entities` version (an npm override) |
| **See** | [T24](../technical/T24-geo-schematic-and-widget-panels.md) §5.2, §5.4, T24-004, T24-006; [T18](../technical/T18-security.md) T18-005, T18-013; [T08](../technical/T08-dom-component-kit.md) T08-011 |

## Context

ADR-0014 §7 allowlists runtime dependencies in `client/dependency-policy.json`; adding one is a
reviewed change. T18-013 needs a CommonMark parser that yields a syntax tree, rendered by our own
renderer into React elements. The import of iframe panels (VIZ-056) needs the spec HTML tree and
tokenizer, to find iframe destinations in raw HTML, without a Trusted Types sink (T18-005).

## Decision

1. **Allowlist** `commonmark` 0.31.2 (BSD-2-Clause; closure `entities` 3.0.1 BSD-2-Clause, since
   #752 the override's 9.0.0 (decision 4), `mdurl` 1.0.1 MIT, `minimist` 1.2.8 MIT), `parse5` 8.1.1 (MIT; closure `entities` 9.0.0 BSD-2-Clause) and
   `parse5-sax-parser` 8.0.1 (MIT).
2. **Used together as a union.** `findIframes` takes the union of the `parse5` tree and the
   `parse5-sax-parser` tokens (T24 §5.2): each covers a context the other misses.
3. **Policy entries.** `runtimeAllowlist` gains `commonmark`, `parse5` and `parse5-sax-parser`;
   `runtimeClosure.markdown` is those plus `entities`, `mdurl` and `minimist`. `parse5` moves from
   devDependencies to dependencies; `@types/commonmark` is a dev dependency. The implementation
   issue (T24 A1) makes these changes.
4. **One `entities` version** (amended by #752). `client/package.json` overrides commonmark's
   `entities` to 9.0.0, the version `parse5` ships: `"overrides": { "commonmark": { "entities":
   "9.0.0" } }`. `minimist` is CLI-only and is never imported.
   - *Reason.* `entities` 3.0.1 carried its own HTML decode table, about 80 KB of minified source
     (17.6 KB brotli) beside 9.0.0's 26 KB; with the stub API's removal it made the 40 KB of
     headroom #752 needed under the ADR-0014 §8 total, which stayed at 1 200 000 B then.
   - *Equivalence.* `commonmark` imports only `decodeHTMLStrict` (`lib/common.js`,
     `lib/inlines.js`), once per matched entity reference. Both versions export it with the same
     meaning: a named or numeric reference is decoded only when it ends in a semicolon, from the
     same HTML5 entity list, with the same replacement of invalid code points. The #752 code
     review compared 3.0.1's strict decoder with 9.0.0's on 2 251 named and numeric cases and
     found no difference; the Markdown unit tests and the whole XSS corpus (`e2e:widget-text-xss`,
     the board-load baseline included) pass on 9.0.0.
   - *Guard.* `check-bundle-modules.ts` fails `duplicate-package` if a second copy of any package
     reaches a chunk again. On a `commonmark` update the override is dropped if its range admits
     9.x, else the imports are checked to be `decodeHTMLStrict` only.

## Consequences

- The Markdown and parse5 code loads as lazy chunks within the ADR-0014 §8 budgets.
- The audit and licence gates apply to the new packages: `ci:dep-audit` (the allowlist and
  licences) and `ci:npm-audit`.

## Alternatives considered

| Alternative | Why not |
|---|---|
| `markdown-it` | Its dependency `argparse` is Python-2.0 licensed, which is not on the ADR-0014 §7 licence allowlist |
| `micromark` | 20+ packages |
| Our own parsers | Hand-written scanning is rejected (T24 §12); the spec parsers define the contexts |
| `DOMParser` | A Trusted Types sink (T18-005) |
| Either parse5 mode alone | Each misses a context the other covers (T24 §5.2) |
