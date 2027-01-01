/** Try it (#764 §4.6): one alert's way through the routes, as the server's matcher takes it. */
import { useQuery } from '@tanstack/react-query';
import { useEffect, useEffectEvent, useMemo, useRef, useState, type JSX } from 'react';
import {
  isApiError,
  type NotificationPolicy,
  type PolicyTree,
  type RoutingDestinations,
  type RoutingSimulation,
} from '../../../api/types';
import { tc } from '../../../alerts/contacts/t';
import { HUES } from '../../../alerts/hues';
import { nodeAt } from '../../../alerts/routing/change';
import {
  matchersText,
  numberOf,
  onePer,
  routeText,
  type Point,
} from '../../../alerts/routing/text';
import { tr } from '../../../alerts/routing/t';
import { useAnswer } from '../../../alerts/routing/useAnswer';
import { useApi } from '../../../app/providers';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Section } from '../../../kit/Section';
import { SuggestField } from '../../../kit/SuggestField';
import base from '../contacts/Contacts.module.css';
import { EMPTY, LabelRows, type Row } from './LabelRows';
import { NEW, RouteCard, type ListProps } from './RouteRow';
import styles from './Routing.module.css';

type Match = RoutingSimulation['matches'][number];

const STATE = 'pulsus_state';
/** The most labels asked about, `alertstate` with them. */
const MAX = 64;

const BLANK: readonly Row[] = [{ ...EMPTY, key: '' }];

/** The labels a rule fixes, then those it depends on: empty, for the user to fill in. */
const labelsOf = (d: RoutingDestinations | null): ReadonlyMap<string, string> => {
  const { labels = {}, depends = [] } = d?.rules[0] ?? {};
  return new Map([
    ...Object.entries(labels).filter(([k]) => k !== 'alertstate'),
    ...depends.map((k) => [k, k === STATE ? 'firing' : ''] as const),
  ]);
};

export function TryIt(p: {
  readonly policy: NotificationPolicy;
  /** The policy with the pending change; null: none. */
  readonly draft: PolicyTree | null;
  readonly point: (receiver: string | null) => Point;
  readonly labels: RoutingDestinations['labels'];
  /** The rule a link names. */
  readonly rule: string | undefined;
  readonly renew: () => Promise<void>;
  readonly onLit: (lit: ListProps['lit']) => void;
}): JSX.Element {
  const api = useApi();
  const { policy, draft, rule, onLit } = p;
  const [q, setQ] = useState('');
  /** The text was typed since the rule was chosen: its title does not replace it. */
  const [own, setOwn] = useState(false);
  const [rows, setRows] = useState<readonly Row[]>(BLANK);
  const keys = useRef(0);
  /** The rule chosen, and which choice it was. */
  const [chosen, setChosen] = useState<{ readonly uid: string; readonly n: number } | null>(null);
  const rules = useQuery({
    queryKey: ['routingRules', q],
    queryFn: ({ signal }) => api.listAlertRules(q === '' ? {} : { q }, signal),
    placeholderData: (old) => old,
    refetchOnWindowFocus: 'always',
  });

  /**
   * The chosen rule as it is now, with what it fixes and what it depends on: with the open change, or
   * `apart` from it while the server refuses it.
   */
  const needs = useAnswer(
    chosen && JSON.stringify([chosen, draft]),
    policy.version,
    async (signal) => {
      const uid = chosen?.uid ?? '';
      const { title, severity, labels = {}, notify } = (await api.getAlertRule(uid, signal)).spec;
      const of = { rule: { uid, title, severity, labels } };
      const more = { title, quiet: notify === false, n: (keys.current += 1) };
      if (draft !== null) {
        try {
          const r = await api.routingDestinations({ ...of, policy: draft }, signal);
          return { ...r, ...more, apart: false };
        } catch (e) {
          if (!isApiError(e, 'invalid')) throw e;
        }
      }
      const r = await api.routingDestinations(of, signal);
      return { ...r, ...more, apart: draft !== null };
    },
    p.renew,
  );
  /** The answer whose labels are in the rows. */
  const [filled, setFilled] = useState<typeof needs.data>(null);
  const open = filled?.rules[0]?.depends ?? [];
  if (!needs.busy && needs.data !== null && needs.data !== filled) {
    const [was, now] = [labelsOf(filled), labelsOf(needs.data)];
    setFilled(needs.data);
    if (!own) setQ(needs.data.title);
    // What the user typed, added or removed stays so. A label as the last answer had it follows the
    // rule, in its place; one that is no longer needed goes, and one that is new comes last.
    setRows([
      ...rows.flatMap((r) => {
        if (filled === null && r.name === '' && r.value === '') return [];
        if (was.get(r.name) !== r.value) return [r];
        const value = now.get(r.name);
        return value === undefined ? [] : [{ ...r, value }];
      }),
      ...[...now]
        .filter(([name]) => !was.has(name) && !rows.some((r) => r.name === name))
        .map(([name, value]) => ({
          name,
          op: '=' as const,
          value,
          key: `${name}#${String(needs.data?.n)}`,
        })),
    ]);
  }
  const choose = (uid: string): void => {
    // Nothing of the rule before stands under this one's name.
    setFilled(null);
    setRows(BLANK);
    setOwn(false);
    setChosen({ uid, n: (keys.current += 1) });
  };
  const follow = useEffectEvent(choose);
  useEffect(() => {
    if (rule !== undefined) void Promise.resolve(rule).then(follow);
  }, [rule]);
  /** Deleted, or not the user's to read any more: its labels stay, to be answered for. */
  const gone = isApiError(needs.error, 'notFound') || isApiError(needs.error, 'forbidden');
  /** What the user types takes the place of a rule that could not be read. */
  const typed = (): void => {
    if (gone || (needs.error !== null && filled === null)) setChosen(null);
  };

  const labels = Object.fromEntries(
    rows
      .filter((r) => r.name !== '' && r.value !== '')
      .slice(0, MAX - 1)
      .map((r) => [r.name, r.value]),
  );
  const none = Object.keys(labels).length === 0;
  const answer = useAnswer(
    none ? null : JSON.stringify([labels, draft]),
    policy.version,
    async (signal) => ({
      ...(await api.simulateRouting(
        {
          labels: { ...labels, alertstate: 'firing' },
          ...(draft === null ? { version: 'head' as const } : { policy: draft }),
        },
        signal,
      )),
      // The tree it is about: a change typed meanwhile moves the routes.
      tree: draft ?? policy.policy,
    }),
    p.renew,
  );
  // Without the labels the rule depends on, an answer would read as the whole one.
  const data = needs.error === null || needs.data !== null || gone ? answer.data : null;
  const tree = data?.tree ?? {};
  const lit = useMemo(
    () =>
      data &&
      new Map(
        data.trace.map((s) => [
          s.depth === 0 ? '' : (nodeAt(data.tree, s.at)?.id ?? NEW),
          // Every alert comes by what matches no route; it is lit when the alert stays there.
          s.depth === 0 ? data.matches.some((m) => m.at.length === 0) : s.matched,
        ]),
      ),
    [data],
  );
  useEffect(() => {
    onLit(lit);
  }, [lit, onLit]);

  const steps = data?.trace.slice(1) ?? [];
  const stepText = (s: RoutingSimulation['trace'][number]): string => {
    if (s.matched) return tr('try.matched');
    if (s.failed === undefined) {
      const parent = s.at.slice(0, -1).join();
      const took = steps.findLast((x) => x.matched && x.at.slice(0, -1).join() === parent);
      return tr('try.notTried', { n: numberOf(took?.at ?? []) });
    }
    const { matcher, value } = s.failed;
    const m = nodeAt(tree, s.at)?.matchers?.find(
      (x) => x.name + x.op + JSON.stringify(x.value) === matcher,
    );
    return tr('try.needs', {
      matcher: m === undefined ? matcher : matchersText([m]),
      value: value ?? tr('try.nothing'),
    });
  };
  const unfinished = draft !== null && isApiError(answer.error, 'invalid');
  const wrong = (needs.error !== null && !gone) || (answer.error !== null && !unfinished);
  const without = rows.filter((r) => r.value === '' && open.includes(r.name)).map((r) => r.name);
  /** Where a match sends, by what the answer itself knows of the contact point. */
  const target = ({ ref, uid, name, missing }: Match['receiver']): Point => {
    const to = p.point(ref === '@default' ? null : ref);
    if (missing) return { ...to, why: ref === '@default' ? 'no_default' : 'missing' };
    return to.why === 'no_default' || to.why === 'missing'
      ? { uid, name: name ?? ref, kind: '' }
      : to;
  };
  const note =
    data?.draft === true
      ? 'try.draft'
      : policy.routedVersion < policy.version
        ? 'try.version'
        : null;

  return (
    <div className={cx(styles['try'])}>
      <Section hue={HUES.labels} title={tr('try')} data-try="" isPadded>
        <div className={cx(styles['fields'])}>
          <SuggestField
            label={tr('try.rule')}
            value={q}
            items={(rules.data?.items ?? []).map((r) => ({ id: r.uid, text: r.title }))}
            onChange={(text) => {
              setQ(text);
              setOwn(true);
              typed();
            }}
            onPick={choose}
          />
          {rules.isError && (
            <p className={cx(base['line'], base['hint'])}>
              {tr('try.rules')}
              <Button className={cx(base['quiet'])} onPress={() => void rules.refetch()}>
                {tc('contacts.list.retry')}
              </Button>
            </p>
          )}
          <LabelRows
            rows={rows}
            labels={p.labels}
            hint={(name) =>
              open.includes(name) ? tr(name === STATE ? 'try.state' : 'try.query') : ''
            }
            onChange={(r) => {
              setRows(
                r.map((x) =>
                  x.key === undefined ? { ...x, key: `#${String((keys.current += 1))}` } : x,
                ),
              );
              typed();
            }}
          />
          <div className={cx(base['field'])} role="status" aria-busy={answer.busy || needs.busy}>
            {wrong && (
              <p className={cx(base['line'])}>
                {tr('unchecked')}
                <Button
                  className={cx(base['quiet'])}
                  onPress={() => {
                    if (needs.error !== null) needs.retry();
                    if (answer.error !== null) answer.retry();
                  }}
                >
                  {tc('contacts.list.retry')}
                </Button>
              </p>
            )}
            {none && !wrong && <p className={cx(base['hint'])}>{tr('try.empty')}</p>}
            {unfinished && <p className={cx(base['hint'])}>{tr('try.fix')}</p>}
            {gone && <p className={cx(base['hint'])}>{tr('try.gone')}</p>}
            {needs.data?.apart === true && <p className={cx(base['hint'])}>{tr('try.apart')}</p>}
            {(answer.busy || needs.busy) && data !== null && (
              <p className={cx(base['hint'])}>{tr('updating')}</p>
            )}
            {data !== null && (
              <>
                {filled?.quiet === true && !gone && q === filled.title && (
                  <strong>{tr('try.quiet')}</strong>
                )}
                <h3 className={cx(base['sideTitle'])}>{tr('try.goes')}</h3>
                {without.length > 0 && (
                  <p className={cx(base['hint'])}>
                    {tr('try.without', { labels: without.join(', ') })}
                  </p>
                )}
                {data.matches.map((m) => (
                  <RouteCard
                    key={m.at.join()}
                    id="-"
                    to={target(m.receiver)}
                    owner={m.ownerOfOrigin}
                    how={[
                      ...(m.at.length === 0 ? [tr('try.root')] : []),
                      onePer(m.groupBy),
                      tr('try.wait', { s: m.timings.groupWaitMs / 1000 }),
                    ]}
                  />
                ))}
                {data.inhibition.inhibitedBy !== null && (
                  <strong>{tr('try.muted', { name: data.inhibition.inhibitedBy.name })}</strong>
                )}
                {data.inhibition.scope === 'readable' && (
                  <p className={cx(base['hint'])}>{tr('try.readable')}</p>
                )}
                <ol className={cx(styles['list'])}>
                  {steps.map((s) => (
                    <li key={s.at.join()} data-on={s.matched}>
                      {numberOf(s.at)} {routeText(nodeAt(tree, s.at))}
                      <span className={cx(base['hint'])}>{stepText(s)}</span>
                    </li>
                  ))}
                </ol>
                {note !== null && (
                  <p className={cx(base['hint'])}>{tr(note, { n: policy.version })}</p>
                )}
              </>
            )}
          </div>
        </div>
      </Section>
    </div>
  );
}
