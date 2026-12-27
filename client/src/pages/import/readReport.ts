/**
 * A board's import report as the server keeps it (#888): the server never looks at it, and a newer version may have
 * written it, so it is read as any foreign text is.
 */
import { useQuery } from '@tanstack/react-query';
import { useApi } from '../../app/providers';
import { ApiError } from '../../api/types';
import { isRec, list, number, own, text } from '../../import/json';
import type {
  ImportReport,
  Note,
  NoteCode,
  NoteLevel,
  PanelReport,
  VariableReport,
  Verdict,
} from '../../import/report';

const LEVELS: readonly NoteLevel[] = ['info', 'look', 'approximated', 'missing'];
const VERDICTS: readonly Verdict[] = ['exact', 'approximated', 'missing'];

/** What isn't known counts as something that may differ. */
const verdict = (v: unknown): Verdict =>
  VERDICTS.find((x) => x === text(v, 'verdict')) ?? 'approximated';

const notes = (v: unknown, at: string): Note[] =>
  list(v, at)
    .filter(isRec)
    .map((n) => {
      const args = own(n, 'args');
      return {
        code: text(n, 'code') as NoteCode,
        level: LEVELS.find((x) => x === text(n, 'level')) ?? 'approximated',
        at: text(n, 'at'),
        args: Object.fromEntries(
          (isRec(args) ? Object.entries(args) : []).filter(
            (e): e is [string, string | number] =>
              typeof e[1] === 'string' || typeof e[1] === 'number',
          ),
        ),
      };
    });
const texts = (v: unknown, at: string): string[] =>
  list(v, at).filter((x): x is string => typeof x === 'string');

export function readReport(v: unknown): ImportReport | null {
  if (!isRec(v) || !Array.isArray(own(v, 'panels'))) return null;
  const panels = list(v, 'panels').map((p): PanelReport => ({
    source: text(p, 'source'),
    title: text(p, 'title'),
    kind: text(p, 'kind'),
    target: texts(p, 'target'),
    verdict: verdict(p),
    notes: notes(p, 'notes'),
    queries: texts(p, 'queries'),
  }));
  const count = (x: Verdict): number => panels.filter((p) => p.verdict === x).length;
  const cut = number(v, 'cut');
  return {
    verdicts: {
      exact: count('exact'),
      approximated: count('approximated'),
      missing: count('missing'),
    },
    look: number(v, 'look') ?? 0,
    board: notes(v, 'board'),
    variables: list(v, 'variables').map((x): VariableReport => ({
      name: text(x, 'name'),
      verdict: verdict(x),
      notes: notes(x, 'notes'),
      panels: number(x, 'panels') ?? 0,
    })),
    panels,
    ...(cut === null ? {} : { cut }),
  };
}

export interface BoardImport {
  /** The board's version that the import wrote. */
  readonly version: number | null;
  /** The file's name. */
  readonly name: string;
  /** Milliseconds; NaN when it can't be told. */
  readonly at: number;
  readonly report: ImportReport;
}

/** The newest import of a board (`GET /boards/{uid}/import`). */
export function useBoardImport(uid: string) {
  const api = useApi();
  return useQuery({
    queryKey: ['boardImport', uid, 'report'],
    queryFn: async ({ signal }): Promise<BoardImport> => {
      const at = `${location.origin}/api/dash/v1/boards/${uid}/import`;
      const r = await api.raw(new Request(at, { signal }));
      const v: unknown = r.status === 200 ? await r.json() : null;
      const report = readReport(own(v, 'report'));
      if (report === null)
        throw new ApiError('badResponse', `no report, status ${String(r.status)}`);
      return {
        version: number(v, 'version'),
        name: text(v, 'name'),
        at: Date.parse(text(v, 'created_at')),
        report,
      };
    },
  });
}
