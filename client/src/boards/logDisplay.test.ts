/** unit:log-display (#298): a log panel's saved display options with their defaults. */
import { describe, expect, it } from 'vitest';
import { logDisplay } from './logDisplay';

describe('unit:log-display', () => {
  it('defaults: no wrap, newest first, no row labels, the level tag', () => {
    expect(logDisplay(undefined)).toEqual({
      wrap: false,
      direction: 'backward',
      rowLabels: [],
      level: 'tag',
      minimap: true,
      prettify: false,
      dedupe: 'off',
      mode: 'lines',
      patternBaseline: '7d',
    });
  });

  it('the saved dedupe (the log-dedupe version, #372)', () => {
    expect(logDisplay({ dedupe: 'numbers' }).dedupe).toBe('numbers');
    expect(logDisplay({ dedupe: 'off' }).dedupe).toBe('off');
    expect(logDisplay({}).dedupe).toBe('off');
  });

  it('the saved mode and patternBaseline (the log-patterns version, #376)', () => {
    expect(logDisplay({})).toMatchObject({ mode: 'lines', patternBaseline: '7d' });
    expect(logDisplay({ mode: 'patterns', patternBaseline: 'prev' })).toMatchObject({
      mode: 'patterns',
      patternBaseline: 'prev',
    });
    expect(logDisplay({ patternBaseline: '1d' }).patternBaseline).toBe('1d');
    // A text widget's mode is not a Logs panel's view.
    expect(logDisplay({ mode: 'markdown' }).mode).toBe('lines');
  });

  it('the saved minimap and prettify (the log-view version, #370)', () => {
    expect(logDisplay({ minimap: false, prettify: true })).toMatchObject({
      minimap: false,
      prettify: true,
    });
    expect(logDisplay({ minimap: true, prettify: false })).toMatchObject({
      minimap: true,
      prettify: false,
    });
  });

  it('the saved options', () => {
    expect(
      logDisplay({ wrap: true, order: 'oldest', rowLabels: ['app', 'pod'], level: 'none' }),
    ).toEqual({
      wrap: true,
      direction: 'forward',
      rowLabels: ['app', 'pod'],
      level: 'none',
      minimap: true,
      prettify: false,
      dedupe: 'off',
      mode: 'lines',
      patternBaseline: '7d',
    });
    expect(logDisplay({ order: 'newest' }).direction).toBe('backward');
  });
});
