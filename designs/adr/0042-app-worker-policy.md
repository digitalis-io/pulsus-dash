# ADR-0042: Application workers start through one `pulsus-app-workers` Trusted Types policy outside the engine, admitting a build-checked allowlist; amends 0026 and 0033

| | |
|---|---|
| **Status** | Proposed (Accepted on merge of the design PR "design: app workers under the Trusted Types CSP") |
| **Amends** | [ADR-0026](0026-engine-csp-and-worker-policy.md) decision 2 and its CSP string (one more policy name; `createPolicy` in one more module), and [ADR-0033](0033-st-render-worker-script.md) §Consequences, last item (a future worker joins `pulsus-engine` only if it is an engine worker). `pulsus-engine`, its three URLs, exact-URL matching, `worker-src 'self'` and every other directive are unchanged |
| **Source** | The table view worker (#443) cannot start under the production CSP; the histogram worker (#208) has the same defect |
| **See** | [T18](../technical/T18-security.md) T18-002, T18-005, T18-006, T18-007; [T03](../technical/T03-browser-runtime.md) T03-001, T03-026; [T05](../technical/T05-testing-and-performance.md) §7.1 (`e2e:csp-violations`, `unit:app-worker-policy`, `ci:worker-allowlist`, `unit:worker-sink-lint`); [ADR-0016](0016-asset-integrity-verified-by-bff.md) |

## Context

The production CSP has `require-trusted-types-for 'script'` and names two policies,
`pulsus-sanitised` and `pulsus-engine` (T18-005). `new Worker(url)` is a Trusted Types sink, and
there is no default policy, so a string or `URL` argument throws a `TypeError`. The only policy
that may create a `TrustedScriptURL` is `pulsus-engine`, created in
`client/src/engine/wasm/workers.ts`; it admits exactly the render, pool and ST render worker
scripts of the build (ADR-0033 decision 1).

Two application workers exist outside the engine:

| Worker | Constructed in | Today under the production CSP |
|---|---|---|
| table view (`client/src/vis/table/table.worker.ts`, #443) | `client/src/vis/table/viewClient.ts`, `new Worker(new URL('./table.worker.ts', import.meta.url), {type: 'module'})` | the sink throws; a table above 2 000 rows sorts on the main thread, 43 to 81 ms against the 50 ms worker budget of T22 §4.7.10 (`bench:table-dom`) |
| histogram (`client/src/vis/transforms/histogram.worker.ts`, #208) | `client/src/vis/transforms/histogramClient.ts`, the same pattern | the sink throws; the T21-016 off-main-thread path is lost (PRF-005) |

ADR-0033 says a future worker is added to `pulsus-engine`'s list in `workers.ts`. That cannot be done
for these workers without breaking T03-001: the engine adapter (`client/src/engine/wasm/`) imports
only `../api`, its own modules and the generated glue, and ESLint enforces it. Listing
`../../vis/table/table.worker.ts?worker&url` there is an import of an application module. Both
workers also build today with the engine's output names (`assets/dash-engine-*`, `vite.config.ts`
`worker.rolldownOptions`), so they are counted in the engine's `ci:bundle-size` rows.

## Decision

1. **One application worker policy, outside the engine.** A third named policy,
   `pulsus-app-workers`, is created once per page, only in `client/src/workers/policy.ts`. It has
   only `createScriptURL(u)`, which returns `u` only when `u`, resolved against the page, is
   exactly one URL of the application worker allowlist; otherwise it throws a `TypeError`. Refused
   values include another path or name, another origin or port, a query or fragment added to a
   listed URL, `blob:`, `data:`, `javascript:`, and the engine's three worker URLs. It has no
   `createHTML` or `createScript`. The module creates the policy when it is first evaluated, and
   the app entry (`client/src/main.tsx`) imports it before any lazy chunk loads. The name is
   therefore taken before any lazy chunk or later script runs, and a second `createPolicy('pulsus-app-workers')`
   fails because the CSP does not have `'allow-duplicates'`.
2. **The allowlist is a build-resolved module.** `client/src/workers/urls.ts` holds one
   `?worker&url` re-export per application worker and nothing else. Vite resolves each one at build
   time to the hashed, same-origin worker entry of that build, and a missing worker fails the build.
   Callers spawn workers by name (`spawnAppWorker('table')`), never by URL. A new application worker
   is one line in `urls.ts` plus its name in `AppWorkerName`. It needs no CSP change and no new
   ADR.
3. **Every worker of the build is on exactly one list.** `ci:worker-allowlist` reads the release
   build's module graph (`dash-module-ids`) and fails unless the worker bundle entries are exactly
   the union of the engine list (`client/src/engine/wasm/workerUrls.ts`) and the application list,
   with the two lists disjoint. It also fails if any `client/src/**/*.worker.ts` is on neither list.
   The ESLint rule `security/worker-sink` allows `new Worker` only in `engine/wasm/workers.ts` and
   `workers/policy.ts`, and `?worker` or `?worker&url` imports only in the two URL modules. It bans
   `new Worker(new URL(…, import.meta.url))`, `new SharedWorker`,
   `navigator.serviceWorker.register` and `importScripts` everywhere in `client/src/`.
   `createPolicy` is allowed only in the policy modules of T18-005.
4. **The policies stay independent.** `client/src/workers/` imports nothing from
   `client/src/engine/`, and the engine adapter imports nothing from `client/src/workers/`. Neither
   policy admits the other's URLs. T03-001 is unchanged, with no exception.
5. **CSP.** Only the Trusted Types directive changes:

   ```
   default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data: blob:;
   font-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none';
   form-action 'self'; object-src 'none'; frame-ancestors 'none'; require-trusted-types-for 'script';
   trusted-types pulsus-sanitised pulsus-engine pulsus-app-workers; report-to csp
   ```

   `client/config/headers.ts` (`CSP`) and `server/internal/gateway/assets.go` (`documentCSP`) stay
   byte-identical to it.
6. **Application workers are application assets.** Their bundles are named
   `assets/app-[name]-[hash].js`, not `dash-engine-*`, and are counted in the "all client assets
   except the engine" budget (ADR-0014 §8). Like every worker, they are same-origin, content-hashed
   and verified by the BFF against the signed manifest before it serves them (T18-006, T18-007,
   ADR-0016). They are never served from the CDN.

7. **No silent fallback.** An application worker's client runs on the main thread only for
   inputs within its main-thread limit (2 000 rows for the table, T22 §4.7.2). If a worker fails to
   start or errors, the run fails with the client's worker error (T03-026). It does not quietly run
   on the main thread, so a refused worker cannot hide a broken CSP.

## Consequences

- A table above 2 000 rows sorts and filters in its worker under the production headers. The
  `bench:table-dom` worker sort (≤ 50 ms at 10 000 rows) is measured on the worker path, not the
  main-thread fallback. The histogram worker regains the T21-016 path.
- `e2e:csp-violations` gains an application-worker leg (T05 §7.1). The table worker starts under
  the production headers with no CSP or Trusted Types violation. A page script cannot create a
  second `pulsus-app-workers` policy, and it cannot start a worker from a string URL, a `blob:` URL
  or a listed URL with a query.
- `unit:app-worker-policy`, `ci:worker-allowlist` and `unit:worker-sink-lint` are new gates.
  `unit:worker-policy` (`pulsus-engine`) keeps its cases and adds one: it refuses the application
  worker URLs.
- Supply-chain integrity is unchanged. The policy admits only URLs that Vite resolved in a build
  that the BFF verified at start-up against the signed manifest. A tampered worker file stops the
  BFF before it serves anything (ADR-0016 decision 2). `worker-src 'self'` still refuses
  cross-origin scripts, even if a policy were bypassed.
- The CSP grows by one policy name. It grows no further for later application workers, because
  they join the allowlist instead.
- Future engine workers (ADR-0033's Part D data worker) still join `pulsus-engine` in
  `engine/wasm/workers.ts`. A worker whose module lives under `client/src/engine/wasm/` is an
  engine worker; every other worker is an application worker.
- The third-party WASM module workers of T18 §4.4 (M-UI6+) are not covered. They run untrusted code
  and need their own decision.

## Alternatives considered

| Alternative | Why not |
|---|---|
| A narrow T03-001 exception: `engine/wasm/workerUrls.ts` imports the application workers' URLs and `pulsus-engine` admits them | It widens the policy that guards the engine's shared-memory workers to every application feature. It couples the engine adapter and its `dash-engine-*` chunks and bundle-size rows to application churn. It breaks ADR-0033's exact-three-URL tests and weakens the one machine-checked engine boundary. Every new worker would edit the engine |
| Application code imports the engine's `scriptUrl` | The same widening of `pulsus-engine`. The allowlist still has to live in the engine folder, which is the import T03-001 forbids |
| One named policy per application worker | The CSP changes and an ADR is needed for every worker, with no gain in safety over one exact-URL allowlist |
| A default Trusted Types policy | Forbidden by T18-005: it would admit any string at every sink |
| `blob:` worker URLs | `worker-src 'self'` refuses them, and they would bypass the signed-manifest check |
| Leave the workers broken and keep the main-thread fallback | It misses T22 §4.7.10 and PRF-005 |

## Review responses
