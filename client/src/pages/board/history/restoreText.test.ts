/** `unit:restore-text` (SRF-023): what a restore will change, in words that say what the board becomes. */
import { describe, expect, it } from 'vitest';
import type { BoardChange } from '../../../api/boardHistory';
import { T } from '../../../test/renderApp';
import { restoreSentences } from './restoreText';

const say = (...changes: BoardChange[]): string[] =>
  restoreSentences(changes, { now: T, timeZone: 'Europe/London' }).map((s) => s.text);
const panel = (more: Partial<BoardChange>): BoardChange => ({
  what: 'panel',
  did: 'changed',
  id: 'p',
  name: 'CPU usage',
  ...more,
});

describe('unit:restore-text', () => {
  it('panels that go and come back', () => {
    expect(say(panel({ did: 'removed' }))).toEqual(['CPU usage goes away']);
    expect(
      say(
        panel({ did: 'removed', name: 'Errors' }),
        panel({ did: 'added', id: 'q', name: 'Queue' }),
        panel({ did: 'removed', id: 'r', name: '' }),
      ),
    ).toEqual(['Errors and a panel without a title go away', 'Queue comes back']);
    expect(say(panel({ did: 'added', name: '' }))).toEqual(['A panel without a title comes back']);
  });

  it('a changed panel, under the name that it has now', () => {
    expect(say(panel({ parts: ['query', 'look'] }))).toEqual([
      'CPU usage gets its earlier query and look back',
    ]);
    expect(say(panel({ parts: ['kind'], from: 'table', to: 'line' }))).toEqual([
      'CPU usage is a line chart again',
    ]);
    expect(say(panel({ parts: ['title'], from: 'Load', to: 'CPU usage' }))).toEqual([
      'Load is called CPU usage again',
    ]);
    expect(
      say(
        panel({ parts: ['title'], from: 'Load', to: 'CPU usage' }),
        panel({ parts: ['kind', 'section'], from: 'table', to: 'line' }),
      ),
    ).toEqual([
      'Load is a line chart again, is called CPU usage again and goes back to its earlier section',
    ]);
    expect(say(panel({}))).toEqual(['CPU usage is as it was']);
    // The server leaves out an end that is empty.
    expect(say(panel({ parts: ['title'], to: 'CPU usage' }))).toEqual([
      'A panel without a title is called CPU usage again',
    ]);
    expect(say(panel({ parts: ['title'], from: 'Load', name: '' }))).toEqual([
      'Load has no title again',
    ]);
    expect(
      say({ what: 'section', did: 'changed', name: 'Hosts', to: 'Hosts', parts: ['title'] }),
    ).toEqual(['A section without a title is called Hosts again']);
    // Both names were too long to tell.
    expect(say(panel({ parts: ['title'] }))).toEqual(['CPU usage gets its earlier name back']);
    // It only has another id.
    expect(say(panel({ was: 'o' }))).toEqual([]);
  });

  it('the board itself, its sections and variables', () => {
    expect(
      say(
        { what: 'title', did: 'changed', from: 'Shop', to: 'Checkout' },
        { what: 'section', did: 'changed', name: 'New', from: 'Old', to: 'New', parts: ['title'] },
        { what: 'section', did: 'removed', name: 'Extra' },
        { what: 'variable', did: 'added', name: 'region' },
        { what: 'variable', did: 'changed', parts: ['order'] },
        { what: 'layout', did: 'changed', n: 4 },
        { what: 'tags', did: 'added', n: 1 },
        { what: 'other', did: 'changed' },
      ),
    ).toEqual([
      'The board is called Checkout again',
      'The section Old is called New again',
      'The section Extra goes away',
      'The variable region comes back',
      'The variables are in their earlier order again',
      '4 panels go back to their earlier place and size',
      'The board gets its earlier tags back',
      'Settings of the board go back too',
    ]);
  });

  it('the saved time, refresh and zone', () => {
    expect(
      say(
        { what: 'time', did: 'changed', from: 'now-1h now', to: 'now-6h now' },
        { what: 'refresh', did: 'removed', from: '30s' },
        { what: 'zone', did: 'changed', from: 'UTC', to: 'browser' },
      ),
    ).toEqual([
      'The board opens with the time range Last 6 hours again',
      'The saved refresh goes away',
      'The board opens in the time zone of the browser again',
    ]);
  });
});
