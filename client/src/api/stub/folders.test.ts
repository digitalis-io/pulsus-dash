/** `unit:stub-folder-parity` (#877): the cases `TestFolderCases` runs against the server's service. */
import { describe, expect, it } from 'vitest';
import cases from '../../../../api/fixtures/folders/cases.json';
import { StubApi } from '../StubApi';
import { ApiError, ROOT_FOLDER, type FolderChange } from '../types';
import { seedWith } from '../../test/seeds';

interface Step {
  do: string;
  as?: string;
  title?: string;
  parent?: string;
  folder?: string;
  board?: string;
  error?: string;
  clash?: string;
  result?: { parent: string; boards: number; folders: number };
}

const errorText = (e: unknown): string => {
  if (!(e instanceof ApiError)) throw e;
  const f = e.fields[0];
  return e.kind === 'invalid' && f !== undefined ? `${f.pointer} ${f.messageKey}` : e.kind;
};

describe('unit:stub-folder-parity', () => {
  for (const c of cases.cases) {
    it(c.name, async () => {
      const api = new StubApi(seedWith({ boards: [] }));
      const uids = new Map<string, string>();
      const uid = (name: string): string => uids.get(name) ?? name;
      const named = (id: string): string => [...uids].find(([, v]) => v === id)?.[0] ?? id;
      const run = async (s: Step): Promise<unknown> => {
        const change: FolderChange = {
          ...(s.title === undefined ? {} : { title: s.title }),
          ...(s.parent === undefined ? {} : { parent: uid(s.parent) }),
        };
        const spec = { title: s.title ?? '', panels: [], sections: [] };
        const at = uid(s.folder ?? ROOT_FOLDER);
        switch (s.do) {
          case 'createFolder':
            return api.createFolder('demo', s.title ?? '', uid(s.parent ?? ''));
          case 'updateFolder':
            return api.updateFolder('demo', at, change);
          case 'deleteFolder':
            return api.deleteFolder('demo', at);
          case 'createBoard':
            return s.folder === undefined
              ? api.createBoard('demo', spec)
              : api.createBoard('demo', spec, at);
          case 'moveBoard':
            return api.moveBoard('demo', uid(s.board ?? ''), at);
          default:
            throw new Error(`unknown step ${s.do}`);
        }
      };
      for (const s of c.steps as Step[]) {
        let failure: unknown = null;
        const made = await run(s).catch((e: unknown) => {
          failure = e;
        });
        expect(failure === null ? undefined : errorText(failure), JSON.stringify(s)).toBe(s.error);
        if (s.clash !== undefined)
          expect((failure as ApiError).detail.hint?.['title']).toBe(s.clash);
        if (s.result !== undefined)
          expect(made).toEqual({ ...s.result, parent: uid(s.result.parent) });
        if (s.as !== undefined) uids.set(s.as, (made as { uid: string }).uid);
      }
      const tree = await api.getBoardTree('demo');
      expect({
        folders: tree.folders.map((f) => [named(f.uid), f.title, named(f.parent)]),
        boards: tree.boards.map((b) => [named(b.uid), b.title, named(b.folder)]),
      }).toEqual(c.tree);
    });
  }
});
