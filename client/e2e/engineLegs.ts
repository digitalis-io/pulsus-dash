/** Which of the engine suite's legs count (plan #68 C1 §5.1): without the client's code, for what runs beside the specs. */
import { existsSync, readFileSync } from 'node:fs';

/** An adapter that isn't the CPU: for the projects on the machine's own GPU. */
export const REAL_ADAPTER = /^(?!.*(?:swiftshader|llvmpipe)).+/is;

/**
 * `engine-legs.json` (plan #68 C1 §5.1): present only when Dawn's SwiftShader cannot render in the
 * image; failures inside `leg()` in the `swiftshader` project are
 * then printed, with its reason. What is held by `expect.soft` (`golden:engine-line`) and `probe-webgpu` fail all the same.
 */
export const LEGS: { readonly webgpu?: string; readonly reason?: string } = (() => {
  const p = new URL('engine-legs.json', import.meta.url);
  return existsSync(p)
    ? (JSON.parse(readFileSync(p, 'utf8')) as { webgpu?: string; reason?: string })
    : {};
})();

/** The annotation of a test that failed inside and was reported only. */
export const REPORT_ONLY = 'report-only';

/** The WebGPU leg is report-only (`engine-legs.json`). */
export function webgpuReportOnly(): boolean {
  return LEGS.webgpu === 'report';
}
