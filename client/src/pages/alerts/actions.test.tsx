/** The row over each page of alerts (T08 §4.7): the quiet actions first, then the blue one, at its end. */
import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { renderApp } from '../../test/renderApp';

beforeEach(installResizeObserver);
afterEach(cleanup);

it.each([
  // … and the word that it says for a moment, unseen until then.
  ['history', ['Share viewCopied']],
  ['rules', ['Import', 'Export', 'New rule']],
  ['silences', ['New silence']],
  ['routing', ['Import', 'Export', 'Add route']],
  ['contact-points', ['Add contact point']],
  ['contact-points/ops-webhook', ['Delete', 'Save']],
])('%s', async (page, expected) => {
  renderApp(`/t/demo/alerts/${page}`);
  await waitFor(() => {
    const row = document.querySelector('main [data-bar-actions]');
    const names = [...(row?.querySelectorAll('a, button') ?? [])].map((b) =>
      [...b.childNodes]
        .filter((n) => !(n instanceof HTMLElement && n.getAttribute('aria-hidden') === 'true'))
        .map((n) => n.textContent)
        .join(''),
    );
    expect(names).toEqual(expected);
  });
});
