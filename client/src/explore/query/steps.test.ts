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

// unit:query-steps (T09-022): which saved query each step is of. Else a change of B could be written over A.
describe('unit:query-steps the names', () => {
  const A = { uid: 'a', etag: '5' };
  const B = { uid: 'b', etag: '7' };
  /** A was opened, then B over it. */
  const both = (a = 'qa', b = 'qb') => {
    const s = new Steps(a, A);
    expect(s.arrived(b, B)).toBe(a !== b);
    return s;
  };
  const uid = (s: Steps) => s.name?.uid ?? null;

  it('an edit and a run keep the name', () => {
    const s = new Steps('qa', A);
    s.run('edited');
    s.amend('edited, drawn as it is');
    expect([s.now, s.name]).toEqual(['edited, drawn as it is', A]);
  });

  it('Undo over an opening brings the name before it, Redo the later one', () => {
    const s = both();
    s.run('qb, edited');
    expect([s.undo(), uid(s)]).toEqual(['qb', 'b']);
    expect([s.undo(), uid(s)]).toEqual(['qa', 'a']);
    expect([s.redo(), uid(s)]).toEqual(['qb', 'b']);
    const none = new Steps('typed');
    none.arrived('qb', B);
    expect([none.undo(), uid(none)]).toEqual(['typed', null]);
  });

  it('the same text under two names is two steps', () => {
    const s = both('same', 'same');
    expect(uid(s)).toBe('b');
    expect([s.undo(), uid(s)]).toEqual(['same', 'a']);
    // The address follows: it is the page’s own, though the text says nothing new.
    expect(s.arrived('same', A)).toBe(false);
    expect([s.redo(), uid(s)]).toEqual(['same', 'b']);
  });

  it('opening one whose text the step before has is a step of its own', () => {
    const s = new Steps('same');
    s.run('other');
    s.arrived('other');
    s.arrived('same', A);
    expect([s.undo(), uid(s)]).toEqual(['other', null]);
    expect([s.undo(), uid(s)]).toEqual(['same', null]);
  });

  it('Back and Forward take the name of the address, however equal the texts are', () => {
    const s = both('same', 'same');
    expect(s.went('same', A)).toBe(false);
    expect([uid(s), s.canUndo]).toEqual(['a', false]);
    expect(s.went('same', B)).toBe(false);
    expect([uid(s), s.canUndo]).toEqual(['b', true]);
    // An entry from before × has its name still.
    s.forget('b');
    expect(uid(s)).toBeNull();
    expect(s.went('same', B)).toBe(false);
    expect([uid(s), s.undo(), uid(s)]).toEqual(['b', 'same', 'a']);
  });

  it('Back to a query whose name was taken from its step goes there and brings it', () => {
    const s = new Steps('qa', A);
    s.run('edited');
    s.forget('a');
    expect(s.went('qa', A)).toBe(true);
    expect([s.now, uid(s), s.canUndo]).toEqual(['qa', 'a', false]);
    expect([s.redo(), uid(s)]).toEqual(['edited', null]);
  });

  it('saving as a new one names the present step alone', () => {
    const s = new Steps('qa', A);
    s.run('edited');
    s.arrived('edited', A);
    s.give(B);
    expect(s.arrived('edited', B)).toBe(false);
    expect([s.now, s.name]).toEqual(['edited', B]);
    expect([s.undo(), uid(s)]).toEqual(['qa', 'a']);
  });

  it('Clear is a step without a name, and Undo brings both back', () => {
    const s = new Steps('qa', A);
    expect(s.run('', null)).toBe(true);
    expect(uid(s)).toBeNull();
    expect([s.undo(), uid(s)]).toEqual(['qa', 'a']);
    // Also where only the name goes.
    expect(s.run('qa', null)).toBe(true);
    expect([s.undo(), uid(s)]).toEqual(['qa', 'a']);
  });

  it('× takes it from every step that has it, and is no step', () => {
    const s = both();
    s.arrived('qa', A);
    s.arrived('more', B);
    s.forget('a');
    expect(uid(s)).toBe('b');
    expect([s.undo(), uid(s)]).toEqual(['qa', null]);
    expect(s.canUndo).toBe(false);
    s.forget('b');
    expect([s.redo(), uid(s)]).toEqual(['more', null]);
  });

  it('knows what its own changes made of a state, and of no other', () => {
    const s = new Steps('qa', A);
    s.run('edited');
    s.became('a', '5', '6');
    s.became('a', '6', '7');
    expect(s.name).toEqual({ uid: 'a', etag: '7' });
    // Undo after a save of one’s own: that is no news to anybody.
    s.undo();
    expect(s.name).toEqual({ uid: 'a', etag: '7' });
    // Somebody else made 9 of it, and a rename in the list 10 of that: what is here is older.
    s.became('a', '9', '10');
    expect(s.name?.etag).toBe('7');
    // Opened again: what is there now, though the text is the same.
    s.arrived('qa', { uid: 'a', etag: '10' });
    expect([s.name?.etag, s.canUndo]).toEqual(['10', false]);
  });

  it('without a state in the address there is none, whatever is saved', () => {
    const s = new Steps('qa', { uid: 'a', etag: null });
    s.became('a', '5', '6');
    expect(s.name).toEqual({ uid: 'a', etag: null });
  });
});
