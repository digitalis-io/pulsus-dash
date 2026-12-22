/**
 * Stands in for the linter of `@prometheus-io/codemirror-promql` in a build (#777,
 * `config/slimPackages.ts`). The app turns it off (T09-003, `editor/lang/promql/extensions.ts`), but
 * the package makes a strategy before it can be told, so this one is made and never run.
 */
export const newLintStrategy = (): object => ({});

export function promQLLinter(): never {
  throw new Error("codemirror-promql's linter is not in this build");
}
