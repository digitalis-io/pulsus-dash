// unit:logs-params (plan #66 Part C §3.1, §5.1; IA-022).
import { describe, expect, it } from 'vitest';
import { DEFAULT_LOGS, normalisedLogsSearch, readLogsParams, writeLogsParams } from './logsParams';

const ENV = { nowMs: Date.UTC(2026, 10, 19, 13, 3), timeZone: 'Europe/London' };
const CTX = '?from=now-1h&to=now&refresh=off';

describe('unit:logs-params', () => {
  it('reads the defaults from an empty search', () => {
    expect(readLogsParams([])).toEqual(DEFAULT_LOGS);
    expect(DEFAULT_LOGS).toEqual({
      q: '',
      dir: 'backward',
      wrap: false,
      minimap: true,
      prettify: false,
      dedupe: 'off',
      mode: 'lines',
      patternBaseline: '7d',
    });
  });

  it('reads dir: only forward is oldest first', () => {
    expect(readLogsParams([['dir', 'forward']]).dir).toBe('forward');
    expect(readLogsParams([['dir', 'up']]).dir).toBe('backward');
    expect(readLogsParams([['dir', 'backward']]).dir).toBe('backward');
  });

  it('reads wrap: only on wraps', () => {
    expect(readLogsParams([['wrap', 'on']]).wrap).toBe(true);
    expect(readLogsParams([['wrap', '1']]).wrap).toBe(false);
  });

  it('reads minimap (T26-010): only off hides it', () => {
    expect(readLogsParams([['minimap', 'off']]).minimap).toBe(false);
    expect(readLogsParams([['minimap', 'on']]).minimap).toBe(true);
    expect(readLogsParams([['minimap', '0']]).minimap).toBe(true);
    expect(
      readLogsParams([
        ['minimap', 'on'],
        ['minimap', 'off'],
      ]).minimap,
    ).toBe(true);
  });

  it('reads pretty (T26-010): only on prettifies', () => {
    expect(readLogsParams([['pretty', 'on']]).prettify).toBe(true);
    expect(readLogsParams([['pretty', 'off']]).prettify).toBe(false);
    expect(readLogsParams([['pretty', '1']]).prettify).toBe(false);
    expect(
      readLogsParams([
        ['pretty', 'off'],
        ['pretty', 'on'],
      ]).prettify,
    ).toBe(false);
    expect(
      readLogsParams([
        ['minimap', 'off'],
        ['pretty', 'on'],
      ]),
    ).toEqual({ ...DEFAULT_LOGS, minimap: false, prettify: true });
  });

  it('reads dedupe (T26-025): exact, numbers or signature; any other value is off', () => {
    expect(readLogsParams([['dedupe', 'numbers']]).dedupe).toBe('numbers');
    expect(readLogsParams([['dedupe', 'exact']]).dedupe).toBe('exact');
    expect(readLogsParams([['dedupe', 'signature']]).dedupe).toBe('signature');
    expect(readLogsParams([['dedupe', 'off']]).dedupe).toBe('off');
    expect(readLogsParams([['dedupe', 'loud']]).dedupe).toBe('off');
    expect(
      readLogsParams([
        ['dedupe', 'x'],
        ['dedupe', 'exact'],
      ]).dedupe,
    ).toBe('off');
  });

  it('the first value of each key wins', () => {
    expect(
      readLogsParams([
        ['q', '{a="b"}'],
        ['q', 'x'],
        ['dir', 'up'],
        ['dir', 'forward'],
        ['wrap', 'off'],
        ['wrap', 'on'],
      ]),
    ).toEqual({
      q: '{a="b"}',
      dir: 'backward',
      wrap: false,
      minimap: true,
      prettify: false,
      dedupe: 'off',
      mode: 'lines',
      patternBaseline: '7d',
    });
  });

  it('writes no key for the defaults', () => {
    expect(
      writeLogsParams(
        [
          ['q', 'x'],
          ['dir', 'forward'],
          ['wrap', 'on'],
          ['minimap', 'off'],
          ['pretty', 'on'],
          ['dedupe', 'exact'],
          ['view', 'patterns'],
          ['baseline', 'prev'],
        ],
        DEFAULT_LOGS,
      ),
    ).toEqual([]);
  });

  it('writes the non-default keys sorted with the rest, keeping other keys', () => {
    expect(
      writeLogsParams(
        [
          ['vis', 'bars'],
          ['a', '1'],
          ['rate', 'off'],
          ['zz', '2'],
        ],
        {
          q: '{a="b"}',
          dir: 'forward',
          wrap: true,
          minimap: false,
          prettify: true,
          dedupe: 'signature',
          mode: 'lines',
          patternBaseline: '7d',
        },
      ),
    ).toEqual([
      ['a', '1'],
      ['dedupe', 'signature'],
      ['dir', 'forward'],
      ['minimap', 'off'],
      ['pretty', 'on'],
      ['q', '{a="b"}'],
      ['rate', 'off'],
      ['vis', 'bars'],
      ['wrap', 'on'],
      ['zz', '2'],
    ]);
  });

  it('normalises to the canonical search', () => {
    expect(normalisedLogsSearch(`${CTX}&wrap=1&q=x`, ENV)).toBe(`${CTX}&q=x`);
    expect(normalisedLogsSearch(`${CTX}&dir=forward&q=x&wrap=on`, ENV)).toBeNull();
    expect(normalisedLogsSearch(`${CTX}&q=x&dir=forward`, ENV)).toBe(`${CTX}&dir=forward&q=x`);
    expect(normalisedLogsSearch(`${CTX}&minimap=on&q=x`, ENV)).toBe(`${CTX}&q=x`);
    expect(normalisedLogsSearch(`${CTX}&minimap=off&q=x`, ENV)).toBeNull();
    expect(normalisedLogsSearch(`${CTX}&pretty=off&q=x`, ENV)).toBe(`${CTX}&q=x`);
    expect(normalisedLogsSearch(`${CTX}&pretty=on&q=x`, ENV)).toBeNull();
    expect(normalisedLogsSearch(`${CTX}&dedupe=loud&q=x`, ENV)).toBe(`${CTX}&q=x`);
    expect(normalisedLogsSearch(`${CTX}&dedupe=numbers&q=x`, ENV)).toBeNull();
  });

  // unit:logs-params (#376, T26-051, IA-022): `view` and `baseline`.
  it('reads view=patterns and baseline=1d', () => {
    expect(
      readLogsParams([
        ['view', 'patterns'],
        ['baseline', '1d'],
      ]),
    ).toMatchObject({ mode: 'patterns', patternBaseline: '1d' });
  });

  it('reads view and baseline: the first value; any other value is lines or 7d', () => {
    expect(readLogsParams([['view', 'grid']]).mode).toBe('lines');
    expect(
      readLogsParams([
        ['view', 'patterns'],
        ['view', 'lines'],
      ]).mode,
    ).toBe('patterns');
    expect(readLogsParams([['baseline', '7d']]).patternBaseline).toBe('7d');
    expect(readLogsParams([['baseline', '2d']]).patternBaseline).toBe('7d');
    expect(readLogsParams([['baseline', 'prev']]).patternBaseline).toBe('prev');
  });

  it('writes view and baseline sorted with the rest; defaults write nothing', () => {
    expect(
      writeLogsParams([['zz', '1']], {
        ...DEFAULT_LOGS,
        mode: 'patterns',
        patternBaseline: 'prev',
        dedupe: 'exact',
      }),
    ).toEqual([
      ['baseline', 'prev'],
      ['dedupe', 'exact'],
      ['view', 'patterns'],
      ['zz', '1'],
    ]);
    expect(writeLogsParams([], { ...DEFAULT_LOGS, mode: 'lines', patternBaseline: '7d' })).toEqual(
      [],
    );
    expect(normalisedLogsSearch(`${CTX}&q=x&view=patterns`, ENV)).toBeNull();
    expect(normalisedLogsSearch(`${CTX}&baseline=7d&q=x&view=grid`, ENV)).toBe(`${CTX}&q=x`);
  });
});
