import '@testing-library/jest-dom/vitest';
import { cleanup, configure } from '@testing-library/react';
import { afterEach, beforeEach, vi } from 'vitest';

/** How long a wait for something to happen may take, ms. */
const WAIT_MS = 15_000;

// Rendering the whole app in jsdom is slow when test files run in parallel. The board tests mount
// whole pages, and under host load their first `findBy*` has taken more than 5 s (#590), so the
// wait is 15 s; the `dom` project's `testTimeout` (20 s, vitest.config.ts) stays above it.
configure({ asyncUtilTimeout: WAIT_MS });

// `vi.waitFor` has its own default of 1 s, which the first use of a module loaded on demand (an
// editor language, a chunk) can pass on a busy host (#774): the same wait for both.
const viWaitFor = vi.waitFor.bind(vi);
vi.waitFor = (f, o) =>
  viWaitFor(f, typeof o === 'number' ? { timeout: o } : { timeout: WAIT_MS, ...o });

// jsdom has no layout, so nothing to scroll.
Element.prototype.scrollIntoView = () => undefined;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  document.documentElement.dataset['theme'] = 'dark';
});

afterEach(() => {
  cleanup();
});
