/**
 * The one change being made (#764 §4.3): its form, what it does before it is saved, and the save. A
 * save whose answer is lost is looked for in the policy before it is called lost.
 */
import { useEffect, useEffectEvent, useMemo, useRef, useState, type JSX } from 'react';
import {
  isApiError,
  PolicyConflictError,
  type ContactPointSummary,
  type NotificationPolicy,
  type PolicyRoute,
  type PolicyTree,
  type RoutingDestinations,
} from '../../../api/types';
import type { ContactError } from '../../../alerts/contacts/errors';
import { tc } from '../../../alerts/contacts/t';
import { landed, nodeAt, sameTree, type Change } from '../../../alerts/routing/change';
import { mapErrors } from '../../../alerts/routing/errors';
import { aboveOf } from '../../../alerts/routing/form';
import { numberOf, routeText } from '../../../alerts/routing/text';
import { tr } from '../../../alerts/routing/t';
import { useAnswer } from '../../../alerts/routing/useAnswer';
import { useApi } from '../../../app/providers';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import base from '../contacts/Contacts.module.css';
import { FormErrorSummary } from '../shared/FormErrorSummary';
import { Impact } from './Impact';
import { RouteForm } from './RouteForm';
import { Nobody } from './RouteRow';
import styles from './Routing.module.css';

const count = (r: PolicyRoute | undefined): number =>
  (r?.routes ?? []).reduce((n, x) => n + 1 + count(x), 0);

export function Pending(p: {
  readonly change: Change;
  readonly policy: NotificationPolicy;
  /** The policy with the change, and the changed route's place in it. */
  readonly tree: PolicyTree;
  readonly at: readonly number[];
  readonly points: readonly ContactPointSummary[];
  readonly labels: RoutingDestinations['labels'];
  readonly onChange: (c: Change) => void;
  readonly renew: (from?: NotificationPolicy) => Promise<void>;
  /** The policy stored, whether that changed it, and what the preview said of it. */
  readonly onSaved: (
    now: NotificationPolicy,
    changed: boolean,
    preview: RoutingDestinations | null,
  ) => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const api = useApi();
  const { change: c, policy, tree, at } = p;
  const form = 'form' in c ? c.form : null;
  const root = form !== null && at.length === 0;
  const el = useRef<HTMLDivElement>(null);
  const [refused, setRefused] = useState<readonly ContactError[]>([]);
  /** The fields the user has left: a preview's refusal shows on them. */
  const [left, setLeft] = useState<readonly string[]>([]);
  const [message, setMessage] = useState('');
  /** `asked`: Save waits for the preview. */
  const [saving, setSaving] = useState<'asked' | 'sent' | null>(null);
  const lost = useRef(false);

  const preview = useAnswer(
    JSON.stringify(tree),
    policy.version,
    (signal) => api.routingDestinations({ policy: tree }, signal),
    p.renew,
  );
  const { error, data } = preview;
  const invalid = isApiError(error, 'invalid');
  const failed = error !== null && !invalid;
  const early = useMemo(() => (isApiError(error) ? mapErrors(error.fields, at) : []), [error, at]);
  useEffect(() => {
    if (refused.length > 0) {
      el.current?.querySelector<HTMLElement>('[data-error-summary]')?.focus();
    }
  }, [refused]);

  const send = async (): Promise<void> => {
    setSaving('sent');
    setMessage('');
    const settle = async (now: NotificationPolicy): Promise<void> => {
      const mine = lost.current && landed(policy.policy, now.policy, c);
      if (mine || sameTree(now.policy, tree)) p.onSaved(now, true, null);
      else await p.renew(now);
    };
    try {
      const r = await api.savePolicy(policy.etag, tree);
      // After a failed check the last answer is about an earlier form.
      p.onSaved(r.policy, r.changed, error === null ? data : null);
      return;
    } catch (e) {
      if (e instanceof PolicyConflictError) await settle(e.current);
      else if (isApiError(e, 'network')) {
        lost.current = true;
        const now = await api.getPolicy().catch(() => null);
        if (now === null || now.version === policy.version) setMessage(tr('lost'));
        else await settle(now);
      } else if (isApiError(e, 'invalid') && e.fields.length > 0) {
        setRefused(mapErrors(e.fields, at));
      } else setMessage(tc('contacts.editor.failed', { message: (e as Error).message }));
    }
    setSaving(null);
  };
  const sendNow = useEffectEvent(send);
  // The preview is there: refused, it corrects the form; failed, the button says what it now does.
  const asked = saving === 'asked' && !preview.busy;
  if (asked && error !== null) {
    setSaving(null);
    if (invalid) setRefused(early);
  }
  const ready = asked && error === null;
  useEffect(() => {
    if (ready) void Promise.resolve().then(() => sendNow());
  }, [ready]);

  const here = data?.routes.find((r) => r.at.join() === at.join());
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Escape, and leaving a field, from the controls inside
    <div
      ref={el}
      role="group"
      tabIndex={-1}
      aria-label={
        root ? tr('root') : tr('route', { n: numberOf(at), what: routeText(nodeAt(tree, at)) })
      }
      className={cx(styles['pending'])}
      data-panel={c.kind}
      onBlur={(e) => {
        const at = e.target.closest<HTMLElement>('[data-field]')?.dataset['field'];
        if (at !== undefined) setLeft((l) => [...l, at.slice(1)]);
      }}
      onKeyDown={(e) => {
        // An open list takes the first Escape.
        const list = (e.target as Element).ariaExpanded === 'true';
        if (e.key === 'Escape' && !list && saving !== 'sent') p.onCancel();
      }}
    >
      {refused.length > 0 && (
        <FormErrorSummary
          errors={refused}
          onGo={(e) => {
            el.current
              ?.querySelector<HTMLElement>(`[data-field="|${e.field ?? ''}"] :is(input, button)`)
              ?.focus();
          }}
        />
      )}
      {form !== null && 'form' in c && (
        <div className={cx(base['main'])} inert={saving !== null}>
          <RouteForm
            form={form}
            root={root}
            above={aboveOf(tree, at)}
            points={p.points}
            labels={p.labels}
            errors={[...refused, ...early.filter((e) => left.includes(e.field ?? ''))]}
            onChange={(f, field) => {
              setMessage('');
              setRefused((r) => r.filter((e) => e.field?.startsWith(field) !== true));
              // Not refused until it is left again.
              setLeft((l) => l.filter((x) => !x.startsWith(field)));
              p.onChange({ ...c, form: { ...form, ...f } });
            }}
          />
          {here !== undefined && <Nobody why={here.nobody} name={here.contactPoint?.name} />}
        </div>
      )}
      {c.kind === 'delete' && (
        <p className={cx(base['dialogText'])}>
          {tr('deletes', { n: count(nodeAt(policy.policy, at)) })}
        </p>
      )}
      <Impact {...preview} />
      <div className={cx(base['dialogActions'])}>
        <p className={cx(base['message'])} role="status">
          {message}
        </p>
        <Button isDisabled={saving === 'sent'} onPress={p.onCancel}>
          {tr('cancel')}
        </Button>
        <Button
          variant="primary"
          isDisabled={saving !== null}
          onPress={() => {
            if (failed) void send();
            else setSaving('asked');
          }}
        >
          {tr(failed ? 'save.anyway' : `save.${c.kind}`)}
        </Button>
      </div>
    </div>
  );
}
