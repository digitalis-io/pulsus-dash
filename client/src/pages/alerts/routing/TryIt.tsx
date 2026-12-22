/** Try it (#764 §4.6): one alert's way through the routes, as the server's matcher takes it. */
import { useQuery } from '@tanstack/react-query';
import { useEffect, useEffectEvent, useMemo, useRef, useState, type JSX } from 'react';
import type {
  ContactPointSummary,
  NotificationPolicy,
  PolicyTree,
  RoutingDestinations,
  RoutingSimulation,
} from '../../../api/types';
import { tc } from '../../../alerts/contacts/t';
import { nodeAt } from '../../../alerts/routing/change';
import type { Matcher } from '../../../alerts/routing/form';
import { matchersText, numberOf, onePer, pointOf, routeText } from '../../../alerts/routing/text';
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

const STATE = 'pulsus_state';
/** The most labels asked about, `alertstate` with them. */
const MAX = 64;

export function TryIt(p: {
  readonly policy: NotificationPolicy;
  /** The policy with the pending change; null: none. */
  readonly draft: PolicyTree | null;
  readonly points: readonly ContactPointSummary[];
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
  const rules = useQuery({
    queryKey: ['routingRules', q],
    queryFn: ({ signal }) => api.listAlertRules(q === '' ? {} : { q }, signal),
    placeholderData: (old) => old,
  });

  /** Fills in the labels a rule fixes, then an empty one for each it depends on. */
  const last = useRef('');
  const choose = async (uid: string): Promise<void> => {
    last.current = uid;
    setFailed(false);
    try {
      const { title, severity, labels = {} } = (await api.getAlertRule(uid)).spec;
      const answer = await api.routingDestinations({
        ...(draft === null ? {} : { policy: draft }),
        rule: { uid, title, severity, labels },
      });
      const found = answer.rules[0];
      if (last.current !== uid || found === undefined) return;
      setQ(title);
      setOpen(found.depends);
      setRows(
        [
          ...Object.entries(found.labels).filter(([k]) => k !== 'alertstate'),
          ...found.depends.map((k) => [k, k === STATE ? 'firing' : ''] as const),
        ].map(([name, value]) => ({ name, op: '=', value })),
      );
    } catch {
      setFailed(true);
    }
  };
  const follow = useEffectEvent(choose);
  useEffect(() => {
    if (rule !== undefined) void Promise.resolve().then(() => follow(rule));
  }, [rule]);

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
  const { data } = answer;
  const tree = data?.tree ?? {};
  const lit = useMemo(
    () =>
      data &&
      new Map(
        data.trace.map((s) => [
          s.depth === 0 ? '' : (nodeAt(data.tree, s.at)?.id ?? NEW),
          s.matched,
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
  const wrong = failed || answer.error !== null;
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
        onChange={setQ}
        onPick={(uid) => void choose(uid)}
      />
      <LabelRows
        rows={rows}
        labels={p.labels}
        hint={(name) => (open.includes(name) ? tr(name === STATE ? 'try.state' : 'try.query') : '')}
        onChange={setRows}
      />
      <div className={cx(base['field'])} role="status" aria-busy={answer.busy}>
        {wrong && (
          <p className={cx(base['line'])}>
            {tr('unchecked')}
            <Button
              className={cx(base['quiet'])}
              onPress={() => {
                if (failed) void choose(last.current);
                else answer.retry();
              }}
            >
              {tc('contacts.list.retry')}
            </Button>
          </p>
        )}
        {none && !wrong && <p className={cx(base['hint'])}>{tr('try.empty')}</p>}
        {data !== null && (
          <>
            <h3 className={cx(base['sideTitle'])}>{tr('try.goes')}</h3>
            {data.matches.map((m) => (
              <RouteCard
                key={m.at.join()}
                id="-"
                to={pointOf(p.points, m.receiver.ref === '@default' ? null : m.receiver.ref)}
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
