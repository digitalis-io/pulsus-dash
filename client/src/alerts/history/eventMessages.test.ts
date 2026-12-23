/** The bounded list of an alert's messages (#792, code review 1 of its page, finding 5). */
import { describe, expect, it } from 'vitest';
import { idOf, takeAgain, takeNewest, takeOlder, type Message } from './eventMessages';

const m = (n: number, outcome: Message['outcome'] = 'delivered'): Message =>
  ({ job: `j${String(n)}`, at: n, startsAt: 1, outcome }) as Message;
const down = (from: number, to: number) =>
  Array.from({ length: from - to + 1 }, (_, i) => m(from - i));
const jobs = (l: { items: readonly Message[] }) => l.items.map((x) => x.at);

describe('the messages', () => {
  const first = takeNewest(null, { items: down(90, 71), nextCursor: 'c' }, 1);

  it('new ones join, and what is known stays', () => {
    const l = takeNewest(first, { items: down(92, 73), nextCursor: 'd' }, 2);
    expect(jobs(l)).toEqual(jobs({ items: down(92, 71) }));
    // Show older goes on from the last one shown, not from the new page's end.
    expect([l.cursor, l.at]).toEqual(['c', 2]);
  });

  it('a page that no longer reaches them starts afresh: no hole without a word', () => {
    const l = takeNewest(first, { items: down(200, 181), nextCursor: 'e' }, 2);
    expect([l.items.length, l.cursor]).toEqual([20, 'e']);
  });

  it('older ones go below, once, and only from where the list ends', () => {
    const l = takeOlder(first, 'c', { items: down(71, 60) });
    expect(jobs(l)).toEqual(jobs({ items: down(90, 60) }));
    expect(l.cursor).toBeUndefined();
    expect(takeOlder(first, 'other', { items: down(70, 60) })).toBe(first);
  });

  it('those read again are told anew, and those that were not reached are named', () => {
    const l = takeOlder(first, 'c', { items: [m(70, 'retrying'), m(69, 'retrying')] });
    const told = takeAgain(l, [m(70)], [idOf(m(69))], 5);
    expect(told.items.slice(-2).map((x) => x.outcome)).toEqual(['delivered', 'retrying']);
    expect([told.unread, told.again]).toEqual([['j69 1'], 5]);
  });

  // A message is listed by when it was queued, and recorded only when its body is made.
  it('one recorded late takes its place among those read again (code review r2 finding 1)', () => {
    const l = takeOlder(first, 'c', { items: [m(70), m(68, 'retrying'), m(65)], nextCursor: 'd' });
    const below = { items: [m(70), m(69), m(68), m(67), m(65), m(64)] };
    const told = takeAgain(l, below.items, [], 5);
    // 64 is not in the list yet: Show older brings it.
    expect(jobs(told)).toEqual([...jobs({ items: down(90, 67) }), 65]);
    expect(told.cursor).toBe('d');
    // A list that ends at the first message takes it too.
    const whole = takeOlder(first, 'c', { items: [m(70, 'retrying')] });
    expect(jobs(takeAgain(whole, [m(70), m(60)], [], 5)).slice(-2)).toEqual([70, 60]);
    expect(jobs(takeAgain(first, [m(60)], [], 5))).toEqual(jobs(first));
  });
});
