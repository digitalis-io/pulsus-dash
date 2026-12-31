// unit:log-page steps (T09 §4.10): what Undo and Redo go through.
import { describe, expect, it } from 'vitest';
import { Steps } from './steps';

const ran = (...texts: string[]) => {
  const s = new Steps(texts[0] ?? '');
  for (const t of texts.slice(1)) {
    s.run(t);
    s.arrived(t);
  }
  return s;
};

describe('unit:log-page steps', () => {
  it('goes back and on by one, however the same texts repeat', () => {
    const s = ran('a', 'b', 'a');
    expect([s.undo(), s.undo(), s.undo()]).toEqual(['b', 'a', null]);
    expect([s.redo(), s.redo(), s.redo()]).toEqual(['b', 'a', null]);
  });

  it('a new query ends what could be done again, the same one is none', () => {
    const s = ran('a', 'b', 'c');
    s.undo();
    expect(s.run('b')).toBe(false);
    expect(s.run('d')).toBe(true);
    expect(s.redo()).toBeNull();
    expect(s.undo()).toBe('b');
  });

  it('takes the page’s own runs for its own, also when the address shows only the last', () => {
    const s = ran('a');
    s.run('b');
    s.run('c');
    expect(s.arrived('b')).toBe(false);
    expect(s.now).toBe('c');
    expect(s.arrived('c')).toBe(false);
    s.undo();
    s.undo();
    expect(s.arrived('a')).toBe(false);
    expect([s.now, s.redo()]).toEqual(['a', 'b']);
  });

  it('follows the browser: back and on within the steps, anything else is new', () => {
    const s = ran('a', 'b', 'c');
    expect(s.arrived('b')).toBe(true);
    expect(s.redo()).toBe('c');
    s.arrived('c');
    expect(s.arrived('x')).toBe(true);
    expect(s.undo()).toBe('c');
  });

  it('goes back by several, and a step that was amended is what it became', () => {
    const s = ran('a', 'b', 'c');
    expect(s.undo(2)).toBe('a');
    expect(s.undo(2)).toBeNull();
    s.arrived('a');
    s.amend('a, drawn as it is');
    expect(s.arrived('a, drawn as it is')).toBe(false);
    s.run('d');
    s.arrived('d');
    expect(s.undo()).toBe('a, drawn as it is');
    expect(s.canUndo).toBe(false);
  });

  it('an entry that Back leads to is no run of the page, also when it was one', () => {
    const s = ran('a');
    s.run('b');
    s.run('c');
    // Before anything was drawn.
    expect(s.went('b')).toBe(true);
    expect([s.now, s.canUndo]).toEqual(['b', true]);
    // It is drawn then, or a press after it first.
    s.run('d');
    expect(s.arrived('b')).toBe(false);
    expect(s.now).toBe('d');
    expect(s.arrived('d')).toBe(false);
    expect([s.undo(), s.undo()]).toEqual(['b', 'a']);
  });

  it('Back after a press and Undo goes to the query of the press', () => {
    const s = ran('a');
    s.run('b');
    s.undo();
    expect(s.went('b')).toBe(true);
    expect([s.now, s.undo()]).toEqual(['b', 'a']);
    expect(ran('a', 'b').went('b')).toBe(false);
  });
});
