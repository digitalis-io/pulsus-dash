import '@testing-library/jest-dom/vitest';
import { cleanup, configure } from '@testing-library/react';
import { afterEach, beforeEach } from 'vitest';

// Rendering the whole app in jsdom is slow when test files run in parallel. The board tests mount
// whole pages, and under host load their first `findBy*` has taken more than 5 s (#590), so the
// wait is 15 s; the `dom` project's `testTimeout` (20 s, vitest.config.ts) stays above it.
configure({ asyncUtilTimeout: 15_000 });

beforeEach(() => {
  localStorage.clear();
  document.documentElement.dataset['theme'] = 'dark';
});

afterEach(() => {
  cleanup();
});
