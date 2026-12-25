/**
 * unit:unsaved (#769): the views that hold unsaved changes. While there is one, the browser asks before
 * a reload or a closed tab, and `useAnyUnsaved` says so anywhere on the page.
 */
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useAnyUnsaved, useUnsaved } from './unsaved';

function Editor({ dirty }: { dirty: boolean }) {
  useUnsaved(dirty);
  return null;
}
function Header() {
  return <p>{useAnyUnsaved() ? 'unsaved' : 'saved'}</p>;
}
function Page({ first, second }: { first: boolean; second: boolean | null }) {
  return (
    <>
      <Header />
      <Editor dirty={first} />
      {second !== null && <Editor dirty={second} />}
    </>
  );
}
/** Whether the browser would ask. */
const asks = (): boolean => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

describe('unit:unsaved', () => {
  it('is said and asked while any view has unsaved changes, and no longer', () => {
    const v = render(<Page first={false} second={null} />);
    expect(screen.getByText('saved')).toBeInTheDocument();
    expect(asks()).toBe(false);
    v.rerender(<Page first second />);
    expect(screen.getByText('unsaved')).toBeInTheDocument();
    expect(asks()).toBe(true);
    // One is saved, the other stays.
    v.rerender(<Page first={false} second />);
    expect(screen.getByText('unsaved')).toBeInTheDocument();
    expect(asks()).toBe(true);
    // The other is closed.
    v.rerender(<Page first={false} second={null} />);
    expect(screen.getByText('saved')).toBeInTheDocument();
    expect(asks()).toBe(false);
  });
});
