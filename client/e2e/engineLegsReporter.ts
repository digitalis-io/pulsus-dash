/**
 * Says at the head of an engine e2e run whether the WebGPU leg is report-only (`engine-legs.json`,
 * plan #68 C1 §5.1), with its reason, and at its end, of every run, how many of the tests that
 * passed failed inside and were reported only: Playwright counts those as passed.
 */
import type { Reporter, TestCase, TestResult } from '@playwright/test/reporter';
import { LEGS, REPORT_ONLY, webgpuReportOnly } from './engineLegs.ts';

/** The last line of a run. */
export function summary(passed: number, inside: number): string {
  const all = `engine e2e: ${String(passed)} passed`;
  return inside === 0
    ? `${all}, none of them failed inside`
    : `${all}, but ${String(inside)} of them failed inside, reported only: ${String(passed - inside)} really passed`;
}

export default class EngineLegsReporter implements Reporter {
  private readonly last = new Map<string, { isPassed: boolean; isInside: boolean }>();

  onBegin(): void {
    if (webgpuReportOnly()) console.log(`WebGPU leg report-only: ${LEGS.reason ?? 'no reason'}`);
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    this.last.set(test.id, {
      isPassed: result.status === 'passed',
      isInside: result.annotations.some((a) => a.type === REPORT_ONLY),
    });
  }

  onEnd(): void {
    const passed = [...this.last.values()].filter((x) => x.isPassed);
    console.log(summary(passed.length, passed.filter((x) => x.isInside).length));
  }

  printsToStdio(): boolean {
    return false;
  }
}
