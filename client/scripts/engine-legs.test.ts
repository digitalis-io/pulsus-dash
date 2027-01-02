/** `unit:engine-legs` (T05-002): what a run of the engine suite says at its end. */
import { describe, expect, it, vi } from 'vitest';
import type { TestCase, TestResult } from '@playwright/test/reporter';
import EngineLegsReporter from '../e2e/engineLegsReporter.ts';
import { REAL_ADAPTER, REPORT_ONLY } from '../e2e/engineLegs.ts';

const ended = (r: EngineLegsReporter, id: string, status: string, ...types: string[]) => {
  r.onTestEnd(
    { id } as TestCase,
    { status, annotations: types.map((type) => ({ type })) } as unknown as TestResult,
  );
};
const said = (r: EngineLegsReporter): string => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  r.onEnd();
  const line = String(log.mock.calls[0]?.[0]);
  log.mockRestore();
  return line;
};

describe('unit:engine-legs', () => {
  it('counts what failed inside apart from what really passed', () => {
    const r = new EngineLegsReporter();
    ended(r, 'a', 'passed');
    ended(r, 'b', 'passed', 'samples', REPORT_ONLY);
    ended(r, 'c', 'passed', REPORT_ONLY);
    ended(r, 'd', 'failed');
    ended(r, 'e', 'skipped');
    expect(said(r)).toBe(
      'engine e2e: 3 passed, but 2 of them failed inside, reported only: 1 really passed',
    );
  });

  it('says so when there is none, and counts a test that ran again once', () => {
    const r = new EngineLegsReporter();
    ended(r, 'a', 'passed', REPORT_ONLY);
    ended(r, 'a', 'passed');
    expect(said(r)).toBe('engine e2e: 1 passed, none of them failed inside');
  });

  it('takes no adapter on the CPU for a real one', () => {
    const real = (name: string) => REAL_ADAPTER.test(name);
    expect(['amd | rdna-2', 'nvidia', 'Intel(R) Graphics'].map(real)).toEqual([true, true, true]);
    expect(['', 'google | swiftshader', 'llvmpipe (LLVM 20)'].map(real)).toEqual([
      false,
      false,
      false,
    ]);
  });
});
