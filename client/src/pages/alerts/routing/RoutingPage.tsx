/**
 * Alerts › Routing (#764; ALR-071, ALR-072): which alerts go to which contact point. One route is
 * changed at a time, on the version shown, with the rules it moves shown before it is saved. The
 * tree and the counts are always of one version (§4.2): a newer policy replaces both together.
 */
import { focusManager } from '@tanstack/react-query';
import { useCan } from '../../../app/can';
import { useCallback, useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { NotificationPolicy, RoutingDestinations } from '../../../api/types';
import { tc } from '../../../alerts/contacts/t';
import {
  applyChange,
  changeOn,
  landed,
  madeIn,
  nodeAt,
  sameTree,
  since,
  type Change,
  type PolicyFile,
} from '../../../alerts/routing/change';
import { HUES } from '../../../alerts/hues';
import { aboveOf, effectiveIn, formOf, newForm } from '../../../alerts/routing/form';
import { matchersText, onePer, pointOf, whoOf, type Known } from '../../../alerts/routing/text';
import { tr } from '../../../alerts/routing/t';
import { useAnswer } from '../../../alerts/routing/useAnswer';
import { useApi } from '../../../app/providers';
import { t } from '../../../i18n/start';
import { Bar, ChipRow } from '../../../kit/Bar';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { EmptyState } from '../../../kit/EmptyState';
import { Icon } from '../../../kit/Icon';
import { Section } from '../../../kit/Section';
import { usePageTitle } from '../../../shell/PageTitle';
import { useShellRoute } from '../../../shell/useShellRoute';
import { contextSearchString } from '../../../state/contextSearch';
import { useTimeContext } from '../../../state/useTimeContext';
import pages from '../../pages.module.css';
import base from '../contacts/Contacts.module.css';
import { useContactPoints } from '../shared/useContactPoints';
import { useUnsavedGuard } from '../shared/useUnsavedGuard';
import { download } from '../download';
import { ConflictDialog, type Conflict } from './ConflictDialog';
import { ImportButton, ImportChanges, ImportFile } from './ImportPolicy';
import { Pending } from './Pending';
import { countText, NEW, RouteCard, RouteList, type ListProps, type Verb } from './RouteRow';
import styles from './Routing.module.css';
import { TryIt } from './TryIt';

/** Whether the focus is on something outside the open form. */
const elsewhere = (): boolean => {
  const el = document.activeElement;
  return el !== null && el !== document.body && !el.closest('[data-panel]');
};

/** The key of an import, which is about no route. */
const IMPORT = 'import';

interface Shown {
  readonly policy: NotificationPolicy;
  /** The answer for this very version; null: it could not be had. */
  readonly dest: RoutingDestinations | null;
}

function Notice({ children }: { readonly children: ReactNode }): JSX.Element {
  return (
    <div className={cx(base['notice'])} role="status">
      <Icon name="info" />
      {children}
    </div>
  );
}

export function RoutingPage(): JSX.Element {
  usePageTitle(tr('title'));
  const mayWrite = useCan('alert.policy.write');
  const api = useApi();
  const { tenant } = useShellRoute();
  const { search, rest } = useTimeContext();
  const param = (k: string): string | undefined => rest.find(([x]) => x === k)?.[1];
  const list = useContactPoints();
  const { refetch } = list;
  const root = useRef<HTMLDivElement>(null);

  const [shown, setShown] = useState<Shown | null>(null);
  const [failed, setFailed] = useState(false);
  const [updating, setUpdating] = useState(false);
  /** Counts the reads that ended: a version not in use yet is looked at again. */
  const [reads, setReads] = useState(0);
  const [change, setChange] = useState<Change | null>(null);
  /** A file the server is reading, or has refused: a change once it is read. */
  const [file, setFile] = useState<PolicyFile | null>(null);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [notice, setNotice] = useState('');
  const [late, setLate] = useState(false);
  const [lit, setLit] = useState<ListProps['lit']>(null);
  /** The row to focus after the next render, by its route; null: the change being made. */
  const [focus, setFocus] = useState<{
    readonly route: string | null;
    /** Not from someone who has gone on to another place. */
    readonly polite?: boolean;
  } | null>(null);
  const guard = useUnsavedGuard(change !== null, tr('leave'));

  const now = useRef({ shown, change });
  useEffect(() => {
    now.current = { shown, change };
  });
  /** The saves of the open change whose answers were lost: any may be in a later version. */
  const lost = useRef<readonly Change[]>([]);
  /** A save is on its way: a newer version may be its own. */
  const flying = useRef(false);
  const turn = useRef(0);
  /** The user came back: the counts on screen may be old, whoever reads them next. */
  const stale = useRef(false);
  /**
   * Shows the policy stored, `from` or read, together with the answer about it: another version's
   * is asked for once more, and this one's too once it is `stale`. A pending change goes onto a
   * newer policy, or asks.
   */
  const renew = useCallback(
    async (from?: NotificationPolicy): Promise<void> => {
      const mine = (turn.current += 1);
      const live = (): boolean => turn.current === mine;
      /** What is shown, if it is of this version. */
      const shownFor = ({ version }: NotificationPolicy): Shown | null => {
        const { shown } = now.current;
        return shown?.policy.version === version ? shown : null;
      };
      let ok = false;
      try {
        let policy = from ?? (await api.getPolicy());
        let dest = stale.current ? null : (shownFor(policy)?.dest ?? null);
        for (let misses = 0; dest === null && misses < 2 && live(); misses += 1) {
          setUpdating(true);
          if (misses > 0) policy = await api.getPolicy();
          const d = await api.routingDestinations({}).catch(() => null);
          if (d === null) break;
          if (d.version === policy.version) dest = d;
        }
        if (!live()) return;
        ok = dest !== null;
        // Not read again, the last answer for this version stays, and the page says so.
        dest ??= shownFor(policy)?.dest ?? null;
        const { shown: was, change: c } = now.current;
        const newer = shownFor(policy) === null;
        // It may be the save on its way: that answer shows it.
        const later = newer && flying.current;
        if (ok && !later) stale.current = false;
        ok ||= later;
        if (!later) setShown({ policy, dest });
        // Whoever saved it may have changed the contact points for it.
        if (newer && was !== null) void refetch();
        if (c !== null && was !== null && newer && !later) {
          const { policy: stored, version: n } = policy;
          const mine = applyChange(was.policy.policy, c);
          const sent = lost.current.find((x) => landed(was.policy.policy, stored, x));
          const rest = sent && since(was.policy.policy, stored, sent, c);
          lost.current = [];
          if (rest) {
            setChange(rest);
            setNotice(tr('resumed', { n }));
          } else if (sent !== undefined || (mine.ok && sameTree(mine.tree, stored))) {
            setChange(null);
            setNotice(
              rest === null
                ? tr('unsure', { n })
                : sent
                  ? tc('contacts.editor.saved', { n })
                  : tr('unchanged'),
            );
            // The form goes: its focus, or that of its disabled Save, moves to the route.
            if (mine.ok && !elsewhere()) {
              const made = sent && madeIn(was.policy.policy, stored, sent);
              setFocus({ route: made ?? nodeAt(stored, mine.at)?.id ?? '' });
            }
          } else if (c.kind === 'import') {
            // What it adds and removes is another thing now: it is worked out again, to be seen.
            setChange(null);
            setFile(c.file);
            setNotice(tr('import.again', { name: whoOf(policy), n }));
          } else {
            const r = applyChange(stored, c);
            setConflict(r.ok ? null : { ...r, current: policy });
            if (r.ok) setNotice(tr('rebased', { name: whoOf(policy), n }));
          }
        }
      } catch {
        // The policy could not be read: what is shown stays, and says so.
      }
      if (!live()) return;
      setFailed(!ok);
      setUpdating(false);
      setReads((n) => n + 1);
    },
    [api, refetch],
  );
  useEffect(() => {
    void Promise.resolve().then(() => renew());
    return () => {
      turn.current = -1;
    };
  }, [renew]);

  // Rules, contact points and the policy itself may have changed in another tab.
  useEffect(
    () =>
      focusManager.subscribe((on) => {
        if (!on) return;
        stale.current = true;
        void renew();
      }),
    [renew],
  );

  const policy = shown?.policy;
  const version = policy?.version ?? 0;
  const files = useRef(0);
  const converted = useAnswer(
    file && String(file.n),
    version,
    (signal) => api.importPolicy(file?.yaml ?? '', signal),
    renew,
  );
  // Read about the version shown, the file is one more change of it.
  const read = converted.busy ? null : converted.data;
  if (read !== null && file !== null && policy !== undefined) {
    const { changed, diff, ignored } = read;
    const tree = read.policy.policy;
    setFile(null);
    setFocus({ route: null, polite: true });
    if (changed) {
      setChange(changeOn(policy.policy, { kind: 'import', file, tree, diff, ignored }));
    } else setNotice(tr('unchanged'));
  }
  const behind = (policy?.routedVersion ?? 0) < version;
  // Until it is in use, or a later one: every 2 s, after 30 s every 15 s.
  useEffect(() => {
    if (!behind) return undefined;
    const id = window.setTimeout(() => {
      setLate(true);
    }, 30_000);
    return () => {
      window.clearTimeout(id);
      setLate(false);
    };
  }, [behind, version]);
  useEffect(() => {
    if (!behind) return undefined;
    const id = window.setTimeout(() => void renew(), late ? 15_000 : 2_000);
    return () => {
      window.clearTimeout(id);
    };
  }, [behind, late, reads, renew]);

  useEffect(() => {
    if (focus === null || (focus.polite === true && elsewhere())) return;
    const find = (at: string) => root.current?.querySelector<HTMLElement>(at);
    const el =
      focus.route === null
        ? (find('[data-panel="add"] input') ?? find('[data-panel]'))
        : find(`[data-route=${JSON.stringify(focus.route)}] button`);
    (el ?? find('[data-add]'))?.focus();
    // A form that opens at the end of the list comes into view whole.
    if (focus.route === null) find('[data-panel]')?.scrollIntoView({ block: 'nearest' });
  }, [focus]);

  // A link's route is focused, once.
  const wanted = useRef(param('route'));
  const loaded = policy !== undefined;
  useEffect(() => {
    if (!loaded || wanted.current === undefined) return;
    setFocus({ route: wanted.current });
    wanted.current = undefined;
  }, [loaded]);

  const retry = <Button onPress={() => void renew()}>{tc('contacts.list.retry')}</Button>;
  if (policy === undefined) {
    return failed ? (
      <div className={cx(base['failed'])} role="alert">
        {tr('failed')}
        {retry}
      </div>
    ) : (
      <p className={cx(pages['muted'])} aria-busy="true">
        {t('app.loading')}
      </p>
    );
  }

  const stored = policy.policy;
  const applied = change && applyChange(stored, change);
  const draft = applied?.ok === true ? applied : null;
  // The list keeps showing a route that is being deleted.
  const tree = change?.kind === 'delete' || draft === null ? stored : draft.tree;
  const key =
    change?.kind === 'import' || (change === null && file !== null)
      ? IMPORT
      : change && (change.kind === 'add' ? NEW : (change.route ?? ''));
  const blocked = key !== null;

  const start = (c: Change | null, route: string | null): void => {
    lost.current = [];
    setConflict(null);
    setNotice('');
    setChange(c);
    setFile(null);
    setFocus({ route });
  };
  const exportYaml = async (): Promise<void> => {
    try {
      download(await api.exportPolicy(), 'routing.yaml');
    } catch {
      setNotice(tr('export.failed'));
    }
  };
  const add = (parent: string | null): void => {
    start(changeOn(stored, { kind: 'add', parent, form: newForm() }), null);
  };
  const edit = (route: string | null, at: readonly number[]): void => {
    const form = formOf(nodeAt(stored, at) ?? {});
    start(changeOn(stored, { kind: 'edit', route, form }), null);
  };
  const onVerb = (verb: Verb, id: string, at: readonly number[]): void => {
    if (verb === 'edit') edit(id, at);
    else if (verb === 'inside') add(id);
    else if (verb === 'delete') start(changeOn(stored, { kind: 'delete', route: id }), null);
    else {
      const to = (at.at(-1) ?? 0) + (verb === 'up' ? -1 : 1);
      start(changeOn(stored, { kind: 'move', route: id, to }), null);
      const of = nodeAt(stored, at.slice(0, -1))?.routes?.length ?? 0;
      setNotice(tr('moved', { n: to + 1, of }));
    }
  };
  const cancel = (): void => {
    start(null, change?.kind === 'add' ? (change.parent ?? NEW) : key);
  };

  const dest = shown?.dest ?? null;
  const known: Known = {
    items: list.data?.items ?? [],
    // The last list stays after a failed refresh: what is not in it may be there by now.
    complete: list.data?.truncated === false && !list.isError,
    routes: dest?.routes ?? [],
  };
  const point = (uid: string | null) => pointOf(known, uid);
  const effective = effectiveIn(aboveOf(tree, []), tree);
  const to = point(effective.receiver);
  const routes = tree.routes ?? [];
  const mutes = tree.inhibitRules ?? [];
  const panel = change !== null && draft !== null && (
    <Pending
      change={change}
      policy={policy}
      tree={draft.tree}
      at={draft.at}
      known={known}
      labels={dest?.labels ?? []}
      onLost={(sent) => {
        lost.current = [...lost.current, sent];
      }}
      onFlying={(on) => {
        flying.current = on;
      }}
      onChange={setChange}
      renew={renew}
      onSaved={(p, changed, preview) => {
        const { version: n } = p;
        start(null, nodeAt(p.policy, draft.at)?.id ?? '');
        setNotice(changed ? tc('contacts.editor.saved', { n }) : tr('unchanged'));
        // What was asked about the change is now true of the version stored.
        const routes = preview?.routes.map((r) => ({
          ...r,
          routeId: nodeAt(p.policy, r.at)?.id ?? r.routeId,
        }));
        now.current = {
          shown: { policy: p, dest: preview && routes ? { ...preview, version: n, routes } : null },
          change: null,
        };
        setShown(now.current.shown);
        void renew(p);
      }}
      onCancel={cancel}
    >
      {change.kind === 'import' && <ImportChanges change={change} stored={stored} point={point} />}
    </Pending>
  );

  return (
    <div ref={root} className={cx(pages['page'], base['page'])}>
      <Bar
        label={tr('bar')}
        chosen={
          <ChipRow>
            <div className={cx(styles['version'])}>
              <span className={cx(base['chip'])}>
                {tc('contacts.editor.version', { n: version })}
              </span>
              <span className={cx(base['meta'])} role="status" data-in-use={!behind}>
                {tr(behind ? 'taking' : 'inUse', { n: version })}
              </span>
              {updating && dest !== null && (
                <span className={cx(base['hint'])}>{tr('updating')}</span>
              )}
              <span className={cx(base['hint'])}>{blocked && tr('blocked')}</span>
            </div>
          </ChipRow>
        }
        actions={
          <>
            {mayWrite && (
              <ImportButton
                isDisabled={change !== null}
                onFile={(name, yaml) => {
                  // A change started while the file was read stays.
                  if (now.current.change !== null) return;
                  start(null, null);
                  setFile({ name, yaml, n: (files.current += 1) });
                }}
                onRefused={setNotice}
              />
            )}
            <Button variant="ghost" isDisabled={blocked} onPress={() => void exportYaml()}>
              <Icon name="square-arrow-out-up-right" />
              {tr('export')}
            </Button>
            {mayWrite && (
              <Button
                variant="primary"
                isDisabled={blocked}
                data-add=""
                onPress={() => {
                  add(null);
                }}
              >
                <Icon name="plus" />
                {tr('add')}
              </Button>
            )}
          </>
        }
      />
      {notice !== '' && <Notice>{notice}</Notice>}
      {late && <Notice>{tr('late', { old: policy.routedVersion, n: version })}</Notice>}
      {list.isError && (
        <Notice>
          {tc('contacts.list.failed')}
          <Button onPress={() => void list.refetch()}>{tc('contacts.list.retry')}</Button>
        </Notice>
      )}
      {list.data?.truncated === true && <Notice>{tr('cut')}</Notice>}
      {failed && (
        <Notice>
          {tr('uncounted')} {retry}
        </Notice>
      )}
      {file !== null && change === null && (
        <ImportFile
          file={file}
          answer={converted}
          onClose={() => {
            start(null, null);
          }}
        />
      )}
      {key === IMPORT && panel}
      <div className={cx(base['grid'], styles['grid'])}>
        <div className={cx(base['main'])}>
          <Section hue={HUES.routes} title={tr('list')} count={routes.length || null}>
            <div className={cx(base['main'])}>
              <RouteCard
                id=""
                to={to}
                owner={effective.ownerOfOrigin}
                lit={lit ? lit.get('') === true : undefined}
                how={[
                  ...(to.uid === null
                    ? []
                    : [tr(tree.receiver === undefined ? 'root.default' : 'root.chosen')]),
                  onePer(effective.groupBy),
                ]}
              >
                <h2 className={cx(base['sideTitle'], base['spacer'])}>{tr('root')}</h2>
                <span className={cx(base['meta'])}>
                  {countText(dest?.routes.find((r) => r.at.length === 0))}
                </span>
                {mayWrite && (
                  <Button
                    variant="ghost"
                    className={cx(base['quiet'])}
                    isDisabled={blocked}
                    aria-label={`${tr('edit')}: ${tr('root')}`}
                    onPress={() => {
                      edit(null, []);
                    }}
                  >
                    {tr('edit')}
                  </Button>
                )}
              </RouteCard>
              {key === '' && panel}
              {routes.length === 0 &&
                (mayWrite && known.complete && known.items.length === 0 ? (
                  <EmptyState title={tc('contacts.list.empty')}>
                    <Link
                      className={cx(base['link'])}
                      to={{
                        pathname: `/t/${tenant}/alerts/contact-points/new`,
                        search: contextSearchString(search),
                      }}
                    >
                      {tc('contacts.list.add')}
                    </Link>
                  </EmptyState>
                ) : (
                  <EmptyState title={tr('first')} />
                ))}
              {routes.length > 0 && (
                <RouteList
                  list={{
                    fixed: !mayWrite,
                    counts: dest?.routes ?? [],
                    point,
                    pending: key,
                    replace: change !== null && 'form' in change,
                    panel,
                    lit,
                    onVerb,
                  }}
                  routes={routes}
                  at={[]}
                  above={effective}
                />
              )}
              {dest?.scope === 'readable' && <p className={cx(base['hint'])}>{tr('partial')}</p>}
            </div>
          </Section>
          {mutes.length > 0 && (
            <Section hue={HUES.muted} title={tr('mutes')} count={mutes.length} isPadded>
              <ul className={cx(styles['list'])}>
                {mutes.map((m) => (
                  <li key={m.id}>
                    {m.name && <strong>{m.name}</strong>}
                    {tr('mute', {
                      source: matchersText(m.sourceMatchers),
                      target: matchersText(m.targetMatchers),
                    })}
                    {m.equal?.length ? tr('muteSame', { equal: m.equal.join(', ') }) : ''}
                  </li>
                ))}
              </ul>
            </Section>
          )}
        </div>
        <TryIt
          policy={policy}
          draft={draft && draft.tree}
          point={point}
          labels={dest?.labels ?? []}
          rule={param('rule')}
          renew={renew}
          onLit={setLit}
        />
      </div>
      {guard.dialog}
      {conflict !== null && change !== null && change.kind !== 'import' && (
        <ConflictDialog
          change={change}
          conflict={conflict}
          point={point}
          onDrop={cancel}
          onKeep={() => {
            start(changeOn(stored, change), null);
          }}
        />
      )}
    </div>
  );
}
