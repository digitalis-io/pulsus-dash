/**
 * The one change being made (#764 §4.3): its form, what it does before it is saved, and the save. A
 * save whose answer is lost is looked for in the policy before it is called lost.
 */
import {
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  isApiError,
  PolicyConflictError,
  type NotificationPolicy,
  type PolicyRoute,
  type PolicyTree,
  type RoutingDestinations,
} from '../../../api/types';
import type { ContactError } from '../../../alerts/contacts/errors';
import { tc } from '../../../alerts/contacts/t';
import { nodeAt, type Change } from '../../../alerts/routing/change';
import { mapErrors } from '../../../alerts/routing/errors';
import { aboveOf, effectiveIn } from '../../../alerts/routing/form';
import { numberOf, routeText, type Known } from '../../../alerts/routing/text';
import { tr } from '../../../alerts/routing/t';
import { useAnswer } from '../../../alerts/routing/useAnswer';
import { useApi } from '../../../app/providers';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { panelCard } from '../../../kit/panelCard';
import base from '../contacts/Contacts.module.css';
import { FormErrorSummary } from '../shared/FormErrorSummary';
import { Impact } from './Impact';
import { NOWHERE, Refusals } from './ImportPolicy';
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
  readonly known: Known;
  /** What an import changes. */
  readonly children?: ReactNode;
  readonly labels: RoutingDestinations['labels'];
  /** A save without an answer: the page looks for it in a newer version. */
  readonly onLost: (sent: Change) => void;
  /** A save is on its way: the page leaves a newer version alone until it is answered. */
  readonly onFlying: (on: boolean) => void;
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
  // An import has no fields: what is refused of it is said at once, with its place.
  const file = c.kind === 'import' ? c.file : null;
  const place = file === null ? at : NOWHERE;
  const el = useRef<HTMLDivElement>(null);
  const [refused, setRefused] = useState<readonly ContactError[]>([]);
  /** The fields the user has left: a preview's refusal shows on them. */
  const [left, setLeft] = useState<readonly string[]>([]);
  const pressing = useRef(false);
  /** The field a press has left: it counts as left once the press ends, if it is still there. */
  const leaving = useRef<string | null>(null);
  const [message, setMessage] = useState('');
  /** A version: Save was pressed on it and waits for the preview. `sent`: the save is on its way. */
  const [saving, setSaving] = useState<number | 'sent' | null>(null);

  const preview = useAnswer(
    JSON.stringify(tree),
    policy.version,
    (signal) => api.routingDestinations({ policy: tree }, signal),
    p.renew,
  );
  const { error, data } = preview;
  const invalid = isApiError(error, 'invalid');
  const failed = error !== null && !invalid;
  const early = useMemo(
    () => (isApiError(error) ? mapErrors(error.fields, place) : []),
    [error, place],
  );
  useEffect(() => {
    if (refused.length > 0) {
      el.current?.querySelector<HTMLElement>('[data-error-summary]')?.focus();
    }
  }, [refused]);

  const send = async (): Promise<void> => {
    setSaving('sent');
    setMessage('');
    p.onFlying(true);
    try {
      const r = await api.savePolicy(policy.etag, tree);
      p.onFlying(false);
      // Not asked again after a failure, the preview may be old.
      p.onSaved(r.policy, r.changed, error === null ? data : null);
      return;
    } catch (e) {
      p.onFlying(false);
      if (e instanceof PolicyConflictError) await p.renew(e.current);
      else if (isApiError(e, 'network')) {
        p.onLost(c);
        const now = await api.getPolicy().catch(() => null);
        if (now === null || now.version === policy.version) setMessage(tr('lost'));
        else await p.renew(now);
      } else if (isApiError(e, 'invalid') && e.fields.length > 0) {
        setRefused(mapErrors(e.fields, place));
      } else setMessage(tc('contacts.editor.failed', { message: (e as Error).message }));
    }
    setSaving(null);
  };
  const sendNow = useEffectEvent(send);
  // The preview is there: refused, it corrects the form; failed, the button says what it now does.
  // On another version, which the user has not seen, Save is for them to press again.
  if (typeof saving === 'number' && saving !== policy.version) setSaving(null);
  const asked = saving === policy.version && !preview.busy;
  if (asked && error !== null) {
    setSaving(null);
    if (invalid) setRefused(early);
  }
  const ready = asked && error === null;
  useEffect(() => {
    if (ready) void Promise.resolve().then(() => sendNow());
  }, [ready]);

  // Only from an answer about the form as it is.
  const here = preview.busy ? undefined : data?.routes.find((r) => r.at.join() === at.join());
  const above = aboveOf(tree, at);
  const gone = file === null ? [] : invalid ? early : refused;
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Escape, and leaving a field, from the controls inside
    <div
      ref={el}
      role="group"
      tabIndex={-1}
      aria-label={
        c.kind === 'import'
          ? c.file.name
          : root
            ? tr('root')
            : tr('route', { n: numberOf(at), what: routeText(nodeAt(tree, at)) })
      }
      className={cx(panelCard, styles['pending'])}
      data-panel={c.kind}
      onBlur={(e) => {
        const at = e.target.closest<HTMLElement>('[data-field]')?.dataset['field'];
        if (at === undefined) return;
        leaving.current = at.slice(1);
        const leave = (): void => {
          const field = leaving.current;
          leaving.current = null;
          if (field !== null) setLeft((l) => [...l, field]);
        };
        // An error takes room: shown during a press, it would move the button from under it.
        if (!pressing.current) leave();
        else {
          window.addEventListener('pointerup', () => window.setTimeout(leave, 0), { once: true });
        }
      }}
      onPointerDownCapture={() => {
        pressing.current = true;
        const up = (): void => {
          pressing.current = false;
        };
        window.addEventListener('pointerup', up, { once: true });
        window.addEventListener('pointercancel', up, { once: true });
      }}
      onKeyDown={(e) => {
        // An open list takes the first Escape.
        const list = (e.target as Element).ariaExpanded === 'true';
        if (e.key === 'Escape' && !list && saving !== 'sent') p.onCancel();
      }}
    >
      {file === null && refused.length > 0 && (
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
            above={above}
            known={p.known}
            labels={p.labels}
            errors={[...refused, ...early.filter((e) => left.includes(e.field ?? ''))]}
            onChange={(f, field) => {
              setMessage('');
              setRefused((r) => r.filter((e) => e.field?.startsWith(field) !== true));
              // Not refused until it is left again.
              setLeft((l) => l.filter((x) => !x.startsWith(field)));
              if (leaving.current?.startsWith(field) === true) leaving.current = null;
              p.onChange({ ...c, form: { ...form, ...f } });
            }}
          />
          {here !== undefined && (
            <Nobody
              why={here.nobody}
              name={here.contactPoint?.name}
              owner={effectiveIn(above, nodeAt(tree, at) ?? {}).ownerOfOrigin}
            />
          )}
        </div>
      )}
      {p.children}
      {c.kind === 'delete' && (
        <p className={cx(base['dialogText'])}>
          {tr('deletes', { n: count(nodeAt(policy.policy, at)) })}
        </p>
      )}
      {gone.length > 0 ? (
        <div role="alert">
          <strong>{tr('import.stale', { name: file?.name ?? '' })}</strong>
          <Refusals errors={gone} />
        </div>
      ) : (
        <Impact {...preview} />
      )}
      <div className={cx(base['dialogActions'])}>
        <p className={cx(base['message'])} role="status">
          {message}
        </p>
        <Button variant="ghost" isDisabled={saving === 'sent'} onPress={p.onCancel}>
          {tr('cancel')}
        </Button>
        <Button
          variant="primary"
          isDisabled={saving !== null || gone.length > 0}
          onPress={() => {
            if (failed) void send();
            else setSaving(policy.version);
          }}
        >
          {tr(failed ? 'save.anyway' : `save.${c.kind}`)}
        </Button>
      </div>
    </div>
  );
}
