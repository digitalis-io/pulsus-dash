// The `log-json` harness page's lines (#369): JSON, logfmt and plain in turn, through the synth.
import { describe, expect, it } from 'vitest';
import { structure } from '../logs/structured';
import { jsonLine } from './logJsonLines';
import { createSynthLogApi } from './logSynth';

describe('log-json harness lines', () => {
  it('cycle JSON, logfmt and plain, and reach the synth as lines', async () => {
    expect([0, 1, 2, 3].map((i) => structure(jsonLine(i)).kind)).toEqual([
      'json',
      'logfmt',
      'plain',
      'json',
    ]);
    const api = createSynthLogApi({ total: 3, lineOf: jsonLine });
    const r = await api.queryLogs('demo', {
      query: '{service_name="synth"}',
      fromMs: 0,
      toMs: 10,
      limit: 3,
      widthPx: 100,
      direction: 'forward',
    });
    if (r.kind !== 'streams') throw new Error(r.kind);
    expect(r.frame.lines.map((l) => structure(l).kind).sort()).toEqual(['json', 'logfmt', 'plain']);
  });
});
