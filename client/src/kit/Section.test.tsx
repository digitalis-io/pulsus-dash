import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { Section } from './Section';

afterEach(cleanup);

it('what says nothing now takes no room, but is there to be heard when it does', () => {
  const at = (isQuiet: boolean, isFolded: boolean) => (
    <Section
      hue={1}
      title="Slack"
      isFolded={isFolded}
      onToggle={() => undefined}
      isQuiet={isQuiet}
      always={<div role="status">{isQuiet ? '' : 'Sending…'}</div>}
    >
      <p>Its fields</p>
    </Section>
  );
  const { rerender, container } = render(at(true, true));
  const said = screen.getByRole('status');
  const section = container.querySelector('section');
  expect(section).toHaveAttribute('data-collapsed');
  expect(screen.queryByText('Its fields')).toBeNull();
  rerender(at(false, true));
  expect(screen.getByRole('status')).toBe(said);
  expect(section).not.toHaveAttribute('data-collapsed');
  rerender(at(true, false));
  expect(screen.getByRole('status')).toBe(said);
  expect(screen.getByText('Its fields')).toBeInTheDocument();
});

it('a folded one shows what is always seen of it, and nothing else', () => {
  const { rerender, container } = render(
    <Section hue={1} title="Slack" isFolded onToggle={() => undefined} always={<p>No answer</p>}>
      <p>Its fields</p>
    </Section>,
  );
  const section = container.querySelector('section');
  const toggle = screen.getByRole('button', { name: 'Slack' });
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(screen.getByText('No answer')).toBeInTheDocument();
  expect(screen.queryByText('Its fields')).toBeNull();
  // It isn't its head alone, which has round corners below.
  expect(section).not.toHaveAttribute('data-collapsed');
  expect(section).toHaveAttribute('data-folded');

  rerender(
    <Section hue={1} title="Slack" isFolded onToggle={() => undefined} always={false}>
      <p>Its fields</p>
    </Section>,
  );
  expect(section).toHaveAttribute('data-collapsed');
  expect(screen.queryByText('Its fields')).toBeNull();

  rerender(
    <Section hue={1} title="Slack" onToggle={() => undefined} always={<p>No answer</p>}>
      <p>Its fields</p>
    </Section>,
  );
  expect(screen.getByText('No answer')).toBeInTheDocument();
  expect(screen.getByText('Its fields')).toBeInTheDocument();
});
