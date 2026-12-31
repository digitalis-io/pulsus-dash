/**
 * The keyboard script's silences (ALR-077, ALR-078; L36, K9): an alert is silenced from its row and the silence ended, and one that
 * repeats is planned with the week, without a pointer; then every control of the list, the two forms and what they open.
 */
import { expect, test } from '@playwright/test';
import type { Script } from './keyboardScript.ts';
import { seedSilences } from './silenceSeeds.ts';

const HISTORY = '/t/demo/alerts/history?from=now-6h&to=now&refresh=off';
const LIST = '/t/demo/alerts/silences';

/** `chrome`: the header and the menu of a page, as K1 operates them on the others (L20). */
export async function silenceLoop(
  s: Script,
  chrome: (s: Script, url: string) => Promise<void>,
): Promise<void> {
  const { page, h } = s;
  const { press, type } = h;
  const said = page.locator('[data-silence-said]');
  const count = page.locator('[data-muted-count]');

  const row = page.locator('[data-event]').first();
  /** From the row of an alert, by its reason and Enter. */
  const silence = async (): Promise<void> => {
    while (!(await row.evaluate((e) => e === document.activeElement))) await press('Tab');
    await press('ArrowRight');
    await press('Enter');
    const form = page.getByRole('dialog', { name: /^Silence: / });
    await expect(count).toHaveText('1');
    await s.focus('textbox "Reason"');
    await type('Disk is being swapped');
    await press('Enter');
    await expect(form).toHaveCount(0);
  };

  /** A day chosen in a month: to the months beside it, then a day by Enter. */
  const pick = async (name: string): Promise<void> => {
    await s.on(`button "${name}"`);
    const month = page.getByRole('dialog', { name });
    await expect(month).toBeVisible();
    for (let i = 0; i < 4; i++) {
      const step = (await h.pendingHere()).find((k) => k.startsWith('button "Month '));
      if (step === undefined) break;
      await s.on(step);
    }
    await s.focus(/^grid /);
    await press('Enter');
    await expect(month).toHaveCount(0);
  };
  const weekly = async (): Promise<void> => {
    await s.focus('radio "Never"');
    await press('ArrowRight');
    await press('ArrowRight');
    await press('Space');
  };

  await test.step('L36 Silence an alert, and end it', async () => {
    await s.goto(HISTORY);
    await expect(row).toBeVisible();
    await silence();
    await expect(said).toContainText('1 alert silenced until 14:03.');
    // The focus is back in the row that it came from.
    await expect(row.getByRole('button', { name: /^Silence / })).toBeFocused();
    await s.on('button "Undo"');
    await expect(said).toContainText('Ended. The alert it muted is told now');
    await s.on('button "Close this message"');
    await expect(said).toHaveCount(0);
    await silence();
    await s.on('link "1 silence now"', 'Enter', { back: true });
    await expect.poll(() => s.path()).toBe(LIST);
    await s.on('button "End now: Disk is being swapped"');
    await expect(said).toContainText('Ended. The alert it muted is told now');
    await s.on('button "Make again"');
    await expect.poll(() => s.path()).toBe(`${LIST}/new`);
    await s.goto(LIST);
    await expect(page.getByText(/^Nothing is muted\./)).toBeVisible();
  });

  await test.step('L36 Plan every Saturday with the week', async () => {
    await s.goto(LIST);
    await s.on('link "New silence"');
    await expect.poll(() => s.path()).toBe(`${LIST}/new`);
    await s.ready();
    await expect(page.getByRole('checkbox', { name: 'orders, 1 alert now' })).toBeAttached();
    await s.on('checkbox "orders, 1 alert now"', 'Space');
    await expect(count).toHaveText('1');
    await weekly();
    const block = page.getByRole('slider');
    await s.focus(/^slider "Silence\./);
    await press('ArrowRight');
    await press('ArrowRight');
    await press('Shift+ArrowDown');
    await expect(block).toHaveAttribute('aria-valuetext', 'Sat 21 Nov 13:30 to 14:45');
    await s.focus('textbox "Reason"');
    await type('Weekly patching');
    await s.on('button "<silence>"');
    await expect.poll(() => s.path()).toBe(LIST);
    await expect(page.getByText('Every Saturday')).toBeVisible();
    await s.on('button "Undo"');
    await expect(said).toContainText('Cancelled.');
    await s.on('button "Close this message"');
  });

  await test.step('L36 Every control', async () => {
    await seedSilences(page);
    await s.goto(`${LIST}/new`);
    await expect(page.getByRole('checkbox', { name: 'orders, 1 alert now' })).toBeAttached();
    await pick('Start day');
    await pick('End day');
    await weekly();
    await pick('Last day');
    await s.on('checkbox "orders, 1 alert now"', 'Space');
    await s.on('button "Remove service"');
    await s.goto(`${LIST}/patch`);
    await pick('Start day');
    await pick('Last day');
    await s.on('button "Remove host"');
    // An hour more from the header of any page.
    await s.goto(HISTORY);
    await s.on('button "+1 hour: Disk is being replaced"');
    await expect(said).toContainText('Silenced until 14:11.');
    await s.drain('silences', () => s.goto(LIST));
    await s.drain('a silence', () => s.goto(`${LIST}/patch`));
    await s.drain('new silence', () => s.goto(`${LIST}/new`));
    for (const url of [LIST, `${LIST}/new`, `${LIST}/patch`]) await chrome(s, url);
    // The dialog, from the page of an alert, whose other controls K1 drains.
    const quick = page.locator('[data-quick-silence]');
    await s.goto(HISTORY);
    await press('Tab');
    const link = page.locator('[data-event] a').first();
    const event = (await link.getAttribute('href')) ?? '';
    const open = async (): Promise<void> => {
      await s.goto(`${event}?from=now-1h&to=now&refresh=off`);
      await s.on('button "Silence"');
      await expect(count).toBeVisible();
    };
    await open();
    await s.on(/^button "Another time/);
    await pick('Start day');
    await pick('End day');
    await weekly();
    await pick('Last day');
    await s.drain('quick silence', open, 1, undefined, quick);
    await s.drain(
      'quick silence, weekly',
      async () => {
        await open();
        await s.on(/^button "Another time/);
        await weekly();
      },
      1,
      undefined,
      quick,
    );
  });
}
