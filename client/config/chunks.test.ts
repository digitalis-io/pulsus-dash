/**
 * unit:initial-chunk-group (plan #263 §5): the `$initial` code-splitting group keeps the static
 * closure of `index.html` in one chunk, without the `geo-assets` entry, and `vite.config.ts` uses it.
 */
import { describe, expect, it } from 'vitest';
import { clientConfig } from '../vite.config.ts';
import { absentEngine } from './dashEngine.ts';
import {
  CONTACTS_GROUP,
  INITIAL_GROUP,
  LEAVE_GROUP,
  SILENCE_API_GROUP,
  VIRTUAL_GROUP,
} from './chunks.ts';

const test = (id: string): boolean => {
  const t = INITIAL_GROUP.test;
  return typeof t === 'function' && t(id) === true;
};

describe('unit:initial-chunk-group', () => {
  it('(a) tags $initial; never the geo-assets entry', () => {
    expect(INITIAL_GROUP.tags).toEqual(['$initial']);
    expect(typeof INITIAL_GROUP.test).toBe('function');
    expect(test('/r/client/src/vis/geo/urls.ts')).toBe(false);
    expect(test('C:\\r\\client\\src\\vis\\geo\\urls.ts')).toBe(false);
  });

  it('(b) every other module of the initial closure', () => {
    expect(test('/r/client/src/kit/Icon.tsx')).toBe(true);
    expect(test('/r/client/src/vis/geo/projection.ts')).toBe(true);
    expect(test('/r/node_modules/react-aria/x.mjs')).toBe(true);
  });

  it('(c) vite.config.ts splits code with this group first, then the virtualiser, leave guard, contacts and silences groups', () => {
    const output = clientConfig(absentEngine).build?.rolldownOptions?.output;
    const one = Array.isArray(output) ? undefined : output;
    const split = one?.codeSplitting;
    expect(typeof split === 'object' ? split.groups : undefined).toEqual([
      INITIAL_GROUP,
      VIRTUAL_GROUP,
      LEAVE_GROUP,
      CONTACTS_GROUP,
      SILENCE_API_GROUP,
    ]);
  });

  it('(g) #968: the silences group takes the two files of the silences API only', () => {
    const v = SILENCE_API_GROUP.test;
    const hit = (id: string): boolean => v instanceof RegExp && v.test(id);
    expect(hit('/r/client/src/api/silences.ts')).toBe(true);
    expect(hit('/r/client/src/api/http/silences.ts')).toBe(true);
    expect(hit('/r/client/src/api/stub/silences.ts')).toBe(false);
    expect(hit('/r/client/src/alerts/silences/when.ts')).toBe(false);
  });

  it('(d) #590: the virtualiser group takes the list virtualiser only, with no priority over $initial', () => {
    const v = VIRTUAL_GROUP.test;
    const hit = (id: string): boolean => v instanceof RegExp && v.test(id);
    expect(VIRTUAL_GROUP.priority).toBeUndefined();
    expect(hit('/r/node_modules/@tanstack/virtual-core/dist/esm/index.js')).toBe(true);
    expect(hit('/r/node_modules/@tanstack/react-virtual/dist/esm/index.js')).toBe(true);
    expect(hit('C:\\r\\node_modules\\@tanstack\\virtual-core\\x.js')).toBe(true);
    expect(hit('/r/node_modules/@tanstack/react-query/build/x.js')).toBe(false);
    expect(hit('/r/client/src/logs/LogStream.tsx')).toBe(false);
  });

  it('(f) #60: the leave guard has a chunk of its own, before the contacts group can take it in', () => {
    const v = LEAVE_GROUP.test;
    const hit = (id: string): boolean => v instanceof RegExp && v.test(id);
    expect(hit('/r/client/src/state/leaveGuard.ts')).toBe(true);
    expect(hit('/r/client/src/state/unsaved.ts')).toBe(false);
  });

  it('(e) #764: the contacts group takes what the contact point and routing pages share', () => {
    const v = CONTACTS_GROUP.test;
    const hit = (id: string): boolean => v instanceof RegExp && v.test(id);
    expect(CONTACTS_GROUP.minShareCount).toBe(2);
    expect(hit('/r/client/src/alerts/contacts/kinds.ts')).toBe(true);
    expect(hit('/r/client/src/pages/alerts/shared/KindIcon.tsx')).toBe(true);
    expect(hit('C:\\r\\client\\src\\i18n\\messages.contacts.ts')).toBe(true);
    expect(hit('/r/client/src/pages/alerts/contacts/Contacts.module.css')).toBe(true);
    expect(hit('/r/client/src/pages/alerts/contacts/ContactPointEditorPage.tsx')).toBe(false);
    expect(hit('/r/client/src/i18n/messages.routing.ts')).toBe(false);
    // What these import, the kit's section and fields, a board loads too.
    expect(hit('/r/client/src/pages/alerts/shared/FormSection.tsx')).toBe(false);
    expect(hit('/r/client/src/pages/alerts/shared/SeverityTag.tsx')).toBe(false);
  });
});

describe('unit:editor-ui-chunk (#752 review r1)', () => {
  type Name = (c: { facadeModuleId: string | null; moduleIds: string[] }) => string;
  const name = (): Name => {
    const output = clientConfig(absentEngine).build?.rolldownOptions?.output;
    const o = Array.isArray(output) ? output[0] : output;
    return o?.chunkFileNames as unknown as Name;
  };

  it('the query editor UI entries are editor-ui-*, the languages and shared editor chunks editor-*', () => {
    const n = name();
    for (const ui of ['/r/client/src/editor/editor.ts', '/r/client/src/editor/logqlEditor.ts']) {
      expect(n({ facadeModuleId: ui, moduleIds: [ui] })).toBe('assets/editor-ui-[hash].js');
    }
    const promql = '/r/client/src/editor/lang/promql/promql.ts';
    expect(n({ facadeModuleId: promql, moduleIds: [promql] })).toBe('assets/editor-[hash].js');
    const shared = '/r/client/node_modules/@codemirror/view/dist/index.js';
    expect(n({ facadeModuleId: null, moduleIds: [shared] })).toBe('assets/editor-[hash].js');
    const page = '/r/client/src/pages/board/PanelEditor.tsx';
    expect(n({ facadeModuleId: page, moduleIds: [page] })).toBe('assets/[name]-[hash].js');
  });
});
