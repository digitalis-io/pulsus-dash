/**
 * Stands in for `commonmark`'s HTML and XML renderers in a build (#810, `config/slimPackages.ts`).
 * The app walks the parsed tree itself (`security/sanitise/markdown.tsx`) and never makes HTML text;
 * if anything did, the failure is loud and no markup is made.
 */
export default function Unused(): never {
  throw new Error("commonmark's renderers are not in this build");
}
