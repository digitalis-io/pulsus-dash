/**
 * What a silence covers, chosen from what is there (ADR-0098): rules, folders, boards, and the labels that alerts have now with
 * their values. Nothing has to be known by heart, and no label's name is built in.
 */
import { keepPreviousData, useQueries, useQuery } from '@tanstack/react-query';
import { useMemo, useState, type JSX, type ReactNode } from 'react';
import { Input, SearchField } from 'react-aria-components';
import type { SilenceRef, SilenceScope } from '../../../api/silences';
import { PERSONAL_FOLDER, type BoardTree } from '../../../api/types';
import { severityHealth } from '../../../alerts/stateMarks';
import { useRested } from '../../../alerts/silences/reads';
import {
  ALL,
  choose,
  chooseStart,
  hasAny,
  isChosen,
  isLeftOut,
  removeToken,
  turn,
  type Names,
  type Source,
} from '../../../alerts/silences/scope';
import { tn, ts } from '../../../alerts/silences/t';
import { useApi } from '../../../app/providers';
import { Button } from '../../../kit/Button';
import { Checkbox } from '../../../kit/Checkbox';
import { cx } from '../../../kit/cx';
import { useBoardTree } from '../../../shell/SidebarBoards';
import { useShellRoute } from '../../../shell/useShellRoute';
import { StateEncoding } from '../../../theme/stateEncoding';
import { Pic, Tokens, type Glyph } from './parts';
import styles from './What.module.css';

/** So many of a group stand there before "more". */
const FEW = 6;
const FEW_LABELS = 8;
/** The labels that a search looks through, the most frequent first. */
const SEARCHED = 40;
/** Of each group while searching. */
const FOUND = 12;
const OWN = new Set(['alertname', 'pulsus_state', 'severity']);
const FRESH = { staleTime: 30_000 } as const;

export interface Entry {
  readonly value: string;
  readonly text: string;
  /** The alerts that it has now, where that is known. */
  readonly alerts: number | null;
  readonly severity?: string;
}

/** Those that have an alert before those without: one that only has no data at present is no help in a list of six. */
export const alertsFirst = (items: readonly Entry[]): Entry[] =>
  [true, false].flatMap((has) => items.filter((i) => (i.alerts ?? 0) > 0 === has));

function useRules(q: string) {
  const api = useApi();
  return useQuery({
    queryKey: ['alertRules', 'silence', q],
    queryFn: async ({ signal }) => {
      const of = q === '' ? {} : { q };
      // Those that fire come first, wherever they are in the list.
      const [firing, page] = await Promise.all([
        api.listAlertRules({ ...of, state: ['firing', 'nodata', 'error'] }, signal),
        api.listAlertRules(of, signal),
      ]);
      const items = new Map<string, Entry>();
      for (const r of [...firing.items, ...page.items]) {
        const c = r.counts;
        const alerts = c === undefined ? null : c.firing + c.nodata + c.error;
        items.set(r.uid, { value: r.uid, text: r.title, alerts, severity: r.severity });
      }
      return { more: page.nextCursor !== null, items: alertsFirst([...items.values()]) };
    },
    placeholderData: keepPreviousData,
    ...FRESH,
  });
}

/** The folders and boards that lie in the area Personal: a silence can't name them. */
function personal(tree: BoardTree | undefined): ReadonlySet<string> {
  const out = new Set([PERSONAL_FOLDER]);
  const folders = tree?.folders ?? [];
  for (let grew = true; grew;) {
    grew = false;
    for (const f of folders) {
      if (out.has(f.uid) || !out.has(f.parent)) continue;
      out.add(f.uid);
      grew = true;
    }
  }
  for (const b of tree?.boards ?? []) if (out.has(b.folder)) out.add(`board ${b.uid}`);
  return out;
}

function usePlaces(field: 'folder' | 'board', q: string) {
  const api = useApi();
  const { tenant } = useShellRoute();
  const tree = useBoardTree(tenant);
  const read = useQuery({
    queryKey: ['alertRules', 'silence', field, q],
    queryFn: async ({ signal }) => {
      const page = await api.ruleFilterOptions(field, q, null, signal);
      return {
        more: page.next !== null,
        items: page.items.map((o): Entry => ({ value: o.value, text: o.label, alerts: null })),
      };
    },
    placeholderData: keepPreviousData,
    ...FRESH,
  });
  const own = useMemo(() => personal(tree.data), [tree.data]);
  const items = read.data?.items.filter(
    (e) => !own.has(field === 'board' ? `board ${e.value}` : e.value),
  );
  return {
    data: items === undefined ? undefined : { items, more: read.data?.more === true },
    isError: read.isError,
    isPending: read.isPending,
  };
}
const isIn = (text: string, q: string): boolean => text.toLowerCase().includes(q.toLowerCase());

interface Read {
  readonly data: { readonly items: readonly Entry[]; readonly more: boolean } | undefined;
  readonly isError: boolean;
  readonly isPending: boolean;
}

const labelsKey = (name = '', q = '') => ['silences', 'labels', name, q];
/** The values of each label. Of one that has more than were read the server looks for `q` among all of them. */
function useLabelReads(names: readonly string[], q: string) {
  const api = useApi();
  const read = (name: string, of: string) => ({
    queryKey: labelsKey(name, of),
    queryFn: async ({ signal }: { signal: AbortSignal }) =>
      (await api.silences()).labels(name, signal, of === '' ? undefined : of),
    ...FRESH,
  });
  const first = useQueries({ queries: names.map((name) => read(name, '')) });
  const isCut = (i: number): boolean =>
    q !== '' && !isIn(names[i] ?? '', q) && first[i]?.data?.truncated === true;
  const found = useQueries({
    queries: names.map((name, i) => ({ ...read(name, q), enabled: isCut(i) })),
  });
  return first.map((r, i) => (isCut(i) ? (found[i] ?? r) : r));
}

function EntryRow(p: {
  readonly entry: Entry;
  readonly q: string;
  readonly on: boolean;
  /** It is what the silence leaves out: the condition says "is not". */
  readonly not?: boolean;
  readonly onChange: () => void;
}): JSX.Element {
  const { entry: e, q } = p;
  const at = q === '' ? -1 : e.text.toLowerCase().indexOf(q.toLowerCase());
  const isQuiet = e.alerts === 0;
  return (
    <li
      className={cx(styles['entry'])}
      data-on={p.on ? '' : undefined}
      data-not={p.not === true ? '' : undefined}
      data-quiet={isQuiet && !p.on ? '' : undefined}
    >
      <Checkbox
        isSelected={p.on}
        onChange={p.onChange}
        aria-label={[
          e.text,
          ...(e.alerts === null || e.alerts === 0 ? [] : [tn('what.now', e.alerts)]),
          ...(p.not === true ? [ts('what.not')] : []),
        ].join(', ')}
      >
        {e.severity !== undefined && (
          <span
            className={cx(
              styles['mark'],
              !isQuiet && StateEncoding[severityHealth(e.severity)].className,
            )}
          />
        )}
        <span className={cx(styles['entryText'])} title={e.text}>
          {at < 0 ? (
            e.text
          ) : (
            <>
              {e.text.slice(0, at)}
              <mark>{e.text.slice(at, at + q.length)}</mark>
              {e.text.slice(at + q.length)}
            </>
          )}
        </span>
        {p.not === true ? (
          <span className={cx(styles['count'])}>{ts('what.not')}</span>
        ) : (
          e.alerts !== null &&
          e.alerts > 0 && <span className={cx(styles['count'])}>{e.alerts}</span>
        )}
      </Checkbox>
    </li>
  );
}

function Group(p: {
  readonly icon: Glyph;
  readonly title: string;
  readonly from: Source;
  readonly entries: readonly Entry[];
  /** There are more than were read. */
  readonly more: boolean;
  readonly scope: SilenceScope;
  readonly q: string;
  readonly failed: boolean;
  readonly onChange: (s: SilenceScope, picked?: Entry) => void;
  readonly children?: ReactNode;
}): JSX.Element | null {
  const { scope, from, q } = p;
  const [all, setAll] = useState(false);
  const few = q === '' ? FEW : FOUND;
  const shown = all
    ? p.entries
    : p.entries.filter((e, i) => i < few || isChosen(scope, from, e.value));
  const rest = p.entries.length - shown.length;
  if (p.entries.length === 0 && !p.failed && p.children === undefined) return null;
  return (
    <section className={cx(styles['group'])} aria-label={p.title}>
      <h3 className={cx(styles['groupName'])}>
        <Pic name={p.icon} />
        {p.title}
      </h3>
      {p.failed && (
        <p className={cx(styles['note'])} role="alert">
          {ts('what.failed')}
        </p>
      )}
      <ul className={cx(styles['entries'])}>
        {p.children}
        {shown.map((e) => (
          <EntryRow
            key={e.value}
            entry={e}
            q={q}
            on={isChosen(scope, from, e.value)}
            not={isLeftOut(scope, from, e.value)}
            onChange={() => {
              p.onChange(choose(scope, from, e.value), e);
            }}
          />
        ))}
      </ul>
      {rest > 0 && (
        <Button
          variant="ghost"
          className={cx(styles['more'])}
          aria-label={`${p.title}: ${ts('what.more', { n: rest })}`}
          onPress={() => {
            setAll(true);
          }}
        >
          {ts('what.more', { n: rest })}
        </Button>
      )}
      {(all || rest === 0) && p.more && <p className={cx(styles['note'])}>{ts('what.long')}</p>}
    </section>
  );
}

/** A text that values start with, when two of a label or more do. */
function startIn(entries: readonly Entry[], q: string): string | null {
  if (q.length < 2) return null;
  const hits = entries.filter((e) => e.value.toLowerCase().startsWith(q.toLowerCase()));
  const [first] = hits;
  return first !== undefined && hits.length > 1 ? first.value.slice(0, q.length) : null;
}

export function WhatFields(p: {
  readonly scope: SilenceScope;
  readonly refs: readonly SilenceRef[];
  readonly names: Names;
  /** Save was pressed with nothing chosen. */
  readonly need: boolean;
  readonly q: string;
  readonly onChange: (s: SilenceScope) => void;
  /** The title of a thing that was chosen, for the tokens. */
  readonly onName: (key: string, title: string) => void;
}): JSX.Element {
  const { scope, onChange, onName } = p;
  const q = useRested(p.q.trim(), 200);
  const api = useApi();
  const [allLabels, setAllLabels] = useState(false);
  const rules = useRules(q);
  const folders = usePlaces('folder', q);
  const boards = usePlaces('board', q);
  const labels = useQuery({
    queryKey: labelsKey(),
    queryFn: async ({ signal }) => (await api.silences()).labels(undefined, signal),
    ...FRESH,
  });
  // The labels that every alert has by itself stand last: the rules above say the same, or it is seldom asked for.
  const known = [...(labels.data?.items ?? [])].sort(
    (a, b) => Number(OWN.has(a.value)) - Number(OWN.has(b.value)),
  );
  const names = known
    .filter(
      (l, i) =>
        (q === '' ? allLabels || i < FEW_LABELS : i < SEARCHED) ||
        hasAny(scope, { kind: 'label', label: l.value }),
    )
    .map((l) => l.value);
  // A label of the silence that no alert has now stands there too.
  for (const c of scope.conditions ?? []) if (!names.includes(c.label)) names.push(c.label);
  const values = useLabelReads(names, q);

  const place = (kind: 'rule' | 'folder' | 'board', icon: Glyph, title: string, read: Read) => {
    const from: Source = { kind };
    return (
      <Group
        key={`${kind} ${q === '' ? '' : 'q'}`}
        icon={icon}
        title={title}
        from={from}
        entries={read.data?.items ?? []}
        more={read.data?.more === true}
        scope={scope}
        q={q}
        failed={read.isError}
        onChange={(s, picked) => {
          if (picked !== undefined) onName(`${kind} ${picked.value}`, picked.text);
          onChange(s);
        }}
      />
    );
  };
  const inLabels = names.map((label, i) => {
    const read = values[i];
    const isName = q !== '' && isIn(label, q);
    const all = (read?.data?.items ?? []).map((v): Entry => ({
      value: v.value,
      text: v.value,
      alerts: v.alerts,
    }));
    const entries = q === '' || isName ? all : all.filter((e) => isIn(e.text, q));
    const start = isName ? null : startIn(entries, q);
    return { label, read, entries, start };
  });
  const reads = [rules, folders, boards, labels, ...values];
  const reading = reads.some((r) => r.isPending);
  // Then "nothing" would be more than is known.
  const isCut = known.length > SEARCHED || reads.some((r) => r.isError);
  const found =
    (rules.data?.items.length ?? 0) +
    (folders.data?.items.length ?? 0) +
    (boards.data?.items.length ?? 0) +
    inLabels.reduce((n, l) => n + l.entries.length, 0);
  const hidden = known.length - known.filter((l) => names.includes(l.value)).length;
  return (
    <>
      <div className={cx(styles['chosen'])} data-need={p.need ? '' : undefined}>
        {Object.keys(scope).length === 0 ? (
          <span className={cx(styles['quiet'])} role={p.need ? 'alert' : undefined}>
            {ts(p.need ? 'what.choose' : 'what.none')}
          </span>
        ) : (
          <Tokens
            scope={scope}
            refs={p.refs}
            names={p.names}
            onRemove={(at) => {
              onChange(removeToken(scope, at));
            }}
            onTurn={(at) => {
              onChange(turn(scope, at));
            }}
          />
        )}
      </div>
      <div className={cx(styles['groups'])}>
        {q === '' && (
          <ul className={cx(styles['entries'], styles['everything'])}>
            <EntryRow
              entry={{ value: '', text: ts('scope.all'), alerts: null }}
              q=""
              on={scope.everything === true}
              onChange={() => {
                onChange(scope.everything === true ? {} : ALL);
              }}
            />
          </ul>
        )}
        {place('rule', 'bell', ts('what.rules'), rules)}
        {place('folder', 'folder', ts('what.folders'), folders)}
        {place('board', 'board', ts('what.boards'), boards)}
        {inLabels.map(({ label, read, entries, start }) => (
          <Group
            key={`label ${label} ${q === '' ? '' : 'q'}`}
            icon="tag"
            title={label}
            from={{ kind: 'label', label }}
            entries={entries}
            more={read?.data?.truncated === true}
            scope={scope}
            q={q}
            failed={read?.isError === true}
            onChange={onChange}
          >
            {start === null ? undefined : (
              <li className={cx(styles['entry'])}>
                <Button
                  variant="ghost"
                  className={cx(styles['start'])}
                  onPress={() => {
                    onChange(chooseStart(scope, label, start));
                  }}
                >
                  <Pic name="plus" />
                  <span>{ts('what.start', { start })}</span>
                </Button>
              </li>
            )}
          </Group>
        ))}
        {q === '' && hidden > 0 && (
          <Button
            variant="ghost"
            className={cx(styles['more'])}
            onPress={() => {
              setAllLabels(true);
            }}
          >
            {tn('what.labels.more', hidden)}
          </Button>
        )}
        {q !== '' && known.length > SEARCHED && (
          <p className={cx(styles['note'])}>{ts('what.partly', { n: SEARCHED })}</p>
        )}
        {labels.isError && (
          <p className={cx(styles['note'])} role="alert">
            {ts('what.failed')}
          </p>
        )}
        {q !== '' && found === 0 && (
          <p className={cx(styles['note'])} role="status">
            {reading ? ts('what.looking') : isCut ? ts('what.cut') : ts('what.nothing', { q })}
          </p>
        )}
      </div>
    </>
  );
}

/** The search over all that can be chosen, for the head of the card. */
export function WhatSearch(p: {
  readonly value: string;
  readonly onChange: (q: string) => void;
}): JSX.Element {
  return (
    <SearchField
      aria-label={ts('what.searchName')}
      value={p.value}
      onChange={p.onChange}
      className={cx(styles['search'])}
    >
      <Pic name="search" />
      <Input placeholder={ts('what.search')} />
    </SearchField>
  );
}
