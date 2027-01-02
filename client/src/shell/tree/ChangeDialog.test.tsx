/** `unit:change-dialog`: who has the focus while a change is sent and once it was refused, and how often its question is read. */
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, expect, describe, it, vi } from 'vitest';
import { Select } from '../../kit/Select';
import { TextField } from '../../kit/TextField';
import { ChangeDialog, Failure } from './ChangeDialog';

interface Said {
  readonly name?: string;
  readonly folder?: string;
  readonly text?: string;
  readonly question?: string;
  /** What it shows is read anew. */
  readonly isLoading?: boolean;
}

/** A dialog whose answers come when the test says so. */
function open(first: Said = {}) {
  let refuse: (next: Said) => void = () => undefined;
  let say: (next: Said) => void = () => undefined;
  const onClose = vi.fn();
  function Dialog() {
    const [said, setSaid] = useState(first);
    say = setSaid;
    return (
      <ChangeDialog
        title="Change"
        icon="plus"
        primary={said.question === undefined ? 'Save' : 'Save all the same'}
        question={said.question ?? null}
        isLoading={said.isLoading ?? false}
        send={() =>
          new Promise((_done, fail) => {
            refuse = (next) => {
              setSaid(next);
              fail(new Error('refused'));
            };
          })
        }
        onSent={() => undefined}
        onClose={onClose}
      >
        <TextField label="Name" error={said.name ?? null} defaultValue="A" />
        <Select
          label="Folder"
          value="a"
          options={[{ id: 'a', label: 'Shop' }]}
          onChange={() => undefined}
          error={said.folder ?? null}
        />
        <Failure text={said.text ?? ''} />
      </ChangeDialog>
    );
  }
  render(<Dialog />);
  return {
    user: userEvent.setup(),
    onClose,
    say: (next: Said) => {
      act(() => {
        say(next);
      });
    },
    /** The server takes longer than the frame after which a dialog looks for a lost focus. */
    refuse: async (next: Said) => {
      await frames();
      // eslint-disable-next-line @typescript-eslint/require-await -- what is refused is known a moment later
      await act(async () => {
        refuse(next);
      });
      await frames();
    },
  };
}
const frames = () =>
  act(async () => {
    for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
  });
const button = (name: string) => screen.findByRole('button', { name });
const enabled = async (name: string) => {
  await expect.poll(async () => (await button(name)).hasAttribute('disabled')).toBe(false);
  return button(name);
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('unit:change-dialog', () => {
  it('is as high as it was at the press while it is sent and what it shows is read anew', async () => {
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(300);
    const { user, refuse, say } = open();
    const form = (await button('Save')).closest('form');
    expect(form?.style.minHeight).toBe('');
    await user.click(await button('Save'));
    expect(form?.style.minHeight).toBe('300px');
    await refuse({ question: 'Ben saved it.', isLoading: true });
    expect(form?.style.minHeight).toBe('300px');
    say({ question: 'Ben saved it.' });
    expect(form?.style.minHeight).toBe('');
  });

  it('the second click of a double click, beside what has become lower, closes nothing', async () => {
    const { user, refuse, onClose } = open();
    await user.click(await button('Save'));
    const ground = document.querySelector('[data-modal-scrim]');
    if (ground === null) throw new Error('no ground');
    await refuse({ question: 'Others will see it.' });
    await user.click(ground);
    await enabled('Save all the same');
    await frames();
    expect(onClose).not.toHaveBeenCalled();
    await user.click(ground);
    await expect.poll(() => onClose.mock.calls.length).toBe(1);
  });

  it('the pressed button keeps the focus while it is sent, and sends nothing twice', async () => {
    const { user } = open();
    const save = await button('Save');
    await user.click(save);
    await frames();
    expect(save).toHaveFocus();
    expect(save).toHaveAttribute('aria-disabled', 'true');
    expect(document.querySelector('[data-live-announcer]')?.textContent ?? '').toBe('');
    expect(document.querySelector('[data-live-announcer] [aria-labelledby]')).toBeNull();
    await user.keyboard('{Enter}');
    expect(save).toHaveFocus();
  });

  it.each<[string, Said, () => HTMLElement]>([
    ['its field', { name: 'taken' }, () => screen.getByRole('textbox', { name: 'Name' })],
    ['its choice', { folder: 'gone' }, () => screen.getByRole('button', { name: /Folder/ })],
    ['what is said, if it is about no field', { text: 'Failed' }, () => screen.getByText('Failed')],
    ['the dialog, if nothing is said', {}, () => screen.getByRole('dialog')],
  ])('a refusal gives the focus to %s', async (_, said, where) => {
    const { user, refuse } = open();
    await user.click(await button('Save'));
    await refuse(said);
    expect(where()).toHaveFocus();
  });

  it('what is said is read once: by the focus, or as news when something else has that', async () => {
    const { user, refuse } = open();
    await user.click(await button('Save'));
    await refuse({ text: 'Failed' });
    const said = screen.getByText('Failed');
    expect(said).toHaveFocus();
    expect(said).not.toHaveRole('alert');
    expect(said).toHaveAttribute('aria-live', 'off');
    expect(said).toHaveAccessibleName('Failed');
    await user.click(screen.getByRole('textbox', { name: 'Name' }));
    await user.keyboard('{Enter}');
    await refuse({ text: 'Failed again' });
    expect(screen.getByRole('alert')).toHaveTextContent('Failed again');
    expect(screen.getByRole('alert')).not.toHaveAttribute('aria-live');
  });

  it('who goes into a field while it is sent hears of the refusal there, and who goes on from there gets it', async () => {
    const { user, refuse } = open();
    const name = await screen.findByRole('textbox', { name: 'Name' });
    await user.click(await button('Save'));
    await user.click(name);
    await refuse({ text: 'Failed' });
    expect(name).toHaveFocus();
    expect(screen.getByRole('alert')).toHaveTextContent('Failed');
    expect(screen.getByRole('alert')).not.toHaveAttribute('aria-live');
    await user.keyboard('{Enter}');
    act(() => {
      screen.getByRole('button', { name: 'Cancel' }).focus();
    });
    await refuse({ text: 'Failed again' });
    expect(screen.getByText('Failed again')).toHaveFocus();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('who sent it by Enter stays in the field, unless another one is refused', async () => {
    const { user, refuse } = open();
    const name = await screen.findByRole('textbox', { name: 'Name' });
    await user.click(name);
    await user.keyboard('{Enter}');
    await refuse({ text: 'Failed' });
    expect(name).toHaveFocus();
    await user.keyboard('{Enter}');
    await refuse({ folder: 'gone' });
    expect(screen.getByRole('button', { name: /Folder/ })).toHaveFocus();
  });

  it('a question is read once: by the focus that it gets, and not again when it is answered', async () => {
    const { user, refuse } = open();
    await user.click(await button('Save'));
    await refuse({ question: 'Others will see it.' });
    const line = screen.getByText('Others will see it.').parentElement;
    expect(line).toHaveFocus();
    expect(line).toHaveAccessibleName('Others will see it.');
    // Nor by being new in a place whose news are read.
    expect(line).toHaveAttribute('aria-live', 'off');
    const got: EventTarget[] = [];
    line?.addEventListener('focus', () => got.push(line));
    await user.click(await enabled('Save all the same'));
    await frames();
    expect(await button('Save all the same')).toHaveFocus();
    await refuse({ question: 'Others will see it.', text: 'Failed' });
    expect(screen.getByText('Failed')).toHaveFocus();
    expect(got).toEqual([]);
  });

  it('one that was there from the start is read as news, as nothing gives it the focus', async () => {
    open({ question: 'Others will see it.' });
    const line = (await screen.findByText('Others will see it.')).parentElement;
    expect(line).toHaveRole('status');
    expect(line).not.toHaveAttribute('aria-live');
  });
});
