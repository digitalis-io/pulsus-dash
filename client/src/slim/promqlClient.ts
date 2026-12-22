/**
 * Stands in for the HTTP clients of `@prometheus-io/codemirror-promql` in a build (#777,
 * `config/slimPackages.ts`). The app always passes its own client (`editor/lang/promql/promClient.ts`),
 * so the package never makes one; if it did, the failure is loud and no request leaves the page.
 */
function Unused(): never {
  throw new Error("codemirror-promql's HTTP client is not in this build");
}
export { Unused as CachedPrometheusClient, Unused as HTTPPrometheusClient };
