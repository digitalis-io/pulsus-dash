/**
 * Stands in for `react-resizable`'s `ResizableBox` in a build (#810, `config/slimPackages.ts`): the
 * board grid uses `Resizable` alone.
 */
export default function Unused(): never {
  throw new Error("react-resizable's ResizableBox is not in this build");
}
