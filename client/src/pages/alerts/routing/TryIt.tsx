/** Try it (#764 §4.6): one alert's way through the routes, as the server's matcher takes it. */
import { useQuery } from '@tanstack/react-query';
import { useEffect, useEffectEvent, useMemo, useRef, useState, type JSX } from 'react';
import {
  isApiError,
  type NotificationPolicy,
  type PolicyTree,
  type RoutingDestinations,
  type RoutingDestinationsRequest,
  type RoutingSimulation,
} from '../../../api/types';
import { tc } from '../../../alerts/contacts/t';
import { nodeAt } from '../../../alerts/routing/change';
import type { Matcher } from '../../../alerts/routing/form';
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
import { SuggestField } from '../../../kit/SuggestField';
import base from '../contacts/Contacts.module.css';
import { EMPTY, LabelRows } from './LabelRows';
import { NEW, RouteCard, type ListProps } from './RouteRow';
import styles from './Routing.module.css';

type Match = RoutingSimulation['matches'][number];

const STATE = 'pulsus_state';
/** The most labels asked about, `alertstate` with them. */
const MAX = 64;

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
  const [rows, setRows] = useState<readonly Matcher[]>([EMPTY]);
  /** The labels the chosen rule does not fix. */
  const [open, setOpen] = useState<readonly string[]>([]);
  const [failed, setFailed] = useState(false);
  /** The chosen rule, and the answer whose labels are in the rows. */
  const [chosen, setChosen] = useState<NonNullable<RoutingDestinationsRequest['rule']> | null>(
    null,
  );
  const [filled, setFilled] = useState<{ of: unknown; by: unknown }>({ of: null, by: null });
  /** The chosen rule has its notifications off. */
  const [quiet, setQuiet] = useState(false);
  const rules = useQuery({
    queryKey: ['routingRules', q],
    queryFn: ({ signal }) => api.listAlertRules(q === '' ? {} : { q }, signal),
    placeholderData: (old) => old,
  });

  const last = useRef('');
  const choose = async (uid: string): Promise<void> => {
    last.current = uid;
    setFailed(false);
    // Nothing of the rule before stands under this one's name.
    setQuiet(false);
    setOpen([]);
    setRows([EMPTY]);
    setChosen(null);
    try {
      const { title, severity, labels = {}, notify } = (await api.getAlertRule(uid)).spec;
      if (last.current !== uid) return;
      setQ(title);
      setQuiet(notify === false);
      setChosen({ uid, title, severity, labels });
    } catch {
      if (last.current === uid) setFailed(true);
    }
  };
  const follow = useEffectEvent(choose);
  useEffect(() => {
    if (rule !== undefined) void Promise.resolve().then(() => follow(rule));
  }, [rule]);

  /** What the chosen rule fixes and depends on: with the open change, or `apart` while refused. */
  const needs = useAnswer(
    chosen && JSON.stringify([chosen, draft]),
    policy.version,
    async (signal) => {
      const of = chosen === null ? {} : { rule: chosen };
      if (draft !== null) {
        try {
          const r = await api.routingDestinations({ ...of, policy: draft }, signal);
          return { ...r, apart: false };
        } catch (e) {
          if (!isApiError(e, 'invalid')) throw e;
        }
      }
      return { ...(await api.routingDestinations(of, signal)), apart: draft !== null };
    },
    p.renew,
  );
  const found = needs.busy ? undefined : needs.data?.rules[0];
  if (found !== undefined && found !== filled.by) {
    setFilled({ of: chosen, by: found });
    // First the labels the rule fixes; then, as the change goes on, only what it depends on.
    const kept =
      filled.of === chosen
        ? rows.filter((r) => r.value !== '' || !open.includes(r.name))
        : Object.entries(found.labels)
            .filter(([k]) => k !== 'alertstate')
            .map(([name, value]) => ({ name, op: '=' as const, value }));
    setOpen(found.depends);
    setRows([
      ...kept,
      ...found.depends
        .filter((k) => !kept.some((r) => r.name === k))
        .map((name) => ({ name, op: '=' as const, value: name === STATE ? 'firing' : '' })),
    ]);
  }
  /** What the user types takes the place of a rule that could not be read. */
  const typed = (): void => {
    setFailed(false);
    if (needs.error !== null) setChosen(null);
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
  const data = needs.error === null ? answer.data : null;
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
  const wrong = failed || needs.error !== null || (answer.error !== null && !unfinished);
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
    <section className={cx(base['card'], styles['try'])} aria-label={tr('try')} data-try="">
      <h2 className={cx(base['sideTitle'])}>{tr('try')}</h2>
      <SuggestField
        label={tr('try.rule')}
        value={q}
        items={(rules.data?.items ?? []).map((r) => ({ id: r.uid, text: r.title }))}
        onChange={(text) => {
          setQ(text);
          typed();
          setQuiet(false);
        }}
        onPick={(uid) => void choose(uid)}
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
        hint={(name) => (open.includes(name) ? tr(name === STATE ? 'try.state' : 'try.query') : '')}
        onChange={(r) => {
          setRows(r);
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
                if (failed) void choose(last.current);
                else (needs.error === null ? answer : needs).retry();
              }}
            >
              {tc('contacts.list.retry')}
            </Button>
          </p>
        )}
        {none && !wrong && <p className={cx(base['hint'])}>{tr('try.empty')}</p>}
        {unfinished && <p className={cx(base['hint'])}>{tr('try.fix')}</p>}
        {needs.data?.apart === true && <p className={cx(base['hint'])}>{tr('try.apart')}</p>}
        {(answer.busy || needs.busy) && data !== null && (
          <p className={cx(base['hint'])}>{tr('updating')}</p>
        )}
        {data !== null && (
          <>
            {quiet && <strong>{tr('try.quiet')}</strong>}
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
            {note !== null && <p className={cx(base['hint'])}>{tr(note, { n: policy.version })}</p>}
          </>
        )}
      </div>
    </section>
  );
}
