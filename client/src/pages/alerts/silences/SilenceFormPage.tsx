/**
 * Making or changing a silence on a page of its own (ALR-077, ALR-078): what it covers, when it holds, with the week and the other
 * silences in it, what it mutes now, and why. `?copy=` starts a new one with what another has.
 */
import { useMemo, useState, type JSX } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import type { Silence, SilenceScope } from '../../../api/silences';
import { isApiError } from '../../../api/types';
import { useActs } from '../../../alerts/silences/acts';
import { atOnceText, isLater, saveLabel } from '../../../alerts/silences/label';
import { useNow, useSilence, useSilences } from '../../../alerts/silences/reads';
import { useSaving } from '../../../alerts/silences/saving';
import { namesOf } from '../../../alerts/silences/scope';
import { ts } from '../../../alerts/silences/t';
import {
  again,
  fromSchedule,
  holdsUntil,
  newWhen,
  toSchedule,
  type When,
} from '../../../alerts/silences/when';
import { zoneText } from '../../../alerts/silences/words';
import { MIN } from '../../../alerts/silences/zoned';
import { partOf, wrongText } from '../../../alerts/silences/wrong';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { usePageTitle } from '../../../shell/PageTitle';
import { useShellRoute } from '../../../shell/useShellRoute';
import { contextSearchString } from '../../../state/contextSearch';
import { useTimeContext } from '../../../state/useTimeContext';
import pages from '../../pages.module.css';
import { useUnsavedGuard } from '../shared/useUnsavedGuard';
import styles from './Form.module.css';
import { Doubtful } from './Doubtful';
import { MutedNow } from './MutedNow';
import { Tray } from './parts';
import { firstShown, WeekCalendar, WeekSteps } from './WeekCalendar';
import { WhatFields, WhatSearch } from './WhatFields';
import { WhenFields } from './WhenFields';
import { SaveButton, WhyFields, WhyNeeded } from './WhyFields';

interface Start {
  readonly scope: SilenceScope;
  readonly when: When;
  readonly reason: string;
}

function Editor(p: {
  readonly start: Start;
  /** The silence that is changed. */
  readonly of: Silence | null;
  /** The silence that this one is made from. */
  readonly from: Silence | null;
  readonly notice: string | null;
  /** Begins again with a silence as it is now, or a new one from it. */
  readonly restart: (s: Silence, how: 'change' | 'copy') => void;
}): JSX.Element {
  const { start, of } = p;
  const { tenant } = useShellRoute();
  const { search } = useTimeContext();
  const navigate = useNavigate();
  const now = useNow();
  const acts = useActs();
  const [scope, setScope] = useState(start.scope);
  const [when, setWhen] = useState(start.when);
  const [reason, setReason] = useState(start.reason);
  const [q, setQ] = useState('');
  const [named, setNamed] = useState<ReadonlyMap<string, string>>(new Map());
  const [first, setFirst] = useState(() => firstShown(start.when, now));
  const refs = useMemo(() => (of ?? p.from)?.refs ?? [], [of, p.from]);
  const names = useMemo(() => new Map([...namesOf(refs), ...named]), [refs, named]);
  const present = useSilences('open');
  const others = present.data?.filter((s) => s.uid !== of?.uid) ?? [];

  // What wasn't touched goes back as it was read: also a scope with a part that is gone or masked.
  const same = JSON.stringify(when) === JSON.stringify(start.when);
  const schedule = same && of?.schedule !== undefined ? of.schedule : toSchedule(when);
  const dirty =
    !same || reason !== start.reason || JSON.stringify(scope) !== JSON.stringify(start.scope);
  const guard = useUnsavedGuard(dirty, ts('leave.body'));
  const list = { pathname: `/t/${tenant}/alerts/silences`, search: contextSearchString(search) };
  const saving = useSaving({
    body: { scope, schedule, reason },
    of,
    onSaved: (s) => {
      acts.saved(s, of === null);
      guard.allow();
      void navigate(list);
    },
  });
  const { counted } = saving;
  const part = partOf(counted.wrong) ?? partOf(saving.error);
  const wrong = part === null ? null : wrongText(counted.wrong ?? saving.error);
  const begun = of?.state === 'active';
  // Its time would be now, but somebody ended it: the server starts no other before that one's end, however it is changed.
  const endedUntil = of === null || begun ? null : holdsUntil(start.when, now);
  const next = counted.fresh ? counted.shown?.windows[0] : undefined;
  const isLaterThere = of !== null && next !== undefined && next.start > now + MIN;
  const zone = useTimeContext().timeZone;
  const isOtherZone = when.zone !== zone;
  const zoneNote = ts(isOtherZone ? 'when.zone.other' : 'when.zone', { zone: when.zone });
  const shown = { first, set: setFirst };
  return (
    <div className={cx(styles['page'])} data-silence-form="">
      {guard.dialog}
      {p.notice !== null && (
        <p className={cx(styles['notice'])} role="status">
          {p.notice}
        </p>
      )}
      <div className={cx(styles['columns'])}>
        <Tray
          icon="tag"
          title={ts('form.what')}
          name="what"
          className={cx(styles['what'])}
          right={<WhatSearch value={q} onChange={setQ} />}
        >
          <WhatFields
            scope={scope}
            refs={refs}
            names={names}
            need={saving.need === 'what'}
            q={q}
            onChange={setScope}
            onName={(key, title) => {
              setNamed(new Map([...named, [key, title]]));
            }}
          />
          {part === 'what' && (
            <p className={cx(styles['partWrong'], styles['atFoot'])} role="alert">
              {wrong}
            </p>
          )}
        </Tray>
        <Tray
          icon="calendar"
          title={ts('form.when')}
          name="when"
          className={cx(styles['when'])}
          right={
            <>
              <span className={cx(styles['zone'])} title={zoneNote}>
                {zoneText(when.zone)}
              </span>
              <WeekSteps shown={shown} zone={when.zone} now={now} />
            </>
          }
        >
          {isOtherZone && <p className={cx(styles['elsewhere'])}>{zoneNote}</p>}
          <div className={cx(styles['whenTop'])}>
            <WhenFields
              when={when}
              now={now}
              begun={begun}
              lengths
              onChange={(w) => {
                setWhen(w);
                // What was changed comes in sight.
                const day = firstShown(w, now);
                if (day < first || day >= first + 6) setFirst(day);
              }}
            />
          </div>
          {part === 'when' && (
            <p className={cx(styles['partWrong'])} role="alert">
              {wrong}
            </p>
          )}
          <Doubtful read={present} now={now} zone={zone} />
          <WeekCalendar
            when={when}
            now={now}
            begun={begun}
            notBefore={endedUntil ?? now}
            reason={reason}
            others={others}
            shown={shown}
            onChange={setWhen}
          />
        </Tray>
        <Tray icon="bell-off" title={ts('form.mutes')} name="mutes" className={cx(styles['mutes'])}>
          <MutedNow counted={counted} now={now} later={isLater(when, now)} page />
        </Tray>
        <Tray
          icon="message"
          title={ts('form.why')}
          name="why"
          className={cx(styles['reasonCard'])}
          right={<WhyNeeded saving={saving} />}
        >
          <WhyFields value={reason} saving={saving} onChange={setReason} />
          <div className={cx(styles['saveIn'])}>
            <SaveButton
              saving={saving}
              label={of === null ? saveLabel(when, now) : ts('save.change')}
              icon={of === null ? 'bell-off' : 'check'}
              atOnce={
                begun || endedUntil !== null || isLaterThere
                  ? null
                  : atOnceText(when, now, of === null)
              }
              onStale={() => {
                if (saving.stale !== null) p.restart(saving.stale, 'change');
              }}
              onOver={() => {
                if (of !== null) p.restart(of, 'copy');
              }}
            />
          </div>
        </Tray>
      </div>
    </div>
  );
}

/** What the form starts with, from a silence. */
function startOfSilence(s: Silence, how: 'change' | 'copy', zone: string, now: number): Start {
  const when = s.schedule === undefined ? newWhen(zone) : fromSchedule(s.schedule, zone);
  return {
    scope: s.scope ?? {},
    when: how === 'copy' ? again(when, now) : when,
    reason: s.reason,
  };
}

export function SilenceFormPage(): JSX.Element {
  const { uid } = useParams();
  const { tenant } = useShellRoute();
  const { rest, timeZone, search } = useTimeContext();
  const now = useNow();
  const copy = rest.find(([k]) => k === 'copy')?.[1];
  const wanted = uid ?? copy;
  const read = useSilence(wanted);
  /** After a restart: with which silence, and how. */
  const [other, setOther] = useState<{
    readonly s: Silence;
    readonly how: 'change' | 'copy';
    readonly n: number;
  } | null>(null);
  usePageTitle(ts(uid === undefined ? 'form.new' : 'form.change'));

  // Once what it starts with is there it stays, whatever the time or the address does.
  const [first, setFirst] = useState<{
    readonly key: string;
    readonly start: Start;
    readonly of: Silence | null;
    readonly from: Silence | null;
    readonly notice: string | null;
  } | null>(null);
  const s = other?.s ?? read.data;
  const key = `${uid ?? ''} ${copy ?? ''} ${String(other?.n ?? 0)}`;
  if (first?.key !== key && (wanted === undefined || s !== undefined)) {
    if (s === undefined) {
      setFirst({
        key,
        start: { scope: {}, when: newWhen(timeZone), reason: '' },
        of: null,
        from: null,
        notice: null,
      });
    } else {
      // One that is over can't be opened again.
      const how = other?.how ?? (uid === undefined || s.state === 'ended' ? 'copy' : 'change');
      setFirst({
        key,
        start: startOfSilence(s, how, timeZone, now),
        of: how === 'change' ? s : null,
        from: how === 'copy' ? s : null,
        notice: uid !== undefined && how === 'copy' ? ts('wrong.isOver') : null,
      });
    }
  }

  const toList = (
    <Link
      className={cx(pages['link'])}
      to={{ pathname: `/t/${tenant}/alerts/silences`, search: contextSearchString(search) }}
    >
      {ts('title')}
    </Link>
  );
  if (read.isError && s === undefined) {
    return (
      <div className={cx(pages['page'])}>
        <div className={cx(styles['unread'])} role="alert">
          <p>{isApiError(read.error, 'notFound') ? ts('wrong.gone') : ts('failed')}</p>
          <div>
            <Button onPress={() => void read.refetch()}>{ts('retry')}</Button>
            {toList}
          </div>
        </div>
      </div>
    );
  }
  if (first?.key !== key) {
    return (
      <p className={cx(pages['muted'])} aria-busy="true">
        {ts('loading')}
      </p>
    );
  }
  if (first.of?.state === 'unreadable') {
    return (
      <div className={cx(pages['page'])}>
        <div className={cx(styles['unread'])} role="alert">
          <p>{ts('wrong.unreadable')}</p>
          <div>{toList}</div>
        </div>
      </div>
    );
  }
  return (
    <Editor
      key={key}
      start={first.start}
      of={first.of}
      from={first.from}
      notice={first.notice}
      restart={(silence, how) => {
        setOther({ s: silence, how, n: (other?.n ?? 0) + 1 });
      }}
    />
  );
}
