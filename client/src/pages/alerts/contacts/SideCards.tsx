/** The editor's right column (#763 §4.2): delivery settings, roles, health and what uses it. */
import { useId, type JSX, type ReactNode } from 'react';
import { Link, type To } from 'react-router';
import type { ContactPoint, ContactPointSummary, ContactPointUsedBy } from '../../../api/types';
import {
  ROLES,
  type ContactDraft,
  type DeliveryForm,
  type Role,
} from '../../../alerts/contacts/draft';
import type { ContactError } from '../../../alerts/contacts/errors';
import { incidentNames } from '../../../alerts/contacts/kinds';
import { tc } from '../../../alerts/contacts/t';
import {
  failureText,
  healthMark,
  hourText,
  markedNames,
  weekText,
} from '../../../alerts/contacts/week';
import { t } from '../../../i18n/t';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { TextField } from '../../../kit/TextField';
import { useTimeContext } from '../../../state/useTimeContext';
import { HealthTag } from '../shared/HealthTag';
import { UsedByList } from '../shared/UsedByList';
import { CheckField } from './CheckField';
import styles from './Contacts.module.css';

function SideCard(p: { readonly title: string; readonly children: ReactNode }): JSX.Element {
  const id = useId();
  return (
    <section className={cx(styles['card'])} aria-labelledby={id}>
      <h2 id={id} className={cx(styles['sideTitle'])}>
        {p.title}
      </h2>
      {p.children}
    </section>
  );
}

/** Managed by the deployment: this app does not edit it. */
export const PROVISIONED = 'provisioning:';

const errorAt = (errors: readonly ContactError[], field: string): string | null =>
  errors.find((e) => e.uid === null && e.field === field)?.text ?? null;

export function DeliveryCard(p: {
  readonly delivery: DeliveryForm;
  /** The kinds whose incidents close only on a resolve, by name: send resolved is on for good. '' none. */
  readonly incidents: string;
  readonly errors: readonly ContactError[];
  readonly readOnly: boolean;
  readonly limits: ContactPoint['limitsState'];
  readonly onChange: (d: Partial<DeliveryForm>, field: string) => void;
}): JSX.Element {
  const number = (
    member: 'retries' | 'timeoutSeconds' | 'count' | 'intervalSeconds',
    field: string,
    label: string,
  ): JSX.Element => (
    <div data-field={`|${field}`}>
      <TextField
        label={label}
        mono
        inputMode="numeric"
        autoComplete="off"
        isReadOnly={p.readOnly}
        value={p.delivery[member]}
        onChange={(v) => {
          p.onChange({ [member]: v }, field);
        }}
        error={errorAt(p.errors, field)}
      />
    </div>
  );
  const check = (member: 'sendResolved' | 'rateLimit', label: string): JSX.Element => {
    const field = `/delivery/${member}`;
    const locked = member === 'sendResolved' && p.incidents !== '';
    const error = errorAt(p.errors, field);
    return (
      <div data-field={`|${field}`}>
        <CheckField
          isSelected={p.delivery[member] || locked}
          isDisabled={p.readOnly || locked}
          {...(locked ? { hint: tc('contacts.incidents.resolved', { name: p.incidents }) } : {})}
          onChange={(on) => {
            p.onChange({ [member]: on }, field);
          }}
          error={error}
        >
          {label}
        </CheckField>
      </div>
    );
  };
  return (
    <SideCard title={tc('contacts.delivery.title')}>
      <div className={cx(styles['pair'])}>
        {number('retries', '/delivery/retries', tc('contacts.delivery.retries'))}
        {number('timeoutSeconds', '/delivery/timeoutSeconds', tc('contacts.delivery.timeout'))}
      </div>
      {check('sendResolved', tc('contacts.delivery.sendResolved'))}
      {check('rateLimit', tc('contacts.delivery.rateLimit'))}
      {p.delivery.rateLimit && (
        <>
          <div className={cx(styles['pair'])}>
            {number('count', '/delivery/rateLimit/count', tc('contacts.delivery.count'))}
            {number(
              'intervalSeconds',
              '/delivery/rateLimit/intervalSeconds',
              tc('contacts.delivery.interval'),
            )}
          </div>
          <p className={cx(styles['hint'])}>
            {p.incidents === ''
              ? tc('contacts.delivery.limitHint')
              : tc('contacts.incidents.limit', { name: p.incidents })}
          </p>
          {p.limits !== undefined && p.limits !== 'active' && (
            <p className={cx(styles['hint'])}>{tc('contacts.delivery.limitsPending')}</p>
          )}
        </>
      )}
    </SideCard>
  );
}

export function RolesCard(p: {
  readonly draft: ContactDraft;
  readonly holders: Readonly<Partial<Record<Role, ContactPointSummary>>>;
  readonly errors: readonly ContactError[];
  readonly readOnly: boolean;
  readonly to: (uid: string) => To;
  /** Asks before a holder's role is moved here; absent where it cannot be. */
  readonly onMove?: ((role: Role) => void) | undefined;
  readonly onChange: (role: Role, on: boolean) => void;
}): JSX.Element {
  const incidents = incidentNames(p.draft.integrations);
  return (
    <SideCard title={tc('contacts.roles.title')}>
      {ROLES.map((r) => {
        const holder = p.holders[r];
        const on = p.draft.roles[r];
        const error = errorAt(p.errors, `/${r}`);
        const barred = r === 'isHeartbeat' && incidents !== '';
        const taken = tc('contacts.roles.taken', { name: '\n' }).split('\n');
        return (
          <div key={r} data-field={`|/${r}`}>
            <CheckField
              isSelected={on}
              isDisabled={p.readOnly || ((holder !== undefined || barred) && !on)}
              onChange={(v) => {
                p.onChange(r, v);
              }}
              error={error}
              hint={
                barred && error === null ? (
                  tc('contacts.incidents.heartbeat', { name: incidents })
                ) : holder === undefined || error !== null ? (
                  tc(`contacts.roles.${r}`)
                ) : (
                  <>
                    {taken[0]}
                    <Link to={p.to(holder.uid)} className={cx(styles['link'])}>
                      {holder.name}
                    </Link>
                    {taken[1]}
                  </>
                )
              }
            >
              {tc(`contacts.role.${r}`)}
            </CheckField>
            {p.onMove !== undefined &&
              holder !== undefined &&
              !on &&
              !barred &&
              holder.managedBy?.startsWith(PROVISIONED) !== true && (
                <div className={cx(styles['line'], styles['indent'])}>
                  <Button
                    variant="ghost"
                    className={cx(styles['quiet'])}
                    aria-label={tc('contacts.move.label', { role: tc(`contacts.role.${r}`) })}
                    onPress={() => {
                      p.onMove?.(r);
                    }}
                  >
                    {tc('contacts.move')}
                  </Button>
                </div>
              )}
          </div>
        );
      })}
    </SideCard>
  );
}

export function HealthCard({
  health,
  integrations,
  readAt,
}: {
  readonly health: NonNullable<ContactPoint['health']>;
  readonly integrations: ContactPoint['integrations'];
  readonly readAt: number;
}): JSX.Element {
  const { timeZone } = useTimeContext();
  // Absent from a replica of an earlier release: then the last hour stands alone.
  const week = health.week;
  // A save's answer has no health, so this one can be older than `integrations`.
  const marked = markedNames(
    integrations,
    (week?.integrations ?? []).filter((i) => i.lastFailed).map((i) => i.uid),
  );
  const mark = healthMark(health, marked !== null);
  const last = week?.lastFailure;
  const failing = integrations.find((i) => i.uid === last?.integration && i.kind === last.kind);
  return (
    <SideCard title={tc('contacts.health.title')}>
      <p className={cx(styles['line'])} data-line="">
        <HealthTag mark={mark} kinds={marked?.length ? [marked.join(', ')] : []} />
      </p>
      {mark !== 'unknown' && (
        <p className={cx(styles['record'])} data-line="">
          {hourText(health)}
        </p>
      )}
      {week !== undefined && (
        <p className={cx(styles['record'])} data-line="">
          {weekText(week, readAt, timeZone)}
        </p>
      )}
      {week !== undefined && last !== undefined && week.failed > 0 && (
        <p className={cx(styles['hint'])} data-line="">
          {failureText(
            last,
            failing !== undefined && 'settings' in failing ? failing.settings : undefined,
          )}
        </p>
      )}
    </SideCard>
  );
}

export function UsedByCard(p: {
  readonly usedBy: ContactPointUsedBy | undefined;
  readonly failed: boolean;
  readonly tenant: string;
  readonly search: string;
  readonly onRetry: () => void;
}): JSX.Element {
  return (
    <SideCard title={tc('contacts.usedBy.title')}>
      {p.failed && (
        <div className={cx(styles['line'])}>
          <span className={cx(styles['hint'])}>{tc('contacts.usedBy.failed')}</span>
          <Button variant="ghost" className={cx(styles['quiet'])} onPress={p.onRetry}>
            {tc('contacts.list.retry')}
          </Button>
        </div>
      )}
      {p.usedBy === undefined ? (
        !p.failed && <p className={cx(styles['hint'])}>{t('app.loading')}</p>
      ) : p.usedBy.routes.length === 0 ? (
        <p className={cx(styles['hint'])}>{tc('contacts.usedBy.none')}</p>
      ) : (
        <UsedByList usedBy={p.usedBy} limit={5} tenant={p.tenant} search={p.search} />
      )}
    </SideCard>
  );
}
