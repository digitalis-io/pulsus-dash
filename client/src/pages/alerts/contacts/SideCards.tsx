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
import { tc } from '../../../alerts/contacts/t';
import { t } from '../../../i18n/t';
import { Button } from '../../../kit/Button';
import { Checkbox } from '../../../kit/Checkbox';
import { cx } from '../../../kit/cx';
import { TextField } from '../../../kit/TextField';
import { HealthTag } from '../shared/HealthTag';
import { UsedByList } from '../shared/UsedByList';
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

const errorAt = (errors: readonly ContactError[], field: string): string | null =>
  errors.find((e) => e.uid === null && e.field === field)?.text ?? null;

export function DeliveryCard(p: {
  readonly delivery: DeliveryForm;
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
    const error = errorAt(p.errors, field);
    return (
      <div data-field={`|${field}`}>
        <Checkbox
          isSelected={p.delivery[member]}
          isDisabled={p.readOnly}
          onChange={(on) => {
            p.onChange({ [member]: on }, field);
          }}
        >
          {label}
        </Checkbox>
        {error !== null && <p className={cx(styles['fieldError'])}>{error}</p>}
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
          <p className={cx(styles['hint'])}>{tc('contacts.delivery.limitHint')}</p>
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
  readonly onChange: (role: Role, on: boolean) => void;
}): JSX.Element {
  const id = useId();
  return (
    <SideCard title={tc('contacts.roles.title')}>
      {ROLES.map((r) => {
        const holder = p.holders[r];
        const on = p.draft.roles[r];
        const error = errorAt(p.errors, `/${r}`);
        const taken = tc('contacts.roles.taken', { name: '\n' }).split('\n');
        return (
          <div key={r} className={cx(styles['role'])} data-field={`|/${r}`}>
            <Checkbox
              isSelected={on}
              isDisabled={p.readOnly || (holder !== undefined && !on)}
              aria-describedby={`${id}-${r}`}
              onChange={(v) => {
                p.onChange(r, v);
              }}
            >
              {tc(`contacts.role.${r}`)}
            </Checkbox>
            <p id={`${id}-${r}`} className={cx(styles['hint'], styles['indent'])}>
              {holder === undefined || error !== null ? (
                tc(`contacts.roles.${r}`)
              ) : (
                <>
                  {taken[0]}
                  <Link to={p.to(holder.uid)} className={cx(styles['link'])}>
                    {holder.name}
                  </Link>
                  {taken[1]}
                </>
              )}
            </p>
            {error !== null && (
              <p className={cx(styles['fieldError'], styles['indent'])}>{error}</p>
            )}
          </div>
        );
      })}
    </SideCard>
  );
}

const REFUSALS = ['mode', 'scheme', 'host', 'denied_cidr', 'cluster_cidr', 'redirect'] as const;

export function HealthCard({
  health,
}: {
  readonly health: NonNullable<ContactPoint['health']>;
}): JSX.Element {
  const reason = REFUSALS.find((r) => r === health.reason);
  return (
    <SideCard title={tc('contacts.health.title')}>
      <p className={cx(styles['line'])}>
        <HealthTag health={health.state} />
        {health.state !== 'unknown' && (
          <span className={cx(styles['hint'])}>
            {tc('contacts.health.counts', { ok: health.delivered, failed: health.failed })}
          </span>
        )}
      </p>
      {reason !== undefined && (
        <p className={cx(styles['hint'])}>
          {tc('contacts.health.refused', { reason: tc(`contacts.refusal.${reason}`) })}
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
      {p.failed ? (
        <div className={cx(styles['line'])}>
          <span className={cx(styles['hint'])}>{tc('contacts.usedBy.failed')}</span>
          <Button variant="ghost" className={cx(styles['quiet'])} onPress={p.onRetry}>
            {tc('contacts.list.retry')}
          </Button>
        </div>
      ) : p.usedBy === undefined ? (
        <p className={cx(styles['hint'])}>{t('app.loading')}</p>
      ) : p.usedBy.routes.length === 0 ? (
        <p className={cx(styles['hint'])}>{tc('contacts.usedBy.none')}</p>
      ) : (
        <UsedByList usedBy={p.usedBy} limit={5} tenant={p.tenant} search={p.search} />
      )}
    </SideCard>
  );
}
