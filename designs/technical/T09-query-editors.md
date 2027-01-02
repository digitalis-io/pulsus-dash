# T09 — Query editors: PromQL, LogQL, TraceQL

| | |
|---|---|
| **Status** | Review |
| **Version** | 1.60-rc · 2027-01-02 |
| **Milestone** | M-UI1 (PromQL editor, errors on run, completion, explain, controls beside the text, auto-vis hint; LogQL validation on run and label/value completion for LogQL panels) → M-UI2 (pre-run positioned diagnostics and formatting from the WASM parser crates (SRF-078), LogQL detected fields, LogQL ⌘K detection, TraceQL, profile selectors, ⌘K detection for all four, history) → M-UI4 (alert-rule editor, AI explain/generate, virtual-source diagnostics) → M-UI5 (Board variables UI, LogQL/TraceQL builders) |
| **Related ADRs** | [ADR-0014](../adr/0014-typescript-react-web-client.md), [ADR-0015](../adr/0015-go-bff.md) (supersede ADR-0001, ADR-0002 and ADR-0004), [ADR-0012](../adr/0012-derived-state-in-postgres.md), [ADR-0018](../adr/0018-query-language-modules.md), [ADR-0021](../adr/0021-query-planning-is-server-side.md) |
| **Source draft** | plans/tech/T09-query-editors.md (not tracked) |

## 0. Applicability under ADR-0014 and ADR-0015 (2026-11-19)

The editor is TypeScript on CodeMirror 6 ([ADR-0014](../adr/0014-typescript-react-web-client.md)
§1), and the BFF is Go ([ADR-0015](../adr/0015-go-bff.md)) and parses PromQL only to plan it
([ADR-0021](../adr/0021-query-planning-is-server-side.md)); PulsusDB stays the authority on validity
(T09-002). PulsusDB's parser is reached **through the BFF** first and, later, **in the browser** as
PulsusDB's parser crates compiled to WASM. Requirements, rules and budgets stand except where
revised below.

| Was (Rust/Leptos) | Now (TS, under `client/src/editor/`) |
|---|---|
| `dash-lang` crate and `QueryLanguage` trait (T09-001) | `lang/` with a TS `QueryLanguage` interface (§5.1); implementations `RemoteValidator` (BFF → PulsusDB) now and `WasmValidator` (PulsusDB crates in an editor worker) later |
| Textarea overlay (§4.3, T09-004) | CodeMirror 6 (§4.3, T09-004 revised) |
| `dash-qlex` highlight lexers | PromQL: the upstream open-source Lezer PromQL grammar (Apache-2.0, on the `client/dependency-policy.json` allowlist), incremental and error-tolerant. LogQL and TraceQL: in-house CodeMirror stream tokenizers implementing the `dash-qlex` design (resumable per line, never fail). PromQL v1 (#63): `@prometheus-io/codemirror-promql` supplies the Lezer language with its completion and linter off; completion is our `CompleteStrategy` (`lang/promql/promClient.ts`) behind a guard, over the BFF `/prom/*` routes until `/suggest` exists; it leaves out only the matcher under the caret, copies kept matchers' source text and decodes the edited label name. LogQL v1 (#66): `lang/logql/lexer.ts`, one context-free scanner (`scanAt`) driving a CodeMirror `StreamLanguage` (resumable per line) and the whole-text lexer of the caret context, with a mode stack (selector, parens, grouping, range; at most 64 frames) |
| `dash-qctx` tolerant context parser | `lang/context.ts`: the `CaretContext` of §4.4 from the Lezer tree (PromQL) or from the tokenizer with the bracket and mode stack (LogQL, TraceQL); runs on the main thread (≤ 2 ms per keystroke, PRF-005). LogQL v1 (#66): `lang/logql/context.ts` with the contexts `labelName`, `labelValue`, `grouping`, `stage`, `function` and `duration`, the M-UI1 subset of §4.4's `CaretContext` (`LogField` waits for detected fields, M-UI2) |
| Validation in the `editor` worker | v1: on run (and on Explore's auto-run), the BFF forwards the query to PulsusDB and maps its error and position, if any, to a diagnostic. Later: `dash-editor.wasm` (PulsusDB crates) in an editor worker on every edit (§4.2 diagram), with no change to the editor |
| `promql-parser` `prettify()` for formatting | **Not in M-UI1.** Formatting ships with the WASM crates (M-UI2, §11). A PulsusDB format route through the BFF (Q5) MAY bring it earlier, only once PulsusDB confirms the route. T09-011 stands |
| `nucleo-matcher` fuzzy ranking | CodeMirror autocompletion's matcher plus the ranking boosts of §4.4 |
| `pulsus-re2` regex screen (T09-016) | T09-016 revised |
| Visual builder over the PulsusDB AST (§4.9) | No builder: controls that are read from the text by the Lezer PromQL tree and edit it (§4.9, T09-020); no PulsusDB AST or printer is needed |
| Leptos `QueryEditor`, `QueryBuilder` | React components (§5.1) |
| Editor-worker suggest cache | Module-level LRU in the editor chunk, same keys and TTL (T09-007, T09-014). v1: `editor/suggestCache.ts`; key `(tenant, lang, kind, label, selector, bucket)` without `scope_fp` while data scopes are deferred (D12); TTL from settle; LRU by last get; eviction never aborts; an in-flight entry is tracked by key apart from the LRU, so an evicted one is re-joined by its key; a tenant switch or clear ends a generation, aborting every tracked call (metadata included) and rejecting its callers at once; a source with an ended token sends nothing; metadata is one TanStack query per tenant. #66: `lang` is `promql` or `logql`. #107: no entry is superseded by another key in any language: an in-flight entry aborts when its last signalled caller releases it and no unsignalled caller holds it, or when its generation ends |

## 1. Context & problem

Most users never type a query ([13](../product/13-core-flow-storyboard.md): "zero queries typed").
The ones who do are experts, and they compare us with the query explorers of incumbent tools, which run full JS code
editors with language servers. Since [ADR-0014](../adr/0014-typescript-react-web-client.md) we build
on CodeMirror 6, and the editor must be as good for queries of a few hundred bytes up to 128 KB.

That means:
- highlighting;
- error positions: PulsusDB's on run (SRF-027), exact before run from the browser parser (SRF-078);
- autocomplete for metric, label, attribute and value names, which must be scoped by RBAC;
- hover docs;
- formatting;
- explain (SRF-028);
- a visual builder that round-trips with the text (SRF-029);
- an auto-vis hint (SRF-030, VIZ-065);
- an AI hook.

[T01](T01-frontend-architecture.md) proposed reusing PulsusDB's own parser crates, so that client and
server agree byte-for-byte on what is valid. §4.1 records what those crates are today, measured
rather than assumed. Decision D3 settles their licensing: the Dash repository is **AGPL-3.0**, the
same as PulsusDB, so linking PulsusDB's AGPL parser crates into the Dash wasm and the BFF is
licence-compatible, and R17 (permissive syntax crates) drops to *nice-to-have*.

## 2. Goals / non-goals

**Goals**
- Parser parity with PulsusDB: a query the editor accepts is a query PulsusDB accepts, with the same
  error text.
- Keystroke → highlighted repaint within one frame. Diagnostics ≤ 50 ms after typing pauses.
- Context-aware completion on incomplete input, from static grammar knowledge, the entity catalogue
  ([T12](T12-entity-catalogue.md)) and live label and attribute values via the BFF.
- Native-quality IME, selection, screen-reader and mobile-keyboard behaviour.
- One editor core for the workbenches, alert rules, Board viewport editing, ⌘K and read-only
  snippets.
- Every PromQL task by controls beside the text at M-UI1, read from the text by the Lezer PromQL tree (§4.9).

**Non-goals**
- A general code editor (multi-cursor, minimap, folding, Vim mode). Vim mode is a candidate later.
- SQL or other datasources (PRN-012: PulsusDB, plus Prometheus-API read-only sources later).
- Evaluating queries in the browser. That is T13 (draft) for local data, the BFF for virtual sources
  ([T07](T07-scene-query-planner.md) §4.11), and PulsusDB otherwise.

## 3. Satisfies

| Requirement | Satisfied by (§) | Verification (T05 gate) |
|---|---|---|
| [SRF-027](../product/04-surfaces.md#srf-027--promql-editor) | §4.2, §4.3, §4.4, §4.5, T09-002, T09-009 | `e2e:editor-error-on-run`: running `rate(http_server_duration_bucket{service="checkout"[5m])` against `pulsus-fake` shows PulsusDB's parse error inline, underlined at the returned position or across the whole query when none is returned, and keeps the previous result; `itest:editor-completion-metadata` (metric, label and value completion from seeded PulsusDB metadata); `unit:hover-docs-functions` |
| [SRF-078](../product/04-surfaces.md#srf-078--positioned-query-diagnostics-before-run) | §4.2 (WASM validator), §4.5, T09-009 | `e2e:editor-missing-brace`: typing `rate(http_server_duration_bucket{service="checkout"[5m])` underlines the missing `}` at its byte offset before run, with no request sent |
| [SRF-028](../product/04-surfaces.md#srf-028--query-explain) | §4.5 (explain: structure + `X-Pulsus-Explain`) | `itest:explain-matches-headers` (T07 co-owns): rollup, rows read and server time match the PulsusDB response for a seeded 7-day query |
| [SRF-029](../product/04-surfaces.md#srf-029--building-a-query-without-its-language) | §4.9, T09-020, T09-021 | `unit:prom-read`, `prop:prom-read`: any text is read whole, and 60 query shapes of real boards without an error; `unit:prom-edit`, `prop:prom-edit`: what each press writes, and that nothing outside its stretch changes; `unit:prom-tasks`: each task by presses alone |
| [SRF-082](../product/04-surfaces.md#srf-082--metrics-labels-values-and-functions-beside-each-other) | §4.9 | `unit:prom-lists`: the order of each list and what stands in it; `unit:prom-page-sync`, `e2e:prom-page`: any order gives one query, over two sources without a label in common; `e2e:prom-page-keyboard`, `e2e:prom-page-phone`; `unit:add-to-board`, `e2e:prom-page-add`: a panel of a board draws what the page did |
| [SRF-091](../product/04-surfaces.md#srf-091--lists-of-any-size) | §4.9 (the metrics page) | `unit:use-list`, `unit:metric-book`, `unit:prom-lists-honest`; `e2e:prom-page-reads`: of 2,000 metrics the first hundred is read, and each further page once |
| [SRF-083](../product/04-surfaces.md#srf-083--saved-queries) | T09-022 | `prop:saved-address`: opening one shows what was saved, and the time range stays the page's; `unit:saved-is-as-saved`, `unit:saved-param`, `unit:saved-name`; `unit:query-steps`, `unit:saved-line`, `unit:saved-late`: no query is written over another, or over a newer state; `unit:saved-once`, `unit:saved-dialogs`, `e2e:saved-queries` |
| [SRF-084](../product/04-surfaces.md#srf-084--traces-without-their-language) | §4.11, T09-023, T09-024, T09-025 | `unit:traceql-chips`, `prop:traceql-roundtrip`, `unit:traceql-meaning`, `unit:traces-find`, `unit:traces-find-page`, `e2e:traces-find`: every task without typing a character of the language |
| [SRF-093](../product/04-surfaces.md#srf-093--the-query-pages-work-alike) | §4.12 | `unit:query-frame`, `e2e:query-frame`: folding, keys, the sheet of a narrow window, a board's filters; `unit:lists-width`: the width of the lists; `unit:query-switch`, `e2e:query-switch`: the switch and the order of the actions on each page, at every width; the tasks on logs and traces are owed |
| [VL-030](../product/08-visual-language.md#vl-030--a-colour-for-each-kind-of-thing-in-a-query) | §4.8, §4.9 | `unit:query-token-contrast`: text and icons in both themes; `golden:prom-page` |
| [SRF-081](../product/04-surfaces.md#srf-081--one-box-for-words-fields-and-queries) | §4.10, T09-018, T09-019, T09-027, T09-029, T09-030 | `unit:logs-open`, `unit:logql-everything`, `e2e:logs-open`: nothing has to be chosen first; `unit:line-texts`, `prop:line-texts`, `unit:line-faults`, `unit:log-line-texts`, `e2e:log-line-texts`: text in the lines; `unit:log-page` and `e2e:log-page` (the page); `unit:logql-reader` and `prop:logql-reader`: words, fields, addresses, times and names that are no field are taken as §4.10 says; any text is read whole; an edit changes nothing outside its stretches; `unit:logql-count`, `prop:logql-count`: counts are read and changed by the same presses |
| [SRF-030](../product/04-surfaces.md#srf-030--metrics-auto-vis-and-multiple-queries) | §4.6 (`VisHint`), §5.1 (multiple editors, A/B refs) | `e2e:metrics-autovis`: a histogram metric shows a heatmap; queries A, B and `A / B` show overlaid or as small multiples (T07 co-owns expression evaluation); §4.9 for the PromQL page: `unit:prom-several`, `unit:compare-run`, `e2e:prom-page-several` |
| [SRF-031](../product/04-surfaces.md#srf-031--metric-browser-and-series-table) | §4.4 (metric browser source: names, type, cardinality, label value counts) | `itest:suggest-metric-browser`: `http_` lists matching metrics with type and series count; labels for the selection list value counts |
| [SRF-032](../product/04-surfaces.md#srf-032--cardinality-explorer) | §4.4 (`kind: cardinality`) | `itest:suggest-cardinality`: a seeded metric with 3.2k series, 2.9k from `pod`, returns `pod` as the largest entry with its count |
| [INT-038](../product/03-interaction-model.md#int-038--query-detection) | §5.1 (`QueryLanguage::detect`) | `unit:lang-detect`: `rate(`, `{app=`, `{ span.`, `process_cpu:` each score highest for PromQL, LogQL, TraceQL, profile selector; `e2e:palette-query-detect` (T08 co-owns) |
| [VIZ-065](../product/05-visualisation-catalogue.md#viz-065--auto-vis-rules) | §4.6 (hint follows Table 5-13 order) | `unit:plan-parity` (the rewrite and hint rows decidable from the query and metric types; #112) and `unit:autovis-table` (the rows confirmed on result shape); T07/T02 confirm the remaining rows |
| [PRF-005](../product/09-performance-contract.md#prf-005--no-main-thread-long-tasks-during-interaction) | §4.2 (main-thread work bounded), §7 | `bench:editor-keystroke`: ≤ 2 ms main-thread work per keystroke on a 1 KB query; 0 long tasks during typing scripts |
| [PRF-009](../product/09-performance-contract.md#prf-009--core-bundle-size-and-lazy-loading) | §4.3 (lazy editor chunk), §0 | `ci:bundle-size`: editor chunk ≤ 175 KB and absent from initial JS; `e2e:lazy-load`: a cold load that opens no editor fetches no editor chunk |
| [VL-010](../product/08-visual-language.md#vl-010--fonts) | §4.8 (JetBrains Mono for queries) | `golden:editor-fonts` |
| [AI-031](../product/06-ai-copilot.md#ai-031--query-assist-shows-the-query) | §4.7, T09-012 | `e2e:query-assist-shows-query`: "p99 latency of POST /pay by pod" puts a query in the editor, runs it only after confirmation in workbenches, and editing re-runs it |
| [ENT-006](../product/11-enterprise.md#ent-006--scoped-users-see-no-out-of-scope-data) | §4.4, §8, T09-014 | `itest:suggest-scoped`: a principal scoped to `env=staging` gets no prod label value, entity name or count from any `/suggest` kind |
| [ALR-085](../product/07-alerting.md#alr-085--history-queryable-as-telemetry) | §4.5 (virtual-source diagnostics, completion of reserved selectors) | `unit:virtual-diagnostics`: `rate(ALERTS[5m])` validates; a subquery over `ALERTS` shows the `virtual_unsupported` warning before run |

## 4. Design

### 4.1 The PulsusDB parser crates: what we measured

Inspected at upstream `digitalis-io/pulsusdb` `origin/main` `9aaa49d3` (2026-11-17). Built with rustc
1.93.0 (PulsusDB's pinned toolchain), `--target wasm32-unknown-unknown`, in a scratch copy.

| Crate | What it is | Runtime deps | wasm32 build | Size (cdylib exporting `parse` only; `opt-level=z`, LTO, gzip −9) | Native parse time (typical query) | Errors |
|---|---|---|---|---|---|---|
| `pulsus-logql` | Hand-written lexer + recursive-descent parser → `Expr` AST, with `Display` printer | `thiserror` only | **compiles** | 118 KB raw / **44 KB gz** | 2.6 µs | `LogQlError` with a structured byte `Span` on every variant |
| `pulsus-traceql` | Hand-written lexer + recursive descent → `Query`, with `Display`. `validate()` semantic pass | `pulsus-re2` → `regex`, `regex-syntax`; `thiserror` | **compiles** | parse only: 90 KB / **34 KB gz**. With `validate`: 972 KB / 332 KB gz (the `regex` Unicode tables) | 2.2 µs (first call 32 µs) | `TraceQlError::span()` on every variant |
| `pulsus-promql` | Thin wrapper over a **vendored, patched `promql-parser` 0.10.0** (GreptimeTeam, grmtools LR parser), *plus the whole evaluator and planner* | `promql-parser` (`lrpar`, `lrlex`, `cfgrammar`, `regex`, `chrono`, `lazy_static`), `pulsus-model` (`serde_json`, `http`, `xxhash`, `ch_cityhash102`), `pulsus-re2`, `regex` | **compiles** (dead-code elimination drops the evaluator) | 1.69 MB / **481 KB gz**. The bare vendored `promql-parser` is the same size: the LR tables + `regex` dominate | **115 µs** (first call 770 µs while LR tables initialise) | `PromqlError::Parse(String)`: the position is *in the message text* when the parser gives one, and sometimes absent (e.g. `"unclosed left parenthesis"`) |
| All three in one module | — | — | compiles | 1.86 MB / **541 KB gz** (brotli not measured; expect roughly 15–20 % smaller) | — | — |

Other findings that shape the design:
- **No error recovery in any of the three.** `promql-parser` is built with `RecoveryKind::None`. The
  LogQL and TraceQL parsers stop at the first error. They cannot tell us "where in the grammar the
  caret is" in an incomplete query, which is what completion needs.
- **Lexers are mostly private.** LogQL's `lexer` module is private. TraceQL exposes
  `Token`/`TokenKind` but its tokeniser is `#[doc(hidden)]` ("not a supported API surface").
  `promql-parser::parser::lex` is public. None of them is resumable mid-document.
- **AST spans.** The vendored PromQL AST carries the node *start* offset (a PulsusDB patch). The LogQL
  and TraceQL ASTs carry no spans; only tokens and errors do.
- **Coverage is close to full, despite stale doc comments.** `pulsus-logql`'s crate doc still says
  "M1 proof subset", but the code supports everything except the `ip` stage
  (`REMAINING_UNSUPPORTED_STAGES = ["ip"]`). Unsupported constructs come back as `NotYetSupported`,
  which the editor shows as "not yet supported by PulsusDB", not as a syntax error.
- **Corpora we can reuse for parity tests:** Prometheus v3.13 parse cases; the LogQL v3.7.4
  conformance registry; the TraceQL v3.0.2 registry and accept/reject corpus.
- **Formatting is available.** `promql-parser` has `Expr::prettify()`, and LogQL and TraceQL have
  canonical `Display` printers. None of them preserves PromQL `#` comments, which the lexer discards.
- **Query cap:** LogQL `MAX_QUERY_BYTES = 131 072`. We apply the same cap in the editor for all three.

**Licence (decision D3).** The three crates, `pulsus-re2` and `pulsus-model` are `AGPL-3.0-only`
(the PulsusDB workspace licence); the vendored `promql-parser` keeps its Apache-2.0 headers. Dash is
AGPL-3.0, so linking them into the Dash wasm (shipped to every browser) and into the BFF forms a
combined AGPL work, which is compatible: Dash publishes its source. The crates are linked **by
default**. [R17](pulsusdb-requirements.md) (permissively licensed syntax-only crates, and confirmation
of the licence of PulsusDB's patches to the vendored `promql-parser`) stays open as a P3
nice-to-have, relevant only if a non-AGPL Dash edition is ever planned.

#### T09-001 — PulsusDB parsers sit behind one interface
**MUST** — PulsusDB's parser, whether reached through the BFF or compiled to WASM, MUST be used only
through the `QueryLanguage` interface in `client/src/editor/lang/` (§5.1). Every other module
(editor, builder, ⌘K detection) MUST use the interface, so moving from the BFF to the WASM crates is a
module swap, not a redesign. Each language implements `QueryLanguage` in `lang/<lang>/`. No language
directory imports another (ESLint `no-restricted-imports`). Explore, the panel editor and board panels
MUST reach a language only through `LANGUAGES` and the interface.

### 4.2 Architecture: three layers, two threads

> **Note:** the diagram shows the WASM phase as designed in 1.0-rc. In v1 (§0) everything left of the
> worker is CodeMirror in the main thread (the textarea, `EditBuffer` and underlay are CodeMirror's
> `EditorState` and decorations), the context parser and completion run in the main thread, and
> validation is a BFF call on run instead of the worker.

```
 main thread (TS application)                                EDITOR worker: dash-editor.wasm (lazy)
 ┌──────────────────────────────────────────────┐            ┌─────────────────────────────────────────┐
 │ <textarea> bridge  ──input──► EditBuffer      │  EditMsg   │ pulsus-promql/logql/traceql  (validate) │
 │ (native IME, caret,          │ (String +      ├───────────►│ dash-qctx tolerant context parser       │
 │  selection, a11y)            │  LineIndex)    │            │ formatter (prettify / Display + comments)│
 │                              ▼                │            │ completion engine + suggest cache        │
 │ dash-qlex highlight lexer (sync, resumable)   │◄───────────┤ hover/explain resolver · VisHint · builder│
 │ underlay <pre> spans ◄─ HighlightRuns         │ LangReply  └───────────────┬─────────────────────────┘
 │ completion popup / hover card / squiggles     │                            │ debounced fetch
 └──────────────────────────────────────────────┘                            ▼
                                                                 BFF /api/dash/v1/suggest (scope-rewritten)
```

- **Layer 1: `dash-qlex`.** Our own highlighting lexers, one per language and about 1–2k lines in
  total. They are error-tolerant (they never fail; unknown bytes become `TokenClass::Error`) and
  **resumable**: line-start state is stored per line, so after an edit we re-lex from the edited line
  until the state converges with the old one. That is O(edited lines) in practice. They run
  synchronously on the main thread for zero-latency colour, and are ≤ 60 KB brotli for all three.
  On every corpus in §4.1, `dash-qlex` token boundaries must match PulsusDB's tokens (PromQL via the
  public `lex`; LogQL and TraceQL via a test-only harness).
- **Layer 2: `dash-qctx`.** A tolerant, error-recovering context parser. It walks `dash-qlex` tokens
  with a bracket and mode stack and produces a `CaretContext` (§4.4) plus a coarse node tree with
  spans. That tree gives LogQL and TraceQL the spans their ASTs lack, which hover, explain and
  matching-bracket need. It uses panic-mode recovery at synchronising tokens: `}` `)` `]` `|` `,`
  `by` `without` `&&` `||` and newline.
- **Layer 3: the PulsusDB parsers (authority).** They run in the editor worker after every edit
  (≤ 0.4 ms even for PromQL in wasm, estimated at 2–3× native).

**Why a worker?** The parsers are about 0.5 MB gz, and that must not sit in the 3 MB core module
(PRF-009). The first PromQL parse takes 0.8 ms or more while the LR tables initialise. The worker
loads on the first editor focus (or ⌘K query detection) and is warm before the user finishes typing
the first token. Highlighting never waits for it.

#### T09-002 — The PulsusDB parser is the only authority on validity
**MUST** — Whether a query is valid MUST be decided only by the PulsusDB parser for its language.
`dash-qlex` and `dash-qctx` MAY drive colour, completion and spans, but MUST NOT place errors or mark
a query valid or invalid.

*Exception (#121):* before dispatch, the server MAY refuse a text it cannot classify safely. This
is a fail-closed security guard (T07-020, T06-029), not a validity decision. Today the only case is
a top-level `#` in LogQL, which PulsusDB also refuses: 400 `query.invalid` positioned at the `#`,
with the message `unexpected '#' at byte N: LogQL has no comments`. The editor shows it as it shows
any server error with a position (T09-009).

#### T09-003 — Highlighting never waits
**MUST** — Highlighting MUST run synchronously on the main thread from the CodeMirror language of
§0 (incremental Lezer parse for PromQL, resumable stream tokenizers for LogQL and TraceQL), within
≤ 2 ms per keystroke for a 1 KB query. It MUST NOT wait for the network or a worker.

### 4.3 Editor surface: CodeMirror 6 (decision, ADR-0014)

| Option | IME | Screen reader | Mobile keyboards | Decorations | Effort |
|---|---|---|---|---|---|
| A. Transparent `<textarea>` over a highlighted `<pre>` underlay (1.0-rc decision) | native | native | native | spans, squiggles; no inline widgets | low, but every editor feature is ours |
| **B. CodeMirror 6** (a mature `contenteditable` editor that reconciles composition per browser) | handled by the library, tested per browser | ARIA textbox, tested | supported | anything (widgets, gutters, tooltips) | low: completion, history, bracket matching, search and keymaps are provided |
| C. Canvas-text editor (GPU text) | must re-implement through a hidden input | must be re-implemented | poor | anything | very high |

**Decision: B**, as [ADR-0014](../adr/0014-typescript-react-web-client.md) §1 decides. With a JS
framework allowed, the reasons for A (no JS editor available, ADR-0002) are gone, and CodeMirror
supplies composition handling, accessibility, completion UI, history and bracket matching.

#### T09-004 — CodeMirror 6 surface
**MUST** — Query editing MUST use CodeMirror 6, loaded as part of the lazily loaded editor chunk with
the Explore and panel-editor routes (≤ 175 KB brotli, ADR-0014 §8). Editors MUST NOT use another
editor surface, a hand-built `contenteditable` or canvas text input.

Mechanics:
- **Document.** CodeMirror's `EditorState` is the buffer; edits arrive as transactions, so no diffing
  of the whole value is needed. Programmatic edits (completion accept, format, AI insert, builder sync)
  are dispatched as transactions with a `userEvent` annotation.
- **Size.** The editor auto-grows up to 12 lines, then scrolls. Font, size and line height come from
  the tokens (JetBrains Mono, VL-010). In the board panel editor (owner decision 2026-12-01) each
  query editor is at least 3 lines tall, grows up to 40 % of its column, then scrolls; it soft-wraps
  long lines, so it never scrolls sideways, and it is resizable vertically (T08 §4.4).
- **Keys.** The editor is the 03 **Text input** context ([T08](T08-dom-component-kit.md) §4.8):
  `⌘⏎` runs, `⌘⇧F` formats, `Esc` leaves the field (closing an open completion popup first), `⌘Z`
  and `⌘⇧Z` undo and redo, and `⌘K` opens the palette. `Tab`/`Enter` accept a completion only while
  the popup is open; otherwise `Tab` moves focus (CodeMirror's tab-focus mode), so the editor is never
  a keyboard trap.
- **Highlighting** is a CodeMirror language per query language (§0): the Lezer PromQL grammar, and
  in-house stream tokenizers for LogQL and TraceQL. Ghost-text completion is not used.
- **Host (v1, #63).** The view mounts in an open shadow root, so CodeMirror's style modules are
  adopted stylesheets, which `style-src 'self'` allows (ADR-0014 §9). Window-key exclusions read the
  whole `composedPath()`, so keys typed in the editor do not step the window (INT-032).
- **v1 Explore keys (#63 Part C).** `Esc` with no popup open moves the focus to the page's **Run**
  button, so the editor never traps focus; Enter and Mod+Enter run from the editor, and
  Shift+Enter breaks the line. In a panel's fields Shift+Enter runs and Enter breaks the line.
- **v1 board panel editor (#64 Part A).** The panel editor's PromQL Query field is the same editor,
  with the metric picker and a **Run query** button: Shift+Enter, Mod+Enter and Run query run the
  text for the preview and the panel behind, and so does focus leaving the field with a text that
  has not run; typing changes only the board draft. `Esc` closes an open popup, else moves the
  focus to Run query, and does not reach the dialog: a second `Esc` closes the dialog.
- **Fallback when the editor chunk fails (#147).** If the editor chunk fails to load, every query
  field (Explore and the panel editor) shows a native `<textarea>` ([T08](T08-dom-component-kit.md)
  §4.8) with the load-failed alert. It runs on Run and on Shift/Mod+Enter, unchanged text included;
  it is a degraded fallback, not an editor surface. A language-only failure shows the alert, never
  the text area, so a later editor never replaces typed text. While a field's imports have failed
  its runs are degraded: without a loaded language a PromQL query goes to the range route
  ([ADR-0021](../adr/0021-query-planning-is-server-side.md): the server plans the text) and errors
  carry no editor diagnostics. The 128 KB limit (T09-015) still applies.
- **v1 composition guard (T09-005, #63).** An open or pending completion popup closes at
  `compositionstart`; while composing nothing opens, is looked up or is accepted, and results that
  arrive are held and dropped; completion re-evaluates once, 20 ms after the last `compositionend`.

#### T09-005 — Composition is respected
**MUST** — During composition (`compositionstart` → `compositionend`) the editor MUST keep
re-highlighting but MUST NOT open, accept or reorder completions and MUST NOT reformat. Completion
re-evaluates on `compositionend`.

#### T09-006 — One undo history
**MUST** — Typed and programmatic edits MUST share one undo history: both are CodeMirror
transactions recorded by its `history` extension, and `⌘Z`/`⌘⇧Z` undo and redo them in order.

### 4.4 Completion

`dash-qctx` classifies the caret into one of these contexts:

```rust
pub enum CaretContext {
    MetricName { prefix: String },                                   // PromQL bare identifier (incl. reserved virtual names)
    FunctionOrKeyword { prefix: String, expects: ValueTypeSet },     // rate(, sum by, offset, @
    LabelName { selector: SelectorSketch, prefix: String },          // after `{` or `,`
    LabelValue { selector: SelectorSketch, label: String, op: MatchOp, prefix: String }, // after `="`
    GroupingLabel { inner: Option<SelectorSketch>, prefix: String }, // `by (`
    Duration { prefix: String },                                     // inside `[` / after offset
    LogPipelineStage { prefix: String },                             // after `|` in LogQL
    LogField { stream: SelectorSketch, prefix: String },             // label filter after a parser stage
    TraceAttribute { scope: Option<AttrScope>, prefix: String },     // after `.`, `span.`, `resource.`
    TraceAttrValue { scope: Option<AttrScope>, attr: String, prefix: String },
    TraceIntrinsic { prefix: String },                               // name, duration, status, kind
    BoardVariable { prefix: String },                                // `$`, `${`
    None,
}
```

`SelectorSketch` is the best-effort set of complete matchers in the enclosing selector. It scopes
value lookups, so `{service="checkout", pod=~"|` only suggests checkout's pods.

| Source | Contexts | Latency path |
|---|---|---|
| Static grammar tables (functions with signatures, aggregations, LogQL stages and parsers, TraceQL intrinsics and enum values, duration units, reserved virtual selectors `ALERTS`, `ALERTS_FOR_STATE`, `pulsus_anomaly_score`, `{source="pulsus-dash"}` with their labels) | all of the above | local, same frame |
| Entity catalogue ([T12](T12-entity-catalogue.md) local index) | label values for entity-identity labels (`service`, `namespace`, `k8s.*`), mapped through the label ⇄ attribute table ([02 §5](../product/02-information-architecture.md), IA-027) | local |
| Metric names + metadata (type, help, unit) + series count | `MetricName`, hover, metric browser (SRF-031) | BFF `/suggest` `metric_names` → PulsusDB `/api/v1/label/__name__/values`, `/api/v1/metadata`, `/api/v1/status/tsdb` |
| Metric label names/values (with value counts) | `LabelName`, `LabelValue`, `GroupingLabel`, metric browser | `/api/v1/labels?match[]=`, `/api/v1/label/{name}/values?match[]=` |
| Cardinality by label (SRF-032) | cardinality explorer | `/suggest` `cardinality` → `/api/v1/status/tsdb` and per-label `count by` over `/api/v1/series` (capped) |
| Log labels/values | LogQL `LabelName`/`LabelValue` | `/api/logs/v1/labels`, `/api/logs/v1/label/{name}/values?query=` |
| Log detected fields | `LogField` | `/api/logs/v1/detected_fields?query=` (and `/detected_field/{name}/values`) |
| Trace tags/values | `TraceAttribute`, `TraceAttrValue` | `/api/traces/v1/tags?scope=`, `/api/traces/v1/tag/{tag}/values?q=` |
| Profile types/labels | profile selectors | `/api/profiles/v1/types`, `/labels`, `/label/{name}/values` |
| Virtual-source labels/values (`alertname`, `severity`, `team`…) | `LabelName`/`LabelValue` inside a reserved selector | `/suggest` → Postgres via `dash-vsrc` (T07 §4.11), never PulsusDB |
| User history | everything | local (last 500 queries per language, IndexedDB) |

- **Ranking:** (1) exact prefix; (2) word-boundary prefix; (3) fuzzy (`nucleo-matcher`). Each tier is
  boosted by user history recency, the current Context's entities (a value matching a Context entity
  goes first), and the catalogue care score for entity labels. Cardinality appears as detail ("3.2k
  series"), as in the [04 §4.4](../product/04-surfaces.md) metric browser.
- **Limits.** At most 200 items per remote response, with `complete: false` shown as "type to narrow".
  v1 over `/prom/*` (#63): names up to 10 000 (filtered locally), the rest up to 1 000; lookups ask
  for the window snapped to whole minutes (series: whole seconds). The 200-item limit and "type to
  narrow" come with `/suggest`.
- **Scope.** Families withheld by the principal's metrics scope (T07-015) are listed with "withheld
  by scope" and no series count.
- **LogQL v1 (#66).** Label names and values come from the BFF's `/logs/labels` and
  `/logs/label/{name}/values` with `query` = the other complete matchers of the caret's selector as
  written (never `{}`; a matcher whose value holds a variable reference is left out, T09-010; a
  grouping lookup uses the first selector), the window snapped to whole minutes, and limit 1 000.
  Accepting an option replaces the whole token or value under the caret, re-measured at accept
  time, and never a delimiter: a quoted value that is not well closed ends at the first quote, `}`,
  `,` or whitespace after the caret and gains its closing quote.
- **PromQL v1 (#107).** The list filters by the text before the caret. Accepting replaces the whole
  token or value under the caret, re-measured at accept time: the package's own end rule, and a
  label value that is not well closed ends at the first unescaped quote, `}`, `,` or whitespace
  after the caret and gains its closing quote. Static items are listed above lookup results in one
  list, and the local slot holds a result whenever the remote one can, so a late result never moves
  the highlighted item (T09-008).

#### T09-007 — Completion fetches by context key, debounced and cancellable
**MUST** — Local sources MUST answer in the same frame. Remote lookups MUST be debounced 120 ms after
the last keystroke, MUST be fetched for the *context key* (e.g. "values of `pod` under
`{service="checkout"}` in this window bucket") rather than the prefix and then filtered locally, and
a superseded lookup MUST be cancelled (the BFF propagates cancellation, [T06](T06-bff-architecture.md)
§4.3).

**Cache.** An LRU of 2 000 context keys in the editor worker, with a 60 s TTL. Each key is
`(tenant, scope_fp, lang, kind, label, selector_hash, window_bucket)`; the window is bucketed to
15 min so nearby windows share entries. The BFF has its own L1 metadata cache with a 30–60 s TTL
([T06](T06-bff-architecture.md) §4.4).

v1 (#66, LogQL; #107, PromQL): static completions answer from a local source with no typing delay
(≤ 16 ms, §7): LogQL's stages, functions and durations; PromQL's functions, aggregations, keywords,
operators, durations and numbers. Remote lookups wait 120 ms inside their own source and restart on
every document change, so a lookup starts 120 ms after the last keystroke; PromQL's remote source
answers metric names, label names and label values. In LogQL, a view's interest in an in-flight
lookup is released when its caret context leaves the lookup's key (another key, a non-remote
context, or the view's end); in PromQL, every document or selection change releases it (the next
lookup starts 120 ms after the last key). Another view's interest keeps a shared request: the
shared fetch aborts when its last signalled caller releases it.

#### T09-008 — Late completions do not move the selection
**MUST** — Remote completion results arriving after the popup opened MUST NOT reorder items at or
above the highlighted item (the same rule as T08-014).

### 4.5 Diagnostics, hover docs, formatting, explain

- **Diagnostics come in four severities:**
  - *error*: from the PulsusDB parser;
  - *not supported*: `NotYetSupported`, naming the construct;
  - *virtual unsupported*: a construct outside the BFF's virtual-source subset or join limits
    (T07 §4.11), e.g. a subquery over `ALERTS` or a range function over a mixed expression, shown as a
    warning before run;
  - *warning*: semantic checks from metadata. Examples: `rate()` over a gauge; a counter used without
    `rate`; `histogram_quantile` without `le` in `by`; an unknown metric or label in the window; a
    regex RE2 would reject (the same `pulsus-re2` screen PulsusDB uses); a step finer than the
    `rollupLevels` exposed by `/api/v1/status/runtimeinfo`.

  Each diagnostic carries a span, a message key and optional quick-fixes (`TextEdit`s), such as
  "wrap in `rate(…[$__rate_interval])`". Squiggles use the wavy `text-decoration` in the underlay. A
  gutter glyph and an `aria-describedby` list give the non-visual channel.

#### T09-009 — Error positions are byte offsets, or the whole query
**MUST** — *(Revised 1.3-rc.)* Each PulsusDB parser error MUST be underlined at the byte offset the
parser gives: the structured span for LogQL and TraceQL; for PromQL, the position in the message. An
error that comes with no position MUST be underlined across the whole query and labelled "position
unknown"; no other placement (such as a guessed recovery point) is allowed. The same rule applies to
errors from PulsusDB through the BFF on run (SRF-027) and to the WASM validator before run (SRF-078).
*(2026-11-21, #65.)* LogQL positions: PulsusDB's LogQL errors are text that reads `at byte N`, with
`N` a 0-based byte offset; the BFF reads `N` as the offset, kept only within the text.

*Note (ADR-0021, 2026-11-21):* on run, the position arrives already mapped to the raw text; the
client uses `toSource = identity`.

**Board variables and macros** (`$var`, `${var}`, `$__rate_interval`, `$__interval`) are not PulsusDB
syntax.

#### T09-010 — Variables are substituted with an offset map
**MUST** — *(Revised 1.7-rc, ADR-0021.)* Before execution, the language module's `Plan` (server)
substitutes each variable and macro and maps PulsusDB's error position back into the raw text:
inside an inserted value, to the reference's start; inside a rewrite prefix or suffix, to no
position. Before validation in the browser (the WASM phase), `lang/context.ts` substitutes
type-correct placeholders with its own offset map. The browser never substitutes the text it sends.

- **Hover docs.**
  - **Functions and keywords:** from `dash-qdocs`, written by us. Prometheus docs (Apache-2.0) are
    adapted with attribution. Third-party LogQL and TraceQL documentation is AGPL-licensed; under D3 it MAY be
    adapted with attribution and licence notice, but our own text is preferred so the three languages read
    consistently.
  - **Metrics:** type, unit, help and series count (from `/api/v1/metadata` and BFF cardinality).
  - **Label values:** series or stream count.
  - **Durations:** the resolved value and its relation to the current step ("5m = 20 × step").
  - **`$__rate_interval`:** its resolved value.
  - **Reserved virtual selectors:** "served by Dash from alert history (Postgres)", with the
    supported subset.
- **Format / prettify** (`⌘⇧F`, and on save in alert rules). *Ships with the WASM crates (M-UI2,
  §11), or earlier only through a PulsusDB format route once confirmed (Q5). Until then no format
  command is offered and `⌘⇧F` does nothing in the editor.*
  - **PromQL:** `promql-parser`'s `prettify()`. If the text contains `#` comments, formatting is
    refused with "format would drop comments" (§13 Q2).
  - **LogQL and TraceQL:** the crates' canonical `Display`, plus our line-breaking pass (pipeline
    stages on new lines past 80 columns).

#### T09-011 — Formatting preserves meaning
**MUST** — Formatting MUST satisfy `parse(format(q)) ≡ parse(q)` (AST-equal) and
`format(format(q)) == format(q)`, and MUST be refused when it would drop comments.

- **Explain** (SRF-028) has two parts:
  1. *Structure*: `dash-qctx` node spans, rendered as nested annotated boxes under the editor
     ("`rate(…[5m])`: per-second increase, counter").
  2. *Execution*: the BFF runs the query with `X-Pulsus-Explain: 1` and returns the rollup choice,
     stages, `exactness`, rows read and server time ([04 §4.4](../product/04-surfaces.md)), attached
     to the same node spans. The planner's plan view ([T07](T07-scene-query-planner.md) §4.10) is
     linked from it. For virtual sources the execution part shows the Postgres table and the BFF
     evaluation time instead.

### 4.6 Query → auto-vis hint

The editor worker derives a `VisHint` from the AST plus metadata *before* results arrive, so the
viewport can create the right vis spec immediately. It applies [05](../product/05-visualisation-catalogue.md)
Table 5-13 top to bottom, for the rows decidable from the query and metadata; rows that depend on the
result (lines > 10k, single value, geo fields, state-like values, series count > 50, many columns)
are confirmed or overridden by [T07](T07-scene-query-planner.md)/[T02](T02-vis-engine.md) on result
shape (VIZ-065). A user override persists with the viewport and suppresses the hint.

The **Rate applied** chip and auto-vis rules 5 and 6 read the server's `planned` facts
([ADR-0021](../adr/0021-query-planning-is-server-side.md)). The Lezer `shape` gives the pre-run hint
and the route choice.

```rust
pub struct VisHint { pub primary: VisKind, pub alternatives: SmallVec<[VisKind; 4]>, pub rule: u8 /* Table 5-13 row */, pub reason: MsgKey, pub confidence: f32 }
```

| Query shape | Table 5-13 row | Hint |
|---|---|---|
| Profile selector | 2 | flame graph |
| TraceQL search | 3 | span scatter + RED summary |
| LogQL log query | 4 (confirmed on line count) | volume + patterns (stream on demand) |
| PromQL selector on a `histogram`-typed or `_bucket` metric, no `histogram_quantile` | 5 | heatmap (+ quantile-lines option) |
| Counter-typed selector without `rate`/`increase` | 6 | rate line + quick-fix warning |
| Instant query, or top-level scalar / `count()` with no `by` | 7 (confirmed on result) | stat (bullet if a threshold exists) |
| `topk`/`bottomk`/`sort*` with an instant query | 11 | bar chart |
| TraceQL `compare()` | 11 | compare bars |
| LogQL metric query | 14 | bars over time when `count_over_time`, else line |
| TraceQL `histogram_over_time` / `quantile_over_time` / `rate` | 5 / 14 / 14 | heatmap / line / line |
| `histogram_quantile(...)`, gauge, other time series | 14 | line |

**v1 (#63, planned on the server by #112).** The server plans the query (ADR-0021): the Explore
metrics page sends the text as typed with the rate chip (`rate`) and, for an instant query, the
step; the BFF's `prom.Plan` sends a bare counter selector as `rate(<sel>[w])` and a bare histogram
bucket selector as `sum by (le) (rate(<sel>[w]))` behind the chip (rows 6 and 5), with the rate
window `w = max(step + S, 4 × S)` (#303; T07-003 v1): `S` is the scrape interval, 15 s by default
until a per-binding value exists, or the query's own data interval (#888), so a window is one scrape longer than the step and always holds
at least four scrapes. Whether a name is a
counter or a histogram comes from the server's per-binding metric types. With the chip off the
selector is sent as written and drawn as a line. The page reads every fact from the response's
`planned`: the chip shows when `rate_candidate`, rule 6 and the `/s` unit apply when `rate_applied`,
rule 5 may apply when `histogram`, and "Sent query" shows `planned.query`. A scalar- or
string-typed query (the Lezer shape on the main thread; there is no editor worker yet) is sent as
an instant query. The result confirms the hint: rows 5, 6, 7 and 14 apply in that order
(`client/src/vis/autovis.ts`), and row 7 applies only to a scalar or an instant result of one series
with one point. The server refuses a planned text over 64 KiB (413), and a position arrives mapped
to the editor text (T09-009).

**v1 (#66).** Query › LogQL sends the text as typed to the range and volume routes. Row 4 shows the
volume and the stream (patterns arrive with SRF-034, M-UI2). Row 14 for LogQL draws every metric
query as a line in M-UI1; bars for `count_over_time` follow.

**Boards (#67).** Auto: stream for a log query, line for a metric query; Bars: volume by level. The
answer's kind decides.

### 4.7 AI "explain / generate query" hook

- **Explain** (the ✦ button in the editor toolbar, or the ⌘K action "Explain query"; the 03 `.` key
  is a Space-context binding and types a period inside the editor): sends `{lang, text, ast_sketch,
  metadata snippets, Context}` to T15 (draft). The response is a list of `(span, explanation)`
  rendered with the structural explain UI. Only the query and metadata go to the model; no telemetry
  values do.
- **Generate** ("p99 latency of POST /pay by pod", from ⌘K or the editor): T15 returns query text.

#### T09-012 — AI-generated queries are shown, parsed and confirmed
**MUST** — A generated query MUST be parsed with the PulsusDB parser before it is shown (one repair
round trip to T15 on failure, then shown with diagnostics), MUST be shown in the editor as a diff or
insert preview marked ✦ AI-generated, and MUST NOT be auto-run in alert-rule or Board editors. In
workbenches it runs after the user confirms (`⌘⏎`) and re-runs on edit; results are never shown
without the query (AI-031).

- **Scope.** Data scope is enforced server-side on execution as always. The AI cannot widen it by
  writing a matcher-free query ([11 §3.2](../product/11-enterprise.md)).

### 4.8 Rendering highlights

- `HighlightRuns` = `(start, len, TokenClass)[]` per line, produced from the CodeMirror syntax tree
  and applied as CodeMirror decorations, so only changed lines re-render.
- `TokenClass` maps to syntax tokens in `dash-tokens` (`--syn-metric`, `--syn-label`, `--syn-string`,
  `--syn-number`, `--syn-duration`, `--syn-func`, `--syn-keyword`, `--syn-op`, `--syn-error`,
  `--syn-var`, `--syn-virtual`), designed for dark, light and high-contrast themes
  ([T08](T08-dom-component-kit.md) §4.7). Query text uses JetBrains Mono (VL-010).
- **v1 tokens (#63):** `syn-keyword`, `syn-func`, `syn-string`, `syn-number` (durations too),
  `syn-label`; metric names use `text`, operators and comments `text-muted`.
- **Bracket matching:** the bracket pair at the caret, plus mismatched-bracket marks. **Occurrence
  highlighting:** the same label name everywhere in the query.
- **Read-only snippets** (Inspector, ⌘K results, AI dock, Investigation evidence) use the same lexer
  in a read-only CodeMirror view or as styled spans.
- **Canvas labels** that show queries pass `HighlightRuns` to GPU text as per-glyph colour
  ([T02](T02-vis-engine.md)).

### 4.9 PromQL without its language: the text is the only query

The PromQL page has four lists for its text (SRF-029): metrics, labels and values at the left, and the functions behind a button over the page. There is no model behind
them and no toggle. **The lists are a reading of the text, and every press is an edit of it.** *(Rewritten 1.27-rc; it was a
builder with a printer, which would lose comments and what is written by hand.)*

**Reading.** `readProm(text)` walks the Lezer PromQL tree and gives every piece with its place: selectors with their filters,
window, shift and moment; functions; aggregations; signs with one or two sides, and how these are paired. What it has no name
for is one step "written by hand", and the selectors inside it are read all the same. Two things differ from the grammar:

- Time macros and variables, which it doesn't know, are read by a stand-in of equal length.
- It takes `a / b offset 1d` for `(a / b) offset 1d`; the database shifts only `b`, and so does the reader. The same holds for
  `@` and windows.

**Writing.** `editProm(text, edits, facts)` gives the new text with what it replaced, the steps that were set for the person,
and what is to be said; or it refuses with a reason. The page gives it the *facts*: types, labels, and how many series have a
value. A fact that isn't known is never guessed.

**The lists are parts** (SRF-091, T07-041). Each begins with its first hundred, gets more at its end, and is searched by the server; one that nobody looks at reads nothing. So the page never holds all metrics: it keeps those
that it has seen, and looks up by its name one in the text that no list has shown, before an edit goes by its type. An answer MUST only show for the question that it was asked for, and a list that isn't whole MUST say so. Before there is a metric the
values of a label that nobody pressed are examples without numbers.

| Press | Written |
|---|---|
| A counter | `rate(x[$__rate_interval])`, set for the person, and so is the percentile of a histogram. Many series are never put together by themselves: the highest 50 show (T07-043), or as many as are chosen in the chart's head (VIZ-153, `shown` in the address and in a saved query), and a button beside their number adds all of them up, or takes the average where a sum means nothing, as of the highest of some rates. These steps go when the metric goes, and are the person's once changed |
| A value | ticked, `x="a"`, then `x=~"a\|b"`; a pattern on the same label stays |
| Group by | into every aggregation on the way in; without one, an aggregation is put round the innermost piece. `topk`, percentiles and comparisons with a number stay round everything |
| A function | round the whole query as it stands: `max` of `time() - x` is `max(time() - x)`. Only `rate` and its kind go on the selectors. An aggregation that is there, under a top or a sign with a number, changes its word and keeps its labels |

**A bare counter** is drawn as its rate by the server, so a press that puts something round it writes the `rate` too. Not so for
functions about the samples or the series themselves (`absent`, `changes`, `timestamp`, `count`): there a rate that was set goes.

**Two sides** are compared by the values of a label, not by its name:

- *Group by* with `/`, `+`, `-` or a comparison adds up both sides first, if they share values of the label. With `*`, `%` and `^`
  the aggregation goes round the whole: the sum of products isn't the product of sums. Pairs made by `on (…)` have only those labels,
  so other ones are refused there.
- In a join (`group_left`) the aggregation goes round it, or into the many side if that is added up itself. What the other side lends, its
  `on (…)` and its aggregation stay as they are.
- A value goes to both sides if they are paired by the label, else to each side that has it, and it is said where it isn't. If nothing would be left on one of them,
  the press is refused, for *Not* too. A number made of series, `scalar(b)`, is a side like any other; a plain number is none.
- The filters of a side that isn't written count: if the value can't pass them, the press is refused.
- **What the sides differ in is a comparison.** Sides asked for different values of a label, shifted differently, over different windows, or of different parts of a
  histogram are never treated as one: such a press names a side, or is refused.

**Two metrics.** The second one is chosen by its name. Before anything is written, the page shows its filters (those of the first where it has the label, each may be left out), how many series have a partner and by which labels
(T07-037), and where several on both sides match offers to add up both. Only where there is nothing to say or to choose is it written at once. Afterwards the number stands in the row of the sign, and what was left out is said. No number is given where the lines aren't the first metric's series: with several metrics, or a label written by the query itself.

**A label of another metric** is written as `x * on (p) group_left (n) group by (p, n) (b)`. `group` is 1 whatever the metric is, so a press for a label never changes the values. In a text, `max by (…)` round a metric named `_info`, or that metric alone, is read as the same; with any other metric it multiplies, and shows so. It is offered only if it has one value for every pair, among the labels and by name. The one side of a join keeps one line for each pair: a press that would give it several is refused.

**The functions show over the page**, a chip each (*a row* here), in the order they work, each with its values as fields. What is one thing to a person is one row, though the text has several steps for it: the unit of a rate, a label that is lent, a share in %, the average of a histogram, the change since
a day ago. In the last two both sides are the same but for what is compared, so they show once and are changed together, also when an average is compared with before; what can't go from all of them is refused. A row can be moved where the order of work allows it; where not, it says why.

**The limit of a bucket** (`le`) is a label like any other where no percentile needs it. Under one it stays, unseen.

**Which lines a top keeps** (SRF-079) changes what is drawn, so the page has it, in one menu in the header of the chart and in plain words: *Top 5 by average*.

**The unit of a rate**, `* 60` or `* 3600`, belongs to the rate: it changes with it, and goes with it, which is said.

**What the lists say of themselves.** Each keeps its title. *Metrics* and *Labels* say how many they have, and of how many where the query narrows them and that is known; *Values* says what they are of: a label, a metric, so many metrics, any label. The values of one label are
open only if somebody pressed it or the query filters by it. With a metric chosen its list is that one, and a press or a search brings back all others, also those that the filters leave out. Two long names that differ MUST NOT read the same where they are cut: they give way in the middle, and the chosen one shows whole.

**What must hold after every press**, checked in one place on the text before and after: two sides that differed don't become the same, lines paired by a label
included; labels that pair two sides are still on both, and not asked for values that exclude each other; an aggregation still gets the labels it is by; what counts as one number stays one line. What was so before is the
person's own and stays allowed.

**The page.** A press edits the text as it stands, typed or run, and is a step for Undo and for the browser's Back. What the edit must know the lists have
usually read; else it is read then. Presses that wait are made in their order; only another metric takes the place of a metric that waits last. Of functions or values that replace each other the last one pressed counts. Each is about the thing that was pressed, found again in the text by then; if that is gone, the press is refused and it is said. They belong to the text and the scope they were
made on: whatever else changes the text (typing, Undo, *Clear*, *Run*, the browser's Back), the tenant, the range or the filters ends them, and takes away what was said. A query without a metric doesn't run by itself: the metrics that fit are
offered, and *Run* asks for it. A selector of everything is never sent. What is typed is never changed by the page.

**Its numbers** have the unit of the metric, by the source or else by the base unit at the end of the name (`_bytes`, `_seconds`, `_ratio`, also before `_total`), followed through the steps that keep it; after a
rate it is for each second. A moment (`_time_seconds`, `_timestamp_seconds`) has none, the time between two is in seconds. What isn't sure has none. The table beside the chart begins with the highest value now.

**Its reads** go through one gate, four at once: the query, facets and pairs, lists and values, label names, then the numbers of the rows in sight. A press reads at once; typing
reads 300 ms after the last key, and only if the filters or the words are new. The rows of labels and values stay until the next ones are there: one that went from under the pointer would take the press with it. An auto-refresh reads the query alone, a hidden tab nothing.

**Small charts** (T07-038) stand in the metric rows and on the tiles, in the colour of the type, under the filters of the text (of two metrics those of the first). The chosen metrics have none: they have the large chart. They are read last of all, for what is in sight once it has rested for 200 ms, one read
at a time; a read whose metrics have all gone out of sight ends. An answer is good for 5 minutes, a failure for one. What never changes is a line in the middle, nothing but zero one at the bottom. A line in sight stays until the next one comes, and its room is there before it is. Without a chart the room is empty and the hint says why.
Beside a line stands no number: the number of series and what is drawn are in the hint and the row's description. Tests: `unit:use-previews`, `unit:mini-line`, `unit:prom-page-previews`, `e2e:prom-page-reads`, `e2e:prom-page-charts`, `e2e:prom-page-start`,
`bench:prom-browse` (a key in the search over 10,000 metrics: 16 ms).

**Several queries** (SRF-030, up to six) are in one chart, each with a letter of its own, A to F, which stays when another one goes. Whatever is kept of a query (its last answer and earlier lines until the next come, the history of the field) is kept by its letter: nothing is ever shown or written under the letter of another. One of them is worked on: the lists, the functions and the field are about that one, whose letter is filled and stands beside its metric too. The others show as text; a press takes one in
hand, which is no step, and runs what was typed in the one before. What was typed is a step of its own before any press, on a query or on a list. *Add query* gives an empty one, which changes nothing on the chart until it has a text; a query can be made once more, hidden (it isn't read then, and the others keep their names and colours) and taken out. The keys Alt+Shift with ↑, ↓, N and D do so from anywhere on the page, once while held, and not in a text field where they write a sign. A tick beside a metric is the short way to another query: the one in hand with that metric in place of its own, so with the filters, groups and functions that it can have; where that can't be, the metric alone. Undo and Back go through all that the page asks for,
and take in hand the query that changed. Each query is a read of its own, with its own error; what fails goes from the chart and leaves the others. The keys of A's series stay, the others' are XORed with a constant of their letter. Colours are settled query by query, so another one changes none of
those before it. Numbers in another unit than the first query's stand on the axis on the right; those of a metric of the same family (two words in common at the beginning) whose unit isn't known stay on the left, since on axes of their own the smaller could look the larger. A stat has a tile for each line, in its own unit, as on a board. A heatmap is for one query alone. The rules shown are those of the query in hand, on no
chart. An alert is about the query in hand; a panel takes those that are shown, four at most, each in its own unit where the kind of chart can, else as plain numbers. It is made only when each of them has answered what is asked now: one that is still read is waited for, one that failed must be hidden or taken out first, since its unit isn't known. What is drawn of each query, in which unit and on which axis, is worked out once, and the chart, the limit, an alert and a panel go by that.

**An earlier time and a limit** are of the page and not of the text: `cmp` and `line` in the address. The lines of the earlier time are the same query over the window moved back, asked for once the present is there, so one query is two reads. They are found by their labels, drawn dashed in the colour of the line now and moved onto its times.
Lines that only one of the two times has are counted and said, of the queries whose earlier time was read, among all that are drawn. The last ones stay while the next are read. They are drawn on a line chart alone, and read only then. The limit is a threshold line, on lines and bars, on the axis on the left; bars have one axis for all. An alert takes the limit as its threshold if its query has answered and is known to stand on that axis, and a panel as its step; the earlier time goes along with neither, which the hints of both buttons say.

**On a board** the panel draws what the page did, since the server plans both alike. What differs between the two is written into the panel: the label filters of the address as conditions of every selector; a counter that is drawn as it is
(`rate=off`) in brackets, since only a bare one is rated; the kind that Auto chose, because a board's Auto chooses among fewer; the unit, which a board doesn't work out; for a top the way its lines are chosen; the table of the series as its legend, sorted as it was.
The board is read when the panel is added, changed by the reducer of its own page and saved with the etag that was read. When somebody else has saved it in between, the panel is put on what they saved, once. When the answer to a save is lost, the page looks whether the panel is there, and says so; before it sends again it looks once more. It knows the panel by a random id of its own, never by its query or title. Only a new board that the server makes after that can be there twice, which is said. A query too deep to be taken apart isn't added while there are label filters. A board of a newer version is left alone.

**A filter that a pattern on the same selector shuts out** is refused, as is taking off one whose label a step round it writes over (`label_replace`), in every way that a filter can be taken off.
Tests of the page: `unit:prom-page-rank`, `unit:relabel-parts`, `unit:applied-steps`, `prop:applied-steps`, `unit:pattern-form`, `unit:two-metrics`, `unit:prom-page-line`, `e2e:prom-page-steps`, `unit:prom-page-press`, `unit:prom-value-unit`, `unit:prom-page-result`, `unit:prom-blanks`, `e2e:prom-typing`, `unit:prom-lists`, `unit:prom-page-sync`, `unit:prom-page-hand`, `unit:prom-typing-reads`, `unit:prom-reads`, `unit:prom-states`, `unit:prom-browse-api`.

#### T09-013 — Builder round-trips or explains
Withdrawn in 1.27-rc: there is no builder with a state of its own. Replaced by T09-020.

#### T09-020 — A press on a PromQL query changes that one thing
**MUST** —

1. Nothing MUST be written unless a person acts. Reading a text and leaving it keeps every byte.
2. An edit MUST replace only its own stretch. The new text MUST be read again, and its tree MUST be the old one with that change alone; else
   nothing happens and the page says so. Comments, spacing, brackets, quotes and the side of `by` stay. Brackets are added only where the order
   of work would change, and go with the sign that needed them.
3. What the controls can't show MUST stay as written and run, and MUST show as written by hand. Everything around it, and every selector inside, keeps its
   controls.
4. In a text that doesn't parse, the place MUST be marked and a press MUST be refused.
5. Time macros are read by a stand-in of equal length. A variable in a filter MUST be shown and kept.
6. Values MUST be escaped by one function. A value is a pattern only if a person chose one.
7. No press MUST change the meaning of what stands there unsaid. What was taken away or set is said. A press that would leave nothing, or that depends on
   facts that aren't known, or that would leave two sides the same or without partners, MUST be refused with the reason.

Tests: `unit:prom-read`, `prop:prom-read`, `unit:prom-edit`, `unit:prom-edit-product`, `prop:prom-edit` (also on what queries give over made-up series), `unit:prom-tasks`, `unit:prom-functions`,
`unit:prom-reader-chunk`, `bench:prom-edit` (2 kB read and changed in 4 ms).

#### T09-021 — No label is known by name
**MUST** — The code of the PromQL page and its reader MUST name no label but those of the language: `__name__`, `le` and `quantile`. Which come first is read from the
data. Test: `unit:prom-generic`.

#### T09-022 — A saved query is the address in named fields
**MUST** —

1. What the PromQL, the LogQL or the TraceQL page saves MUST be all that its address asks for, and opening it MUST give the same address back: each query with its letter, whether it is hidden and drawn without its rate; the
   label filters; the kind of chart, how a top chooses its lines, the earlier time and the limit; of log lines their order, how equal ones are folded, the view and what patterns are compared with; of traces what the rows of the list are told apart by. A new key of any of these pages MUST be
   saved or be named here as not saved.
2. Not saved, and left as they are when one is opened: the time range, the refresh, and how one likes to read lines (`wrap`, `pretty`, `minimap`) or to see the picture of traces (`show`, `view`). A selection in that picture (`sel`) is a part of its time range: it isn't saved, is no change, and goes when a saved query is opened. Every other key that isn't the page's own stays too.
3. A blank query isn't saved; but on the page that finds traces it is all requests, and saved as the text of that. What is as usual isn't written, and MUST NOT count as a change; nor does the order of the keys.
4. What the server refuses (a text that is too long, U+0000) MUST be sent as it stands and the refusal shown: nothing is cut or left out to get past it.
5. `saved=<uid>.<etag>` in the address says which one was opened and in which state. A `saved` that can't be read says nothing, and the query runs all the same.

6. Each step of Undo MUST have the saved query that its text is of, and that state; a page MUST write both into the address at once. An edit and a run keep it; Back, Forward and a link bring that of the address; saving as a new one names the
   present step; *Clear* is a step without one; taking the name away takes it from every step.
7. A change MUST be sent with the state that the text on the page came from, or with what one's own changes have made of that state; never with that of a later read. Without one nothing is sent.
8. What is answered after the page has gone on (Back, another tenant, another page) MUST NOT change the page: a new name belongs only to the step and the query that it was asked for at, and one that is opened late isn't opened. What was asked for is
   done all the same, and the state that a change has made is remembered beyond the page, for the tenant and the person, until a reload. The page has been left as soon as another one is asked for, also while that one's code is on its way.

It is pure (`client/src/explore/saved/`, `state/savedParam.ts`) and goes through the readers and writers of the address alone. The page offers a name: that of a panel with these queries, or how the text begins. Tests: `prop:saved-address`,
`unit:saved-is-as-saved`, `unit:saved-param`, `unit:saved-name`, `unit:saved-traces`; for 6 to 8 `unit:query-steps`, `unit:saved-line`, `unit:saved-late`, `unit:saved-once`, `unit:saved-own`.

#### T09-023 — The addresses of traces
**MUST** — What a page of traces shows MUST be in its address, beside the shared keys of time, so that a link, Undo and a saved query give the same page back:

| Page | Keys |
|---|---|
| Find | `q` the text, `by` the attribute of the list, `sel=from,to,min,max` the selection, `show`, `view=3d`, `saved` |
| One trace | `split` the attribute of the lanes, or `rows` for a row for each step, `step`, `view=from-to` in µs, `at` when it was in ms |
| Two | `a`, `b` (none: a usual one), `split` |
| Map | `q`, `by`, `focus` the box that is chosen, `into` the other end of a line that is, `near=1` only what hangs together with `focus`, `outside` what names those that record nothing, `view=3d` or `view=2d`, without it as it was left on this screen |

An attribute is written as TraceQL writes it. A key that can't be read says nothing, and the page opens all the same. Tests: `unit:trace-routes` (the addresses), `unit:traces-params` (the keys).

### 4.10 Log queries by click: the text is the truth

The log page has a search box, chips and buttons beside the LogQL text (SRF-081). None of them keeps a
query of its own. A reader over the scanner of §4.3 gives the parts of the text with their places; every control is a
reading of these, and every click an edit of the text.

- **A part it can't read is a part all the same**, "written by hand": kept, shown, never edited. It ends where the next
  stage begins, so a query being typed keeps its other chips. Queries that count (`sum(…)`) have a reader of their own (T09-027).
- **Where a condition goes** follows from the field's `source` (T07-033): a label into the selector, metadata into a label
  filter, a field of the line after its parser, which is added when missing. Values are written as the server writes them.
- **An edit gives exactly what was asked, or is refused.** A condition goes before a stage that drops, doesn't keep or renames its field; a filter for text never
  right behind a `keep` or `drop` that would read it as its own. What isn't a plain value (a variable, a comparison, an address, a pattern) is never rewritten as one.
- **No `| __error__=""` is added after a parser.** A line that the parser can't read has none of its fields, so "is 500" leaves it out by itself, and
  "is not 500" rightly keeps it. A comparison (`status>=500`) keeps lines whose value is no number, so it is offered only for
  fields that hold numbers. This is for the list of lines. A count is refused by the database for one such line, so a panel or alert made
  from a log query takes the text of `countQuery`, which drops the errors at the end.
- **Refused, with the reason, rather than guessed:** an edit that leaves no label with a value when there is no query for everything to put in (T09-030), one of a query that counts, one of a selector still open.

**The page.** What is typed and not run is part of the text: a click edits it as it stands and runs it. Each run is one entry of the browser's history. Undo and Redo
go through the page's own list of these texts and put them into the address, so that the time and the look of the lines stay and nobody leaves the page. What is typed after Run stays, also
before the address has the text that ran. The page makes at most four reads at once,
the lines first; those of another query, range or tenant are cancelled.

As on the PromQL page (§4.9) there is no model to print, so nothing can be lost on the way back, and there is no other
state to come back to.

#### T09-018 — An edit by click changes the smallest part of the text
**MUST** — Controls over a log query MUST be derived from its text alone. An edit MUST replace only the
stretches it names, and leave every other character, comments and spaces included. The new query MUST let through just the lines that were
asked for, or the edit MUST be refused with a reason. A part that can't be read MUST stay as
written and MUST be shown. Reading MUST NOT throw for any text, and MUST take under 50 ms for 64,000 characters.

A field of the line whose name a label may have, and that a stage takes away, can't be asked for and MUST be refused.

Tests: `unit:logql-reader`, `prop:logql-reader`, `bench:logql-reader`, `unit:log-page`.

#### T09-019 — The search box prefers a search for text over a wrong filter
**MUST** — A word MUST become a filter only when its name is a known field, by its exact name or the only one that differs in case or
punctuation. `level` stands for the field that the server names as the level's, and MUST NOT be taken for a label of that name. An address, a path, a time, a name that is no field and like none, and one that a port may follow MUST be searched for as text. A slash that begins the box, directly before what reads as a filter with no other slash, MUST be left out:
`/` is the key to the box. Any other name
like a known one MUST be answered with the nearest names and MUST NOT change the query. Words that no line could pass together MUST NOT change it either. While the fields aren't known, a word with a field's form MUST
wait. Each word taken otherwise than it may have been meant MUST carry the reason.

> **Rationale:** a search for the wrong text is seen at once; a filter on the wrong field looks like an answer.

Tests: `unit:logql-reader`, `unit:log-page`.

#### T09-027 — A log query that counts is read and changed
**MUST** — Controls MUST read a query that counts and change it, one stretch at a time, with the text as the only model (T09-018).

1. **What is read whole:** one function over one list of lines, with one of `sum`, `avg`, `min`, `max`, `count` and a `topk` or `bottomk` round it, each of these or not, and one grouping. Every edit of the lines MUST work within it as
   without it. In any other form round one list of lines, that form is written by hand and the lines keep their controls. With several lists of lines they are shown, and a change MUST be refused, as nobody can tell which is meant.
2. **Lines that can't be read.** One of them is enough for the source to refuse a count. So a count made here MUST drop their errors at the end of the lines, with `keep` of just the labels it groups by, and counts them too. Of a number only the lines
   that have one are taken: `| unwrap f | __error__=""`, the errors of the parsers dropped before, so that a number beside an unreadable line counts. Both MUST be said beside the count. They come when an edit brings a stage that can fail, and stay
   until the lines are shown again. What a person typed without them stays so, and is said; a typed count of a number that leaves lines with an error out MUST go on leaving them out, whatever filter comes.
3. **Curves.** A count made here has one curve, or one for each value of the labels it is grouped by; never one for each set of labels. A parser MUST NOT be added to a typed count that has one for each set, since each field would part it further: refused. Labels are taken away inside (`keep`) only under a `sum` of what
   can be added up, and another function takes the place of the old one by its name alone only where the aggregation round it still fits: a sum of averages isn't an average. A sum MUST NOT be grouped by the number that it adds up, which the source forgets.
4. **Set for the person:** grouping lines counts them by rate; grouping by labels with many values shows the ten highest. What was set goes with the last of what it was set for, and that with it. Once the person has chosen it, it is theirs.
5. Leaving the count gives the lines as they were, without the parsers that only it needed. A `drop` or `keep` that may be a person's stays: which are of a press is known from the presses, and for a text alone only where the name that no line has stands. A condition after the number is written by hand, and MUST NOT be lost with the function: it is taken out first.

Tests: `unit:logql-count`, `prop:logql-count`, `bench:logql-count`, `itest:logql-count`.

#### T09-029 — Text in the lines is a chip that opens as a row
**MUST** — Each filter of the line MUST be a chip, read from the query's text, and open as the row in which it is changed: a choice (contains, matches the pattern, has an IP address, and the opposite of
each), its texts, of which one is enough, and whether capitals count. A change of a row MUST change only its sign and its texts, in the quotes they had, and
each that runs is one step of Undo.

1. **Capitals** that don't count are written as `(?i)` before the escaped text or the pattern, and read back as that. What was chosen as a pattern stays one while the page is open, though it reads like a text.
2. **What no choice says exactly stays as written** and runs: a sign that the source doesn't know (`|>`), a variable, `word(…)`, texts and addresses in one filter, `(?i)` in some texts only. Such a row can be taken away, and where its opposite is
   certain be turned into that. Its chip has the text as it is written, and the reason as its hint.
3. **A new row** goes behind the texts that are there and before the parsers, and after a stage that changes the line. Rows behind such a stage say that they look at the changed line, and so do the hints of their chips.
4. **What is surely wrong** in a pattern or an address, and an empty text, MUST be said at its field while it is typed, and MUST NOT be sent; what was typed stays. What isn't known to be wrong is sent, and the source's answer stands at the row when it is certain which one it is about.

5. **One row is open**, on top of the page: the empty one, where a query can take one. Empty it asks for nothing, is no fault and changes nothing. Once it runs by Enter or is left, it folds into a chip and another takes its place, so that filters take no room from the lines: at least 20 at 1440 × 900.
   1. The chips of the texts stand before those of the other parts, in the query's order. Each says the choice, the texts, and "any case" where capitals don't count. It says what the query has, also while its row is open.
   2. A press on a chip opens its row in the place of the empty one; what was typed in that is there again afterwards. Enter and leaving it run what was typed and fold it. Escape throws that away, MUST run nothing, and folds it with what ran. A choice in the list and *Aa* run at once and leave it open. By the keys the focus goes to the chip, and from the empty row to the next empty one.
   3. What can't be folded stays open beside that: a row with a fault, one that the source refused, and one that hasn't run. More than three rows scroll in themselves, with the empty one in sight.
   4. A press on a chip MUST do what it says while something is typed in a row: that runs after the press, by touch as well, as its chip would move the other from under the pointer.
6. **What is looked for is lit** in the lines, for every text and pattern of a row that isn't a *not*. Nothing of a line is shown twice: where the first lies beyond what is in sight, the line is scrolled, wrapped or opened. A person's pattern MUST NOT be given to the browser's own engine, here or on a label's value: our own matcher goes through a text once, in counted steps, and means what the sources' engine does. A pattern that it doesn't know, or that is too large, is lit nowhere, and finds the same lines at the source.

Tests: `unit:line-texts`, `prop:line-texts`, `unit:line-faults`, `unit:log-line-texts`, `unit:line-parts`, `unit:matcher`, `prop:matcher`, `e2e:log-line-texts`.

#### T09-030 — Nothing has to be chosen first
**MUST** — The log page MUST open with the newest lines of everything (T07-042), their volume and fields, and show the query that runs. It MUST NOT ask for a service or label first as long as the source can answer without.

1. What a person does before that query is there MUST wait for it and then run with it, unless they have changed it since. A text that they typed stays. It MUST NOT run on another query that came in between.
2. Texts, words and conditions are added to it. The first *is* on a label MUST take the place of what was set for the person; nothing else does. *Clear*, and an edit that takes the last label away, lead back to it. It is no step of its own for Undo.
3. A query without a label that has a value (`|= "x"`, `{}`, an empty text) MUST stay as typed until the person edits it. An edit puts the query for everything in, and Undo has what was typed.
4. Another range, label filter or tenant has its own. It takes the place only of what the page filled in by itself and nobody has touched, not of the same text typed, linked or saved.
5. What it leaves out, and that there are lines without its label, MUST be said at the lines, and what it leaves out in an alert that is made of it. When there is none the page MUST say why, and offer labels and values.

Tests: `unit:logs-open`, `unit:logql-everything`, `e2e:logs-open`.

### 4.11 Trace queries by controls: the text is the truth

The find page of traces has a control for every task ([SRF-084](../product/04-surfaces.md#srf-084--traces-without-their-language)) and shows the TraceQL text below them. As on the log page (§4.10) the text
is the only query: a reader gives its conditions with their places, each control is a reading of them, and each press an edit of the text.

What is read is one or more `{ … }` joined by `&&`, each a list of conditions joined by `&&`, then at most one measure with `by` and `topk` or `bottomk`. A condition is a field with one of some values or none
of them, a text inside, a range, or "first step of a request". A `{ … }` after another is "in the same request a step with …".

#### T09-024 — A trace query keeps its meaning and its types on the way there and back
**MUST** — An edit MUST change only its own place in the text, and the new query MUST find just what was asked for; else it MUST be refused with the reason, and the text stays.

1. A value MUST keep its type from the answer that brought it into the text and back: `"1"` isn't `1`. One that can't be written, or that the field can't have, is refused.
2. What isn't understood MUST stay as it was typed, be shown as "Written by hand", and never be read in part. That is a whole condition; all between two braces when `||` joins different fields; what follows them; or the whole text, when
   it has another join, a comment, a character unknown to the language, or no end.
3. A key that is more than letters, digits, `_` and dots is written in quotes. A `$` that isn't a variable is escaped, and a string with a variable is never rewritten.
4. Several values are written as comparisons joined by `||`, not as a pattern, which only texts can meet.
5. Two `{ … }` can't be counted by the source, so a measure over them is refused.
6. "Only" on a value that some inner step has takes the place of "first step of a request", with durations of the whole request. Where the query says more about the first step it MUST be asked of a step of its own instead, and where a
   measure or anything else follows the braces it MUST be refused, as that would then be about other steps. The control says which form it takes.
7. "Isn't" finds the steps that have the field with another value **of the same type**: the source's `!=` with a text finds no number. So "isn't" of a text and a number at once would find nothing, and MUST be refused.

Tests: `unit:traceql-chips`, `prop:traceql-roundtrip`, `unit:traceql-meaning`.

#### T09-025 — What the find page asks, and what a press makes of the query
**MUST** — The page begins with the first steps of requests. Each of its parts reads by itself, four reads at once at most, the picture and the traces first and the day before last; one that is late or fails MUST say so in its own place and keep no other waiting, and what stood there stays until its next answer. An answer keeps what it was asked for: one of another query, time or selection is pale, has its own time, and its rates are worked out with that one; a refresh isn't another time, and shows nothing of its own.

1. **The picture** is counted by the source, in the doublings that it has, over whole slices of time. A selection snaps to its cells and is kept in the address, not in the query, until a press adds its durations.
2. **What the source can't count** (two steps of one request, or what is written by hand) is drawn from the traces of one search, 1,000 at most, by the duration of the whole request, and says so. The list by an attribute isn't there then, and says why.
3. **The traces** are the 50 most recent, sorted by duration; all of them, if it is known that they are at most 200, or at most 1,000 in a selection. "Show the slowest" selects the highest rows of the picture that hold at least 50. A search gives the most recent, so where those rows hold more than fit into one, the source is asked how many took longer than durations within the lowest of them, until 50 to 990 do. If none is found, or a count stopped early, it says so.
4. **The list by an attribute** shows what else could be chosen: it counts the steps that the other conditions leave, without those on the attribute itself and on the status. What is asked of the first step alone isn't asked of the others, but for the duration, which is that of the request. For an attribute of the
   resource only steps that answer somebody are counted (kind server or consumer), if there are any: a place is as slow as its callers find it, not as its many short inner steps. The list says behind a button what it counts, and which conditions on the screen it leaves out. It is compared with the day before unless either count stopped early; values that were left out make the others no less whole.
5. **A press on a value** is "only" (T09-024 item 6), takes the place of another value of the attribute, or takes the value out; the durations of a selection go along, and the selection is dropped. A query without a condition is the beginning again. A press that the query can't take is off or says why, and what was typed stays.
6. **The box of a condition** says how many steps have each value. A value that no first step has, but steps inside do, is asked of those, once whole counts say so: while they are late, failed or cut it is asked of the first step. A condition stays until another one can take its place, and a change of one changes only that one: with its only value taken out, the next one that is ticked stands in the same place of the same step. A value asked of the steps inside takes the place of what was asked of the first one.

Tests: `unit:traces-find`, `unit:traces-find-page`, `prop:traces-box`, `e2e:traces-find`, `golden:traces-find`.

### 4.12 The frame of the query pages

Metrics, logs and traces share one skeleton (SRF-093, [ADR-0105](../adr/0105-one-frame-for-the-query-pages.md)). It knows no language: a page gives it what is asked, the board's filters, the actions, the text, the lists, the chart and the results.
What can't be done is given as null, and its button is pale.

**Built as a board is.** The parts are those of boards, from the kit ([T08](T08-dom-component-kit.md) §4.7): the row over the page with its chips and actions, a section for each list, for the chart and for the results, the field of the panel editor for the text.
A page draws no box of its own. Widths, gaps and order are the skeleton's; only the chart's height is the page's.

**The lists** stand at the left, one below the other, each in the hue of what it has: metrics, labels, values; the fields of log lines; what traces are listed by. Functions are chips of the query, with the list of them behind a button. The head has the number: "17 of 40" when the
query has narrowed the list and all of them are known, else the number alone. A glass opens the search over the title; with words in it, it stays. Under 1,000 px the lists are a sheet from the bottom.

**Their width** is the person's: the edge behind them is dragged, or moved by ← and → (8 px, with Shift 32), Home and End, from 180 to 640 px and at most half of the page. It is one width for the three pages, kept in the browser. The button in the head of the first list, a double click on the edge and Enter
switch to the width that shows the names in sight whole, and back to the person's own. While they are whole the lists get wider for longer names that come into sight, and never narrower by themselves. The edge is the one of the menu (IA-021). In the sheet there is neither.

**Beside the actions** stands the first line of what is asked, if it fits there in one. All else has the whole width of the page below them.

**Run** is pale as long as the query that is written is the one that shows. A button that turns pale under the focus hands it to the one before.

**Folding** on metrics: a list by its arrow, all by `\`. A folded list reads nothing for rows that nobody sees, and a search opens it. A list that had the focus gives it to its arrow.

**Keys** never act in a text field. A sign that needs AltGr counts as the sign. With Ctrl, Alt or ⌘ it is the browser's.

**The switch** stands in the header in an element that a page may fill in place of its title. The title stays the heading, out of sight, and the menu's entry stays the one that is the current page. By the room that it has, it leaves out the
names of the languages, then the words. In a window just wider than a phone's, with the menu open, it gives way: the menu has the same three. Who follows it by the keys finds the focus on the switch of the next page.

Tests: `unit:query-frame`, `unit:query-switch`, `unit:query-sheet`, `unit:query-of-all`, `unit:lists-width`, `unit:width-edge`, `unit:widths`, `e2e:query-frame`, `e2e:query-switch`, `golden:prom-page`, `golden:traces-find`.

## 5. Interfaces

### 5.1 Defined here

```ts
// client/src/editor/lang/types.ts (type-only imports; no run-time imports)
import type { Extension } from '@codemirror/state';
export type LangId = 'promql' | 'logql' | 'traceql' | 'profile';
export interface QueryLanguage {
  readonly lang: LangId;
  /** Highlighting (T09-003) and completion over this language's upstream lookups (T09-007, T09-014). */
  editor(deps: LanguageDeps): readonly Extension[];
  shape(text: string): QueryShape;                                   // auto-vis input (§4.6)
  diagnosticsOf(text: string, error: unknown,
    toSource: (sentIndex: number) => number | null, sent: string): Diagnostic[]; // T09-009
  detect(prefix: string): number;                                    // ⌘K detection (INT-038)
}
/** The BFF client and the tenant/scope key of the suggest cache (T09-014). */
export interface LanguageDeps { /* fields fixed by the implementing issue */ }
// client/src/editor/lang/index.ts: a static table, not a registry
export const LANGUAGES: Readonly<Record<LangId, () => Promise<QueryLanguage>>>;
```

v1 (#63): `LanguageDeps` is `{api, queryClient, tenant, window, cache?}` (the BFF client, the
TanStack client, the tenant, the window shown now, and the suggest cache). A language's `editor(deps)`
returns its language, highlight and completion source (as `autocomplete` language data, run by the
host's completion guard). PromQL lives in `lang/promql/`; `LANGUAGES` resolves PromQL and rejects the
three languages not built yet. `detect` returns 0 until ⌘K detection (INT-038) is built.
`PromQLEditor` is the PromQL-only M-UI1 `QueryEditor`.

v1 (#66): `lang/logql/` is the second language. Its `shape` returns `UNKNOWN_SHAPE` for every text:
LogQL has one range route, so no route choice needs a shape, and log versus metric is the response's
`kind` ([ADR-0021](../adr/0021-query-planning-is-server-side.md) §4). `QueryEditorHost` is the host
of both languages; `PromQLEditor` and `LogQLEditor` wrap it.

Auto-vis (SRF-030, VIZ-065, §4.6) ships in M-UI1 through `shape`: the language returns a
`QueryShape`, and the Explore planner applies the Table 5-13 rows to that shape, the metric metadata
and the result (#63). Only the interface methods are later. `validate` and `format` are added with
the WASM parser crates in M-UI2 (SRF-078, T09-011). `visHint`, which derives the hint in the editor
worker before results arrive, is added with that worker in M-UI2. Until then the `shape` path
delivers the hint. There is no second interface.

| Interface | Consumers |
|---|---|
| `QueryEditor` React component (`lang`, `value`, `onChange`, `onRun`, `readOnly`, `vars: VarScope`, `refName?: string` for A/B/…) | T08 rooms, workbenches (multiple editors A, B, … and expression editors, SRF-030), alert-rule room (T16), Board editor |
| `QueryBuilder` React component (`model: BuilderModel`, `onChange`, bound to a `QueryEditor`) | Metrics workbench (M-UI1) |
| `highlight(lang, &str) -> HighlightRuns` (sync, main thread) | T08 (snippets, ⌘K), T02 (canvas labels) |
| `LangMsg`/`LangReply` (application ⇄ editor worker, from the WASM phase; structured clone): `Edit{doc, version, edits}`, `Complete{doc, version, caret}`, `Hover{doc, offset}`, `Format{doc}`, `Explain{doc}`, `Project{doc}`, `Print{model}` → `Diagnostics`, `Completions`, `HoverCard`, `Formatted`, `VisHint`, `Builder`, `Text` | internal; worker topology from T03 |
| `VisHint` | T07 (planner), T02 (vis spec selection) |
| **`POST /api/dash/v1/suggest`** (served by [T06](T06-bff-architecture.md) §5.1) | editor worker, metric browser, cardinality explorer |

```
POST /api/dash/v1/suggest
{ "lang":"promql", "kind":"label_values", "label":"pod",
  "match":"{service=\"checkout\"}", "from":…, "to":…, "limit":200 }
→ 200 { "items":[{"v":"checkout-7f9c-2xq","detail":"412 series","count":412}…], "complete":false, "scope_applied":true }
```

`kind` ∈ `metric_names`, `metric_metadata`, `label_names`, `label_values`, `cardinality`,
`log_labels`, `log_label_values`, `detected_fields`, `detected_field_values`, `trace_tags`,
`trace_tag_values`, `profile_types`, `profile_labels`, `profile_label_values`. Each maps to the
endpoints in §4.4. Requests whose `match` names a reserved virtual selector are answered from
Postgres by `dash-vsrc`.

#### T09-014 — Suggestions are scope-rewritten server-side
**MUST** — Every remote suggestion MUST be computed by the BFF under the caller's data scope
(`ScopeRewriter`, [T06](T06-bff-architecture.md) §5.5) by injecting matchers into `match[]`/`query`,
so a user never sees label values, metric names or counts outside their scope. The editor-worker
cache MUST be keyed by tenant and `scope_fp` and cleared on logout or tenant switch.

### 5.2 Cross-doc interfaces (assumed)

| From | Assumption |
|---|---|
| [T03](T03-browser-runtime.md) | From the WASM phase: the `dash-editor.wasm` satellite in its own `editor` worker, loaded on first focus of a query bar, with a message channel to the application. Highlighting stays TS in the editor chunk (§0) |
| [T06](T06-bff-architecture.md) | Implements `/suggest`, with its metadata cache, cancellation and scope rewriting. `X-Pulsus-Explain` passthrough on run |
| [T07](T07-scene-query-planner.md) | Virtual-source subset and join limits (§4.11) for the *virtual unsupported* diagnostics; plan explain view |
| [T12](T12-entity-catalogue.md) | A local catalogue index exposing entity identity values per label/attribute name, and the label ⇄ attribute map |
| T15 (draft) | `POST /api/dash/v1/ai/query/{explain,generate}`, which returns spans or text and records an audit entry |
| [T08](T08-dom-component-kit.md) | Editor theme tokens, the dock host, the undo key routing, the keymap context `TextInput(QueryEditor)`, and kit form controls for the builder |

## 6. Data & storage

| Data | Where |
|---|---|
| Query text | The owning object: Board viewport and alert rule in Postgres ([T11](T11-postgres-schema.md)), workbench state in the URL/Context |
| Query history (last 500 per language per user) | IndexedDB, plus optional server sync in user prefs |
| Suggest cache | editor-worker memory (LRU 2k keys) + BFF L1 |
| Function docs, grammar tables | Bundled in the lazily loaded editor chunk |

## 7. Performance budget

| Metric | Target | Notes |
|---|---|---|
| Keystroke → highlighted repaint | ≤ 1 frame; ≤ 2 ms main-thread work for a 1 KB query: the editor's update (incremental parse, highlighting, DOM sync), timed per key by `bench:editor-keystroke` (#63) | incremental CodeMirror parse (PRF-005) |
| Keystroke → diagnostics visible | ≤ 50 ms after a 30 ms idle, once the WASM crates land; until then on run | PromQL parse estimated ≤ 0.4 ms in wasm |
| Local completions | ≤ 16 ms from keystroke | their work per key (analysis, result, popup) is measured together with the key's document update by `bench:promql-completion-latency` `keyWork`, ≤ 2 ms (#107); remote processing is bounded per task (PRF-005) |
| Remote completions (cache miss) | ≤ 150 ms p50 / 400 ms p95 after the debounce | BFF L1 hit typical |
| Builder toggle (project + loss check) | ≤ 16 ms for a 1 KB query | editor worker |
| Editor-worker cold start (WASM phase: fetch + compile + LR init) | ≤ 300 ms on (b), overlapped with first focus | ~0.45–0.55 MB br estimated (PRF-009: not in core) |
| Editor chunk (CodeMirror + languages + components) | ≤ 175 KB br, lazy with the Explore and panel-editor routes; measured as `editor.ts`, `lang/promql/promql.ts` and the `editor-*` files statically reachable from them (the walk does not pass through other chunks; v1, #63) | [ADR-0014](../adr/0014-typescript-react-web-client.md) §8; not in the initial JS |
| Max query size | 128 KB (LogQL cap applied to all three) | T09-015 |

These are measured with Playwright typing scripts (per-keystroke frame timing) and a corpus replay of
10k real queries through the editor worker ([T05](T05-testing-and-performance.md)).

#### T09-015 — Query size cap
**MUST** — The editor MUST allow editing of any length but MUST pause validation and completion above
128 KB, with an explanation, and the run action MUST refuse a query above 128 KB (131 072 bytes) with
the same message. *(Revised 1.7-rc, ADR-0021.)* The BFF repeats this check and refuses a planned text
above 65 536 bytes (413). The client's check is a hint.

v1 (#63) measures UTF-8 bytes (`TextEncoder`) on every change: above 131 072 bytes the editor pauses
completion, and the page explains and refuses Run. Run is also refused, with its own message, when
the text to **send** (the rate rewrite included) is over the BFF's 64 KiB; the page plans the run only
once the metric metadata and the chart width are known, so the check uses the text that would be
sent (#63 Part C).

## 8. Security, tenancy & RBAC

- **Suggestions are data.** Label values can reveal customer names, hosts or tenants, so every remote
  suggestion is scope-rewritten in the BFF (T09-014).
- **AI calls** send query text and metadata only, under the T15 (draft) redaction policy. The audit
  log records generate and explain calls.
- **No query text in the URL for alert rules** (they are referenced by id). Workbench queries are in
  the URL by design ([02 §4](../product/02-information-architecture.md)), and share links obey the
  same RBAC.

#### T09-016 — Regex screening
**MUST** — Matcher regexes MUST be screened before run, and a regex that fails the screen MUST be a
diagnostic, not a run error. Until the WASM crates land, the screen is a TS check for the constructs
RE2 rejects (lookaround, backreferences, possessive quantifiers); with them, `pulsus-re2`'s compile
budget in the editor worker, the same bound PulsusDB applies. For text in the lines this is T09-029 item 4.

## 9. Failure modes & degradation

| Failure | What the user sees |
|---|---|
| Editor worker fails to load | Highlighting still works (main thread). The status pip says "validation offline"; run still works and the server error is underlined per T09-009 |
| `/suggest` slow or down | Static and catalogue completions only, with the hint "live values unavailable" |
| PulsusDB parser gives no position (on run or before run) | The whole query is underlined, labelled "position unknown" (T09-009) |
| Client accepts but server rejects (version skew) | The server error is shown inline with "Dash and PulsusDB disagree: report" (telemetry counter). This is caught early by the parity CI below |
| Query over 128 KB | Editing is allowed. Validation and completion pause, with an explanation (T09-015) |
| The PromQL controls can't show a piece | It stays, runs, and shows as a step written by hand (T09-020) |

## 10. Testing

#### T09-017 — Parity CI gates PulsusDB bumps
**MUST** — Every change of the pinned PulsusDB revision, and every update of the Lezer PromQL grammar,
MUST run the three upstream corpora (§4.1) through the checks that apply at that milestone, and MUST
fail on any mismatch. The same job pins the PulsusDB git revision Dash builds against.

| Check | From |
|---|---|
| Highlighters: token boundaries equal PulsusDB's | M-UI1 |
| Context parser: never throws, recovers on every reject case | M-UI1 |
| Lezer PromQL tree: accepts exactly what PulsusDB accepts | M-UI1 |
| PromQL read whole, and edits that change one thing (T09-020) | M-UI1 |
| Formatter (T09-011) | When formatting ships: M-UI2 with the WASM crates, or earlier with a confirmed PulsusDB format route (Q5) |
| WASM validator: errors and positions equal PulsusDB's (T09-009, SRF-078) | M-UI2 |

- **Fuzzing** (`fast-check` property tests in Vitest) of the tokenizers and the context parser for
  exceptions and for incremental == full re-tokenise (`fuzz:qlex`, `fuzz:qctx`).
- **Completion golden tests:** caret-annotated fixtures (`sum by (|) (rate(x{a="b"}[5m]))` →
  `GroupingLabel`) (`golden:completion-contexts`).
- **IME and AT:** Playwright CDP composition scripts (ja, zh, ko), plus manual VoiceOver/NVDA passes
  in the editor (`e2e:editor-ime`, `a11y:axe-editor`).
- **Server-error parity:** a live job sends 1 000 invalid queries to a test PulsusDB and asserts the
  same message and position as the client (`itest:server-error-parity`).
- **Scope:** `itest:suggest-scoped` for every `/suggest` kind.

## 11. Rollout

| Milestone | Ships |
|---|---|
| M-UI1 | PromQL: CodeMirror 6 editor, Lezer PromQL highlighting and context, PulsusDB validation through the BFF on run (SRF-027), metric/label/value completion via `/suggest`, metric browser and cardinality kinds, hover for functions and metrics, `VisHint`, explain (structure + `X-Pulsus-Explain`), **every task by controls beside the text**, multiple editors A/B with expressions; ⌘K detection for PromQL; **LogQL validation (PulsusDB parser) and label/value completion** for LogQL panels (#49) |
| M-UI2 | WASM validator (`dash-editor.wasm`, PulsusDB crates) for pre-run positioned diagnostics (SRF-078, [12](../product/12-roadmap.md) D11) and formatting (`⌘⇧F`, T09-011); TraceQL (incl. tags), LogQL detected fields, profile selectors, ⌘K detection for LogQL, TraceQL and profiles, history |
| M-UI4 | Alert-rule editor integration (quick-fixes, variables), AI explain/generate, virtual-source completion and diagnostics |
| M-UI5 | LogQL/TraceQL builders, Board variables UI |

**Build features.** When the WASM validator lands, the PulsusDB crates are linked into
`dash-editor.wasm` by default. A permissive fallback (upstream crates.io `promql-parser`; LogQL and
TraceQL validation through the BFF, as in v1) is **optional**: it is not part of CI and is only
revived if a non-AGPL edition is planned (D3, R17).

## 12. Alternatives considered

| Option | Why not |
|---|---|
| Hand-built textarea overlay (1.0-rc decision) | Every editor feature (completion UI, history, bracket matching, tooltips) would be ours; CodeMirror 6 provides them and handles composition per browser (§4.3, ADR-0014) |
| A hand-built `contenteditable` bridge | Cross-browser composition reconciliation is the hardest part of a code editor; CodeMirror already does it |
| Canvas-text editor | Would re-implement IME, selection, a11y and mobile input |
| Use PulsusDB parsers for highlighting too | Lexers are private or doc-hidden and not resumable; PromQL costs 115 µs or more per parse. Fine for validation, wrong for per-keystroke colour |
| Tree-sitter grammars (compiled to wasm) | Excellent incremental parsing, but it is a second grammar to keep at parity, a C toolchain in the build, and the community grammars for these languages lag. `dash-qctx` is smaller and tested against PulsusDB corpora |
| Server-side language server over WS | Every keystroke would wait on the network (PRF-006) |
| `ropey` rope | Unnecessary below the 128 KB cap |
| Clean-room LogQL/TraceQL parsers plus upstream `promql-parser` (draft licence option 2) | No longer needed under D3; about 3–4 engineer-months plus a permanent parity burden |
| Builder with its own grammar | A third grammar to keep at parity; projecting the Lezer tree the editor already has (held to PulsusDB by T09-017) makes round-trip loss checkable by token comparison |

## 13. Open questions

| # | Question | Leaning |
|---|---|---|
| Q1 | Will PulsusDB expose resumable public lexers and AST spans for LogQL/TraceQL (R17 nice-to-haves)? | Nice to have. `dash-qlex`/`dash-qctx` don't depend on it |
| Q2 | Comment-preserving PromQL formatting | Re-attach `#` comments by token position in our own printer (M-UI4), or refuse as now |
| Q3 | Should `/suggest` responses be Arrow for very large value sets? | No: ≤ 200 items as JSON is fine (config-like, [ADR-0005](../adr/0005-arrow-wire-format.md)) |
| Q4 | Builder coverage for binary operations with vector matching on both sides | Unrepresentable in v1; revisit with usage data |
| Q5 | Does PulsusDB offer a parse-only route (PromQL-compatible `parse_query`/`format_query`), so the BFF can validate on idle before run? | If yes, the BFF validate route can give pre-run positions before the WASM crates (SRF-078 earlier) and a format route can bring formatting forward; if no, validation is on run (SRF-027) and formatting waits for the crates (M-UI2) |

## 14. Change log

| Version | Date | Change |
|---|---|---|
| 1.0-rc | 2026-11-18 | Promoted from plans/ draft. Restructured to the template; rules T09-001…T09-017. **D3:** the AGPL PulsusDB parser crates are linked by default; the licence analysis and Q8/Q1 are closed; `QueryLanguage` kept (T09-001); the permissive fallback build is optional and leaves CI; R17 is a P3 nice-to-have. **SRF-029:** the PromQL visual builder moves from M-UI5 to M-UI1 (§4.9). Added `cardinality`/metric-browser `/suggest` kinds (SRF-031, SRF-032), virtual-source completion and *virtual unsupported* diagnostics (ADR-0012), Table 5-13 row numbers on `VisHint` (VIZ-065), scope-keyed suggest cache. AI explain moved off the `.` key (a Space-context binding in 03) to the ✦ button and a ⌘K action. Draft Q4 (04 wording on positioned errors) closed: SRF-027's note now matches |
| 1.0-rc | 2026-11-19 | Roadmap D5 ([12](../product/12-roadmap.md#21-delivery-order-2026-11-19) §2.1): §11 LogQL validation and label completion move M-UI2 → M-UI1; TraceQL, profile selectors, detected fields, ⌘K detection and history stay M-UI2 |
| 1.1-rc | 2026-11-19 | [ADR-0014](../adr/0014-typescript-react-web-client.md), [ADR-0015](../adr/0015-go-bff.md): new §0; the editor is CodeMirror 6 in TS (§4.3 and T09-004 rewritten); PulsusDB validation through the BFF on run until the WASM crates land; T09-001 (one TS interface), T09-003 (CodeMirror highlighting), T09-006 (CodeMirror history), T09-016 (regex screen) and T09-017 (parity incl. the Lezer PromQL grammar) revised; SRF-027 and PRF-009 rows; Q5 parse-only route |
| 1.2-rc | 2026-11-19 | Code review of #56: SRF-027 is errors on run from PulsusDB (`e2e:editor-error-on-run`); new SRF-078 row for pre-run byte-offset diagnostics (`e2e:editor-missing-brace`) with the WASM validator in M-UI2 (proposed); T09-009, §11 and Q5 aligned |
| 1.3-rc | 2026-11-19 | Code review r2 of #56: T09-009 has one fallback for every error without a position (whole-query underline, "position unknown"; no recovery-point placement), aligned in T09-002 and the §9 failure table; formatting moves out of M-UI1 to the WASM crates in M-UI2, optionally earlier through a confirmed PulsusDB format route (§0, §4.5, §11, Q5) |
| 1.4-rc | 2026-11-19 | Code review r3 of #56: §4.9 and T09-013 rewritten for the M-UI1 builder on the Lezer PromQL tree (TS printer keeping written forms, token-sequence loss check, named refusals for syntax errors, comments and unrepresentable constructs; validity stays with PulsusDB); §0 row and SRF-029 test updated; product names removed from hover-docs guidance and the alternatives table |
| 1.5-rc | 2026-11-19 | Code review r4 of #56: T09-017 phased by milestone; the formatter check starts when formatting ships (M-UI2 or a confirmed format route) and the WASM validator check in M-UI2; the M-UI1 checks are unchanged; review r8: milestone line separates the M-UI1 LogQL slice (validation on run, label/value completion) from M-UI2 |
| 1.6-rc | 2026-11-21 | [ADR-0018](../adr/0018-query-language-modules.md): §5.1 QueryLanguage covers highlighting, completion and lookups; static LANGUAGES table; auto-vis stays M-UI1 through `shape`, and only the `validate`, `format` and `visHint` methods are added in M-UI2; T09-001 isolation sentence |
| 1.7-rc | 2026-11-21 | [ADR-0021](../adr/0021-query-planning-is-server-side.md): §0 the BFF parses PromQL only to plan it; T09-009 note (positions arrive mapped to the raw text); T09-010 revised (the server's `Plan` substitutes and maps positions; the browser substitutes placeholders only for WASM validation); §4.6 rate chip and rules 5 and 6 read the server's `planned` facts; T09-015 revised (the BFF repeats the 128 KB check and refuses a planned text above 65 536 bytes) |
| 1.8-rc | 2026-11-21 | #63 Part A: §4.6 adds "v1 (#63)": the hint on the main thread from the Lezer tree and metadata, the rate-chip rewrites of bare counters and histograms, instant queries for scalar and string types, and the size limit on the sent text; the VIZ-065 Satisfies row names `unit:explore-plan` and `unit:autovis-table` (T05 §7.1) instead of `unit:vishint-table-5-13`, which T05 does not define |
| 1.9-rc | 2026-11-21 | #63 Part A: §4.6 rate window of the rate-chip rewrites is `max(4 × step, step + S, 4 × S)` with `S` the scrape interval (default 15 s, per binding later), replacing `4 × step`, which held too few samples at small steps |
| 1.10-rc | 2026-11-21 | #63 Part B: §0 rows `dash-qlex` (PromQL v1 language and completion over `/prom/*`) and "Editor-worker suggest cache" (v1 key, TTL from settle, LRU, per-kind supersede, tenant generations); §4.3 v1 host (shadow root, composed-path window keys) and composition guard; §4.4 v1 limits and lookup windows; §4.8 v1 syntax tokens; §5.1 v1 `LanguageDeps` fields, `lang/promql/`, `LANGUAGES`, `detect` until INT-038, `PromQLEditor`; T09-015 v1 measurement |
| 1.11-rc | 2026-11-21 | #63 Part C: §4.3 v1 Explore keys (`Esc` moves the focus to Run); §7 Editor chunk row measures the editor entries and the `editor-*` files they statically reach; T09-015 v1: Run is also refused above the BFF's 64 KiB on the sent text, planned only with the definitive inputs |
| 1.12-rc | 2026-11-21 | #63 Part C plan 7: §7 "Keystroke → highlighted repaint" row: the 2 ms is the editor's update (parse, highlighting, DOM sync), timed per key by `bench:editor-keystroke` |
| 1.13-rc | 2026-11-21 | #112: the VIZ-065 Satisfies row names `unit:plan-parity`, which replaces `unit:explore-plan` (T05 §7.1) |
| 1.14-rc | 2026-11-22 | #112: §4.6 "v1" paragraph: the server plans the rate-chip rewrites and checks the sent size (ADR-0021); the page sends the raw text and reads the chip, rules 5 and 6 and the sent query from `planned`; `client/src/explore/plan.ts` is gone |
| 1.15-rc | 2026-11-22 | #65 Part A: T09-009 reads LogQL's `at byte N` (0-based) as the offset |
| 1.16-rc | 2026-11-22 | #64 Part A: §4.3 (T09-004) v1 board panel editor: the same editor and Run keys, Run query, a run when focus leaves the field, and `Esc` to Run query, then to close the dialog |
| 1.17-rc | 2026-11-23 | #121: T09-002: the server's fail-closed pre-dispatch refusal (LogQL top-level `#`) is not a validity decision |
| 1.18-rc | 2026-11-23 | #66 Part A: §0 rows `dash-qlex` (the LogQL scanner and `StreamLanguage`, the mode stack), `dash-qctx` (the v1 LogQL contexts) and "Editor-worker suggest cache" (the key by language; PromQL supersession, LogQL release by caller interest); §4.4 LogQL v1 lookups (scope as written, variable references left out, minute window, limit 1 000) and whole-token replacement; T09-007 v1 note (the synchronous local slot and the 120 ms remote slot; release when the caret context leaves the key); §5.1 v1 LogQL `shape` and the shared host |
| 1.19-rc | 2026-11-23 | #107: §0 "Editor-worker suggest cache": an in-flight entry is tracked by key apart from the LRU and re-joined by its key; no entry is superseded by another key in any language; §4.4 PromQL v1 (filtering by the text before the caret, whole-token replacement, static items above lookup results, T09-008); T09-007 v1 note (PromQL's local and remote slots; every document or selection change releases the PromQL view's interest; another view's interest keeps a shared request); §7 "Local completions" row: `keyWork` measures the work per key with its document update (≤ 2 ms); remote processing bounded per task |
| 1.20-rc | 2026-11-23 | #66 Part C: §4.6 adds "v1 (#66)": Explore › Logs sends the text as typed to the range and volume routes; row 4 shows the volume and the stream (patterns with SRF-034, M-UI2); row 14 for LogQL draws every metric query as a line in M-UI1, bars for `count_over_time` later |
| 1.21-rc | 2026-11-24 | #67: §4.6 adds "Boards (#67)": a board LogQL panel's Auto draws the stream for a log query and a line for a metric query, Bars the volume by level; the answer's kind decides |
| 1.22-rc | 2026-11-24 | #147: §4.3 (T09-004) note: when the editor chunk fails, every query field is a native text area that runs on Run and the Run keys; a language-only failure shows the alert only; while a field's imports have failed its runs are degraded (PromQL without a language goes to the range route); T09-015 still applies |
| 1.23-rc | 2026-11-27 | #303: §4.6 rate window `w = max(step + S, 4 × S)`, replacing `max(4 × step, step + S, 4 × S)` (T07-003 v1) |
| 1.24-rc | 2026-12-01 | Owner decision: §4.3 (T09-004) size in the board panel editor: 3 lines at least, grows to 40 % of the column, soft-wraps, resizable |
| 1.25-rc | 2026-12-29 | New §4.10, T09-018 and T09-019: the reader for log queries, edits by click and the search box; Satisfies row SRF-081 |
| 1.26-rc | 2026-12-29 | §4.10 the page: a click edits the typed text, Undo and Back, four reads at once; T09-018 fields that share a label's name; T09-019 what `level` stands for, and a slash that begins the box; Undo has its own list; what is typed after Run stays |
| 1.27-rc | 2026-12-30 | §4.9 rewritten: no builder; the lists of the PromQL page are read from the text and edit it. T09-013 withdrawn, new T09-020 and T09-021 |
| 1.28-rc | 2026-12-30 | §4.9 the page: presses, what runs, its reads; Satisfies rows SRF-082 and VL-030 |
| 1.29-rc | 2026-12-30 | §4.9 the page: presses wait for each other and end with their text; units; the order of the table |
| 1.30-rc | 2026-12-30 | §4.9 the page: small charts in the rows and on the tiles |
| 1.31-rc | 2026-12-30 | §4.9: two metrics, a label of another metric, functions as rows with their values and order; the last press counts; which lines a top keeps, in one menu |
| 1.32-rc | 2026-12-31 | §4.9: what the page shows as a panel of a board |
| 1.33-rc | 2026-12-31 | §4.9: several queries, an earlier time beside the present, a line at a limit |
| 1.34-rc | 2026-12-31 | New T09-022: a saved query is the address in named fields |
| 1.35-rc | 2026-12-31 | §4.9: lines without an earlier time are counted among all that are drawn |
| 1.36-rc | 2026-12-31 | New T09-023: the addresses of traces; Satisfies SRF-084 |
| 1.37-rc | 2026-12-31 | New §4.11 and T09-024: a trace query as conditions and back; T09-023 its keys are read |
| 1.38-rc | 2026-12-31 | T09-022: which saved query a step of Undo is of, and which state a change is sent with |
| 1.39-rc | 2026-12-31 | T09-022: a late answer doesn't change a page that has gone on |
| 1.40-rc | 2027-01-01 | T09-022: one's own changes are known after the page is left; when a page counts as left |
| 1.41-rc | 2027-01-01 | T09-023: `split=rows` on the page of one trace |
| 1.42-rc | 2027-01-01 | New T09-025: what the page that finds traces asks, and what a press makes of the query; T09-024 item 7: another value is one of the same type |
| 1.43-rc | 2027-01-01 | New §4.12: the frame of the query pages; Satisfies SRF-093 |
| 1.44-rc | 2027-01-01 | T09-023: `into`, `near` and `outside` of the map |
| 1.45-rc | 2027-01-01 | T09-023: a flat map says that it is, `view=2d` |
| 1.46-rc | 2027-01-01 | New T09-029: text in the lines as rows; T09-016 refers to it |
| 1.47-rc | 2027-01-01 | New T09-027: a log query that counts is read and changed |
| 1.48-rc | 2027-01-01 | New T09-030: the log page opens with the lines of everything |
| 1.49-rc | 2027-01-01 | §4.9: the lists of the PromQL page are read page by page (SRF-091, T07-041) |
| 1.50-rc | 2027-01-01 | T09-029: an empty row is always open; more than three scroll; what is looked for is lit in the lines |
| 1.51-rc | 2027-01-01 | §4.12: the query pages are built as boards are, from the parts of the kit: lists at the left, chart over results, one row of actions with Run |
| 1.52-rc | 2027-01-01 | §4.9: the functions stand over the page and their list behind a button; heads say how far a list is narrowed and of what; long names; the chosen metric whole, without a small chart; only a pressed or filtered label is open |
| 1.53-rc | 2027-01-01 | T09-029: a pattern is lit only if it is a list of texts; on a label's value the browser runs one only as a flat row with two repeats at the most |
| 1.54-rc | 2027-01-01 | T09-029: a pattern is lit only if its shape bounds the browser's work |
| 1.55-rc | 2027-01-01 | T09-022: a trace query is saved too |
| 1.56-rc | 2027-01-01 | T09-029: patterns are lit too, matched by our own matcher in counted steps |
| 1.57-rc | 2027-01-01 | T09-029: the texts are chips, one row is open; what is found out of sight isn't shown a second time. §4.12: the width of the lists, the room of what is asked |
| 1.58-rc | 2027-01-02 | §4.9: many series aren't put together by themselves; the highest show (T07-043) |
| 1.59-rc | 2027-01-02 | §4.9: what has an average |
| 1.60-rc | 2027-01-02 | §4.9: how many series show is chosen in the chart's head (VIZ-153) |
