/**
 * Alerts › Silences (ALR-077, ALR-078): what is muted now, what will be, what repeats and what is over; who made it and why; and to
 * extend, end, change or repeat each. Who may not silence sees the same without the buttons.
 */
import type { JSX, ReactNode } from 'react';
import { MenuTrigger } from 'react-aria-components';
import { Link, useNavigate } from 'react-router';
import type { Silence } from '../../../api/silences';
import { useCan } from '../../../app/can';
import { useSession } from '../../../app/providers';
import { preloadRoute } from '../../../app/routeModules';
import { HUES } from '../../../alerts/hues';
import { useActs, type Acts } from '../../../alerts/silences/acts';
import { isSoon, useEnded, useNow, useSilences } from '../../../alerts/silences/reads';
import { namesOf } from '../../../alerts/silences/scope';
import { useAhead } from '../../../alerts/silences/serverClock';
import { tn, ts } from '../../../alerts/silences/t';
import { fromSchedule, windowsIn, type When } from '../../../alerts/silences/when';
import {
  dayTextCap,
  everyText,
  longText,
  momentText,
  monthName,
  repeatTimes,
  timesText,
  weekdayShort,
  windowText,
  zoneText,
} from '../../../alerts/silences/words';
import { dateOf, DAY, localOf } from '../../../alerts/silences/zoned';
import { formatHourMinute } from '../../../i18n/format';
import { Bar } from '../../../kit/Bar';
import { Button } from '../../../kit/Button';
import { ButtonLink } from '../../../kit/ButtonLink';
import { cx } from '../../../kit/cx';
import { EmptyState } from '../../../kit/EmptyState';
import { Icon } from '../../../kit/Icon';
import { Menu, MenuItem } from '../../../kit/Menu';
import { panelCard } from '../../../kit/panelCard';
import { Popover } from '../../../kit/Popover';
import litRow from '../../../kit/row.module.css';
import { usePageTitle } from '../../../shell/PageTitle';
import { useShellRoute } from '../../../shell/useShellRoute';
import { contextSearchString } from '../../../state/contextSearch';
import { useTimeContext } from '../../../state/useTimeContext';
import { StateEncoding } from '../../../theme/stateEncoding';
import pages from '../../pages.module.css';
import styles from './List.module.css';
import { Pic, Placed, Tokens, Tray, type Glyph } from './parts';

interface Ctx {
  readonly now: number;
  readonly zone: string;
  readonly may: boolean;
  readonly acts: Acts;
  /** The address of the form for this silence. */
  readonly pathTo: (s: Silence, how: 'change' | 'copy') => string;
  readonly copy: (s: Silence) => void;
  readonly me: string;
}

const initials = (name: string): string =>
  name
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w.charAt(0).toUpperCase())
    .join('');

/** Who made it: their name, with their initials for the eye. */
function Who(p: { readonly s: Silence; readonly c: Ctx }): JSX.Element {
  const { createdBy: by } = p.s;
  const isMe = by.id !== undefined && by.id === p.c.me;
  return (
    <span className={cx(styles['who'])}>
      <span className={cx(styles['avatar'])} aria-hidden="true">
        {initials(by.name)}
      </span>
      <span className={cx(styles['whoName'])}>
        {isMe ? ts('by.you') : ts('by', { who: by.name })}
      </span>
    </span>
  );
}

function What(p: { readonly s: Silence }): JSX.Element {
  return <Tokens scope={p.s.scope ?? {}} refs={p.s.refs} names={namesOf(p.s.refs)} />;
}

const whenOf = (s: Silence, zone: string): When | null =>
  s.schedule === undefined ? null : fromSchedule(s.schedule, zone);

/** How it repeats, at the times of its own zone, which is said when it isn't the person's. */
function repeatText(w: When, c: Ctx): string {
  if (w.repeat === null) return '';
  const times = repeatTimes(w.repeat);
  const text = `${everyText(w.repeat)}, ${times}`;
  return w.zone === c.zone ? text : `${text} ${zoneText(w.zone)}`;
}

function IconLink(p: {
  readonly to: string;
  readonly icon: Glyph;
  readonly label: string;
}): JSX.Element {
  return (
    <Link
      to={p.to}
      className={cx(styles['iconLink'])}
      aria-label={p.label}
      title={p.label}
      onPointerEnter={() => {
        preloadRoute('silenceForm');
      }}
    >
      <Pic name={p.icon} />
    </Link>
  );
}

const named = (what: string, s: Silence): string => ts('more.name', { what, reason: s.reason });

function Changes(p: { readonly s: Silence; readonly c: Ctx }): JSX.Element {
  const { s, c } = p;
  return (
    <>
      <IconLink to={c.pathTo(s, 'change')} icon="pencil" label={named(ts('change'), s)} />
      <IconLink to={c.pathTo(s, 'copy')} icon="copy" label={named(ts('copy'), s)} />
    </>
  );
}

/** Ends one that holds now; of a repeating one it asks what. */
function EndButton(p: { readonly s: Silence; readonly c: Ctx }): JSX.Element {
  const { s, c } = p;
  const label = named(ts('end'), s);
  const again = (): void => {
    c.copy(s);
  };
  if (s.schedule?.repeat === undefined) {
    return (
      <Button
        aria-label={label}
        isDisabled={c.acts.busy === s.uid}
        onPress={() => {
          c.acts.end(s, 'all', again);
        }}
      >
        {ts('end')}
      </Button>
    );
  }
  const w = whenOf(s, c.zone);
  const end = s.window?.end ?? c.now;
  const next = w === null ? undefined : windowsIn(w, c.now, end, end + 800 * DAY, 1)[0];
  return (
    <MenuTrigger>
      <Button aria-label={label} isDisabled={c.acts.busy === s.uid}>
        {ts('end')}
      </Button>
      <Popover placement="bottom start">
        <Menu>
          <MenuItem
            id="window"
            textValue={ts('end.this')}
            onAction={() => {
              c.acts.end(s, 'window');
            }}
          >
            <span className={cx(styles['choice'])}>
              {ts('end.this')}
              <small>
                {next === undefined
                  ? ts('end.this.last')
                  : ts('end.this.next', { time: momentText(next.start, c.now, c.zone) })}
              </small>
            </span>
          </MenuItem>
          <MenuItem
            id="all"
            textValue={ts('end.all')}
            onAction={() => {
              c.acts.end(s, 'all', again);
            }}
          >
            <span className={cx(styles['choice'])}>
              {ts('end.all')}
              <small>{ts('end.all.note')}</small>
            </span>
          </MenuItem>
        </Menu>
      </Popover>
    </MenuTrigger>
  );
}

/** One that holds now. */
function ActiveCard(p: { readonly s: Silence; readonly c: Ctx }): JSX.Element {
  const { s, c } = p;
  const w = s.window ?? { start: c.now, end: c.now };
  const soon = isSoon(s, c.now);
  const when = whenOf(s, c.zone);
  const gone = Math.max(0, Math.min(1, (c.now - w.start) / Math.max(1, w.end - w.start)));
  const isOnce = s.schedule?.repeat === undefined;
  return (
    <li
      className={cx(
        panelCard,
        styles['card'],
        soon && litRow['litCard'],
        soon && StateEncoding.degraded.className,
      )}
      data-silence={s.uid}
      data-soon={soon ? '' : undefined}
    >
      <p className={cx(styles['left'])}>
        <b>{longText(w.end - c.now)}</b>
        <span>{ts(soon ? 'left.firing' : 'left')}</span>
      </p>
      <p className={cx(styles['span'])} title={windowText(w, c.now, c.zone)}>
        <span>{ts('since', { time: momentText(w.start, c.now, c.zone) })}</span>
        <span className={cx(styles['bar'])} aria-hidden="true" data-gone="">
          <Placed at={{ '--share': gone }} />
        </span>
        <span>{ts('until', { time: momentText(w.end, c.now, c.zone) })}</span>
      </p>
      <h3 className={cx(styles['reason'])}>{s.reason}</h3>
      <What s={s} />
      {when?.repeat != null && (
        <p className={cx(styles['quiet'], styles['repeats'])}>
          <Pic name="repeat" />
          {repeatText(when, c)}
        </p>
      )}
      <p className={cx(styles['counts'])}>
        <span>{s.muting === 0 ? ts('muting.none') : tn('muting', s.muting)}</span>
        <Who s={s} c={c} />
      </p>
      {c.may && (
        <div className={cx(styles['actions'])}>
          {isOnce &&
            ([30, 60] as const).map((min) => (
              <Button
                key={min}
                aria-label={named(ts(`more.${min}`), s)}
                isDisabled={c.acts.busy === s.uid}
                onPress={() => {
                  c.acts.extend(s, min);
                }}
              >
                {ts(`more.${min}`)}
              </Button>
            ))}
          <EndButton s={s} c={c} />
          <span className={cx(styles['spacer'])} />
          <Changes s={s} c={c} />
        </div>
      )}
    </li>
  );
}

function Row(p: {
  readonly s: Silence;
  readonly c: Ctx;
  readonly before?: ReactNode;
  readonly time: string;
  readonly note: string;
  readonly actions: ReactNode;
}): JSX.Element {
  const { s, c } = p;
  return (
    <li className={cx(styles['row'])} data-silence={s.uid}>
      {p.before}
      <div className={cx(styles['main'])}>
        <h3 className={cx(styles['rowReason'])}>{s.reason}</h3>
        <What s={s} />
      </div>
      <p className={cx(styles['time'])}>
        <b>{p.time}</b>
        <small>{p.note}</small>
      </p>
      <Who s={s} c={c} />
      {c.may && <div className={cx(styles['rowActions'])}>{p.actions}</div>}
    </li>
  );
}

const CancelButton = ({ s, c }: { readonly s: Silence; readonly c: Ctx }): JSX.Element => (
  <Button
    variant="ghost"
    className={cx(styles['iconLink'])}
    aria-label={named(ts('cancel'), s)}
    isDisabled={c.acts.busy === s.uid}
    onPress={() => {
      c.acts.end(s, 'all', () => {
        c.copy(s);
      });
    }}
  >
    <Pic name="x" />
  </Button>
);

function DatePic(p: { readonly ms: number; readonly zone: string }): JSX.Element {
  const d = dateOf(localOf(p.ms, p.zone).day);
  return (
    <span className={cx(styles['date'])} aria-hidden="true">
      <small>{monthName(d.month)}</small>
      <b>{d.date}</b>
    </span>
  );
}

function PlannedRow({ s, c }: { readonly s: Silence; readonly c: Ctx }): JSX.Element {
  const w = s.window ?? { start: s.last, end: s.last };
  return (
    <Row
      s={s}
      c={c}
      before={<DatePic ms={w.start} zone={c.zone} />}
      time={dayTextCap(w.start, c.now, c.zone)}
      note={timesText(w, c.now, c.zone)}
      actions={
        <>
          <CancelButton s={s} c={c} />
          <Changes s={s} c={c} />
        </>
      }
    />
  );
}

function RepeatRow({ s, c }: { readonly s: Silence; readonly c: Ctx }): JSX.Element {
  const next = s.window ?? { start: s.last, end: s.last };
  const w = whenOf(s, c.zone);
  const r = w?.repeat ?? null;
  if (w === null || r === null) return <PlannedRow s={s} c={c} />;
  const isElsewhere = w.zone !== c.zone;
  const times = isElsewhere ? `${repeatTimes(r)} ${zoneText(w.zone)}` : repeatTimes(r);
  const nextText = ts('next', {
    time: isElsewhere
      ? momentText(next.start, c.now, c.zone)
      : dayTextCap(next.start, c.now, c.zone).replace(/^T/, 't'),
  });
  return (
    <Row
      s={s}
      c={c}
      before={
        r.unit === 'week' && r.every === 1 ? (
          <span className={cx(styles['days'])} aria-hidden="true">
            {[0, 1, 2, 3, 4, 5, 6].map((d) => (
              <span key={d} data-on={r.weekdays.includes(d) ? '' : undefined}>
                {weekdayShort(d).charAt(0)}
              </span>
            ))}
          </span>
        ) : (
          <DatePic ms={next.start} zone={c.zone} />
        )
      }
      time={everyText(r)}
      note={`${times}, ${nextText}`}
      actions={
        <>
          <CancelButton s={s} c={c} />
          <Changes s={s} c={c} />
        </>
      }
    />
  );
}

function EndedRow({ s, c }: { readonly s: Silence; readonly c: Ctx }): JSX.Element {
  const by = s.endedBy;
  const how =
    s.endedAt === undefined || by === undefined
      ? ts('ended.ran')
      : by.id !== undefined && by.id === c.me
        ? ts('ended.you')
        : ts('ended.by', { who: by.name });
  return (
    <Row
      s={s}
      c={c}
      time={`${dayTextCap(s.last, c.now, c.zone)} ${formatHourMinute(s.last, c.zone)}`}
      note={how}
      actions={
        s.scope !== undefined && (
          <ButtonLink to={c.pathTo(s, 'copy')} aria-label={named(ts('again'), s)}>
            <Icon name="copy" />
            {ts('again')}
          </ButtonLink>
        )
      }
    />
  );
}

const None = ({ children }: { readonly children: ReactNode }): JSX.Element => (
  <p className={cx(styles['none'])}>{children}</p>
);

export function SilencesPage(): JSX.Element {
  usePageTitle(ts('title'));
  const { tenant } = useShellRoute();
  const { search, timeZone } = useTimeContext();
  const session = useSession();
  const navigate = useNavigate();
  const now = useNow();
  const ahead = useAhead();
  const may = useCan('alert.silence');
  const acts = useActs();
  const open = useSilences('open');
  const ended = useEnded();
  const base = `/t/${tenant}/alerts/silences`;
  const pathTo = (s: Silence, how: 'change' | 'copy'): string =>
    how === 'change'
      ? `${base}/${s.uid}${contextSearchString(search)}`
      : `${base}/new${contextSearchString(search, [['copy', s.uid]])}`;
  const c: Ctx = {
    now,
    zone: timeZone,
    may,
    acts,
    pathTo,
    copy: (s) => {
      void navigate(pathTo(s, 'copy'));
    },
    me: session.user.id,
  };

  const all = open.data ?? [];
  const active = all.filter((s) => s.state === 'active');
  const planned = all.filter((s) => s.state === 'planned');
  const byStart = (a: Silence, b: Silence): number =>
    (a.window?.start ?? 0) - (b.window?.start ?? 0);
  const once = planned.filter((s) => s.schedule?.repeat === undefined).sort(byStart);
  const repeats = planned.filter((s) => s.schedule?.repeat !== undefined).sort(byStart);
  const unreadable = all.filter((s) => s.state === 'unreadable');
  active.sort((a, b) => (a.window?.end ?? 0) - (b.window?.end ?? 0));
  const over = ended.data?.pages.flatMap((p) => p.items) ?? [];

  /** Nothing of any kind, and nothing ever was. */
  const isBare =
    all.length === 0 && ended.data !== undefined && !ended.isError && over.length === 0;

  if (open.isPending) {
    return (
      <p className={cx(pages['muted'])} aria-busy="true">
        {ts('loading')}
      </p>
    );
  }
  if (open.data === undefined) {
    return (
      <div className={cx(styles['notice'])} role="alert">
        <p>{ts('failed')}</p>
        <Button onPress={() => void open.refetch()}>{ts('retry')}</Button>
      </div>
    );
  }
  return (
    <div className={cx(styles['page'])} data-silences="">
      <Bar
        label={ts('actions')}
        chosen={!may && <p className={cx(styles['viewer'])}>{ts('viewer')}</p>}
        actions={
          may && (
            <ButtonLink
              variant="primary"
              to={{ pathname: `${base}/new`, search: contextSearchString(search) }}
              onPointerEnter={() => {
                preloadRoute('silenceForm');
              }}
            >
              <Icon name="plus" />
              {ts('new')}
            </ButtonLink>
          )
        }
      />
      {open.isError && (
        <div className={cx(styles['notice'])} role="alert">
          <p>{ts('old', { time: momentText(open.dataUpdatedAt - ahead, now, timeZone) })}</p>
          <Button onPress={() => void open.refetch()}>{ts('retry')}</Button>
        </div>
      )}
      {unreadable.length > 0 && (
        <div className={cx(styles['notice'], StateEncoding.degraded.className)} role="alert">
          <p>{tn('list.unreadable', unreadable.length)}</p>
          <ul>
            {unreadable.map((s) => (
              <li key={s.uid}>
                <b>{s.reason}</b> <Who s={s} c={c} />
                {may && (
                  <Button
                    aria-label={named(ts('end'), s)}
                    isDisabled={acts.busy === s.uid}
                    onPress={() => {
                      acts.end(s, 'all');
                    }}
                  >
                    {ts('end')}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {isBare ? (
        <EmptyState title={ts('list.now.none')} />
      ) : (
        <>
          <Tray hue={HUES.muted} title={ts('list.now')} name="now" count={active.length || null}>
            {active.length === 0 ? (
              <p className={cx(styles['fine'], StateEncoding.ok.className)}>
                <Pic name="check" />
                {ts('list.now.none')}
              </p>
            ) : (
              <ul className={cx(styles['cards'])}>
                {active.map((s) => (
                  <ActiveCard key={s.uid} s={s} c={c} />
                ))}
              </ul>
            )}
          </Tray>
          <div className={cx(styles['pair'])}>
            <Tray
              isPadded
              hue={HUES.time}
              title={ts('list.planned')}
              name="planned"
              count={once.length || null}
            >
              {once.length === 0 ? (
                <None>{ts('list.planned.none')}</None>
              ) : (
                <ul className={cx(styles['rows'])}>
                  {once.map((s) => (
                    <PlannedRow key={s.uid} s={s} c={c} />
                  ))}
                </ul>
              )}
            </Tray>
            <Tray
              isPadded
              hue={HUES.repeats}
              title={ts('list.repeats')}
              name="repeats"
              count={repeats.length || null}
            >
              {repeats.length === 0 ? (
                <None>{ts('list.repeats.none')}</None>
              ) : (
                <ul className={cx(styles['rows'])}>
                  {repeats.map((s) => (
                    <RepeatRow key={s.uid} s={s} c={c} />
                  ))}
                </ul>
              )}
            </Tray>
          </div>
          <Tray
            isPadded
            hue={HUES.past}
            title={ts('list.ended')}
            name="ended"
            count={
              over.length === 0 ? null : `${String(over.length)}${ended.hasNextPage ? '+' : ''}`
            }
          >
            {ended.isError && over.length === 0 ? (
              <div className={cx(styles['none'])} role="alert">
                <p>{ts('list.ended.failed')}</p>
                <Button onPress={() => void ended.refetch()}>{ts('retry')}</Button>
              </div>
            ) : over.length === 0 ? (
              <None>{ts(ended.isPending ? 'loading' : 'list.ended.none')}</None>
            ) : (
              <ul className={cx(styles['rows'])}>
                {over.map((s) => (
                  <EndedRow key={s.uid} s={s} c={c} />
                ))}
              </ul>
            )}
            {ended.hasNextPage && (
              <div className={cx(styles['more'])}>
                <Button
                  isDisabled={ended.isFetchingNextPage}
                  onPress={() => void ended.fetchNextPage()}
                >
                  {ts('list.more')}
                </Button>
              </div>
            )}
          </Tray>
        </>
      )}
    </div>
  );
}
