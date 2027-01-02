/** A row of the audit log (ENT-018): who did what, and when. It opens with the exact change, and where that came from. */
import { useQuery } from '@tanstack/react-query';
import { useId, type JSX, type ReactNode } from 'react';
import type { AuditEntry } from '../../../api/audit';
import { useApi } from '../../../app/providers';
import { formatDate, formatTime } from '../../../i18n/format';
import { Button } from '../../../kit/Button';
import { ButtonLink } from '../../../kit/ButtonLink';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { BOARD_LINK_STATE } from '../../../shell/SidebarBoards';
import { sentences, type When } from '../../shared/history/changeText';
import { Mark, type RowKind } from '../../shared/history/Mark';
import { At, Fact, More, Who } from '../../shared/history/Parts';
import rows from '../../shared/history/Rows.module.css';
import type { AuditParams } from '../../../state/useAuditParams';
import styles from './Audit.module.css';
import { refusedLines, refusedOf } from './refused';
import { beside, pageOf, place, sentence } from './auditText';
import { exactly } from './exactly';
import { tau } from './words';

export interface AuditContext extends When {
  /** The id of who looks. */
  readonly self: string;
  /** The address of a page below the tenant. */
  readonly to: (path: string) => { readonly pathname: string; readonly search: string };
  readonly filter: (p: Partial<AuditParams>) => void;
  /** Puts the focus on the list, when what had it goes. */
  readonly toList: () => void;
}

const MARKS: Readonly<Record<AuditEntry['change'], RowKind>> = {
  create: 'create',
  change: 'save',
  delete: 'delete',
  restore: 'undelete',
  alert: 'alert',
  access: 'access',
  system: 'system',
};

/** Words without a tile. */
const Plain = ({ text }: { readonly text: string }): JSX.Element => (
  <span className={cx(rows['text'])} title={text}>
    {text}
  </span>
);

function What({ entry: e, context }: { entry: AuditEntry; context: AuditContext }): JSX.Element {
  const api = useApi();
  const facts = sentences(e.facts?.items ?? [], context);
  // The list has all of it.
  const refused = refusedOf(e);
  const isAsked = !e.withheld && refused === null && facts.length === 0 && e.hasDiff;
  const q = useQuery({
    queryKey: ['auditEntry', e.id],
    queryFn: async ({ signal }) => (await api.audit()).entry(e.id, signal),
    enabled: isAsked,
    // An entry never changes; what may be told of it does.
    staleTime: 60_000,
  });
  // What the list was told may be older: by now the masks may be out of order.
  if (e.withheld || (isAsked && q.data?.withheld === true)) return <p>{tau('withheld.silence')}</p>;
  if (isAsked && q.data === undefined)
    return q.isError ? (
      <p role="alert">{tau('entry.failed')}</p>
    ) : (
      <p aria-busy="true">{tau('loading')}</p>
    );
  const words =
    refused !== null
      ? refusedLines(refused, context.timeZone)
      : facts.length > 0
        ? []
        : exactly(q.data?.diff, e, context);
  const more = e.facts?.more ?? 0;
  return (
    <ul className={cx(rows['list'])}>
      {facts.map((s, i) => (
        <li key={i}>
          <Fact s={s} />
        </li>
      ))}
      {words.map((w, i) => (
        <li key={i}>
          <Plain text={w} />
        </li>
      ))}
      {more > 0 && <li className={cx(rows['rest'])}>{tau('more', { n: more })}</li>}
    </ul>
  );
}

function Opened({ entry: e, context }: { entry: AuditEntry; context: AuditContext }): JSX.Element {
  const ms = Date.parse(e.at);
  const { actor, token, resource } = e;
  const page = pageOf(resource, context.self);
  const about: readonly (readonly [string, ReactNode])[] = [
    [tau('when'), `${formatDate(ms, context.timeZone)}, ${formatTime(ms, context.timeZone)}`],
    ...(e.address === undefined || refusedOf(e) !== null
      ? []
      : [[tau('from'), e.address] as const]),
    ...(resource.owner === undefined
      ? []
      : [
          [
            tau(resource.exists === false ? 'areaOf.last' : 'areaOf.now'),
            resource.owner.name || tau('unknown'),
          ] as const,
        ]),
    ...(token === undefined ? [] : [[tau('withToken'), token.name ?? token.id] as const]),
    ...(resource.id === '' ? [] : [[tau('id'), resource.id] as const]),
    ...(e.requestId === undefined ? [] : [[tau('request'), e.requestId] as const]),
  ];
  const { id: who } = actor;
  return (
    <>
      <What entry={e} context={context} />
      <dl className={cx(styles['about'])}>
        {about.map(([name, value]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <div className={cx(styles['does'])}>
        {page !== null && (
          <ButtonLink
            to={context.to(page)}
            {...(resource.kind === 'board' ? { state: BOARD_LINK_STATE } : {})}
          >
            {tau('openIt')}
          </ButtonLink>
        )}
        {resource.id !== '' && (
          <Button
            onPress={() => {
              context.toList();
              const isOwn = resource.subject !== undefined;
              context.filter({
                subject: resource.subject ?? '',
                resource: isOwn ? '' : `${resource.kind}:${resource.id}`,
              });
            }}
          >
            {tau('onlyThis')}
          </Button>
        )}
        {who !== undefined && (
          <Button
            onPress={() => {
              context.toList();
              context.filter({ actor: who });
            }}
          >
            {tau('onlyWho', { name: actor.name })}
          </Button>
        )}
      </div>
    </>
  );
}

export function AuditRow({
  entry: e,
  context,
  isOpen,
  toggle,
}: {
  readonly entry: AuditEntry;
  readonly context: AuditContext;
  readonly isOpen: boolean;
  readonly toggle: () => void;
}): JSX.Element {
  const id = useId();
  const facts = sentences(e.facts?.items ?? [], context);
  const [first] = facts;
  const left = facts.length - 1 + (e.facts?.more ?? 0);
  const aside = beside(e, context);
  const where = place(e.resource);
  const kind = e.action.endsWith('.refused') ? 'refused' : MARKS[e.change];
  return (
    <li
      className={cx(rows['item'])}
      data-kind={kind}
      data-entry={e.id}
      data-open={isOpen ? '' : undefined}
    >
      <div className={cx(rows['row'])}>
        <Button
          variant="ghost"
          className={cx(rows['fold'])}
          aria-label={`${tau(isOpen ? 'hide' : 'show')}: ${sentence(e)}`}
          aria-expanded={isOpen}
          {...(isOpen ? { 'aria-controls': id } : {})}
          onPress={toggle}
        >
          <Icon name={isOpen ? 'chevron-down' : 'chevron-right'} />
        </Button>
        <Mark kind={kind} />
        <span />
        <div className={cx(rows['what'])}>
          <span className={cx(rows['fact'], rows['main'], rows['plain'])}>
            <Plain text={sentence(e)} />
          </span>
          {(first !== undefined || aside !== '') && (
            <span className={cx(rows['aside'])}>
              {first === undefined ? <Plain text={aside} /> : <Fact s={first} />}
            </span>
          )}
          {left > 0 && (
            <More
              label={tau('more', { n: left })}
              isOpen={isOpen}
              controls={id}
              onPress={toggle}
              isSecond
            />
          )}
          {where !== '' && (
            <span className={cx(rows['aside'])}>
              <Plain text={where} />
            </span>
          )}
        </div>
        <Who author={e.actor} context={context} />
        <At to={e.at} context={context} />
      </div>
      {isOpen && (
        <div id={id} className={cx(rows['facts'], styles['opened'])}>
          <Opened entry={e} context={context} />
        </div>
      )}
    </li>
  );
}
