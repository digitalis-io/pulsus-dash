/**
 * unit:alert-resync-cases (ALR-096, T16 §4.17): the cases that the server runs too (`TestResyncFixture`): what a
 * re-sync saves and what refuses it, in Compare and in the stub, and what Compare says besides. A case that Go answers
 * otherwise fails there, so Compare never refuses what the server saves, nor the other way round.
 */
import { describe, expect, it } from 'vitest';
import raw from '../../../wire/fixtures/json/alert-resync.json?raw';
import { resyncedSpec, resyncNotes, resyncRefusals } from '../alerts/links/resync';
import { boardOf, specOf, type Case } from './resyncCases';
import { StubApi } from './StubApi';
import { ApiError, type LinkDrift } from './types';

const CASES = JSON.parse(raw) as Case[];

describe('the re-sync cases', () => {
  it.each(CASES.map((c) => [c.name, c] as const))('Compare: %s', (_, c) => {
    const spec = specOf(c, 'b-1');
    const drift = {
      ...c.drift,
      link: { board: 'b-1', panel: 'p-1', state: 'drifted' },
    } as LinkDrift;
    const after = resyncedSpec(spec, drift);
    expect(resyncRefusals(spec, after, drift)).toEqual(c.refused ?? []);
    expect(after.queries).toEqual(c.after);
    expect(resyncNotes(spec, after, drift)).toEqual(c.notes);
  });

  it.each(CASES.map((c) => [c.name, c] as const))('the stub: %s', async (_, c) => {
    const api = new StubApi();
    const b = await api.createBoard('demo', boardOf(c));
    const r = await api.createAlertRule(specOf(c, b.uid));
    const d = await api.getAlertRuleLinkDrift(r.uid, b.uid, 'p-1');
    expect({ boardVars: d.boardVars, refs: d.refs }).toEqual({
      boardVars: c.drift.boardVars,
      refs: c.drift.refs,
    });
    const out = await api
      .resyncAlertRuleLink(r.uid, r.etag, b.uid, 'p-1', {
        boardVersion: d.boardVersion ?? 0,
        panelHash: d.panelHash ?? '',
      })
      .then(
        (x) => x.rule.spec.queries,
        (e: unknown) => (e instanceof ApiError ? e.fields : e),
      );
    expect(out).toEqual((c.refused ?? []).length > 0 ? c.refused : c.after);
  });
});
