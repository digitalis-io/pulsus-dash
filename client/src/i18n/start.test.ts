import { describe, expect, it } from 'vitest';
import { messages, type MessageId } from './messages.en-GB';
import { startMessages } from './messages.start';
import { t } from './start';
import { t as every } from './t';

describe("i18n: the start's strings", () => {
  it('are in the whole catalogue too, and fill the same way', () => {
    expect(messages).toMatchObject(startMessages);
    expect(t('user.menu', { name: 'Ada' })).toBe(every('user.menu', { name: 'Ada' }));
    expect(t('user.menu', { name: 'Ada' })).toBe('User menu: Ada');
  });

  it('a string of the pages is a type error in the start', () => {
    // @ts-expect-error: it is in messages.en-GB.ts alone
    expect(() => t('board.notFound')).not.toThrow();
    const late = (either: boolean, any: MessageId): string[] => [
      // @ts-expect-error: one of the two is a string of the pages
      t(either ? 'app.loading' : 'board.notFound'),
      // @ts-expect-error: it may be any string
      t(any),
    ];
    expect(late(true, 'app.loading')).toEqual(['Loading', 'Loading']);
  });
});
