/** Ending and extending silences, and saying what came of it. */
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useRef, useState } from 'react';
import type { Silence, SilenceChanged, SilenceSaved } from '../../api/silences';
import { useApi } from '../../app/providers';
import { useClock } from '../../state/useTimeContext';
import { useTimeZone } from '../../state/timeZone';
import { invalidateSilences } from './reads';
import { say, type Said } from './said';
import { tn, ts } from './t';
import { momentText } from './words';
import { wrongText } from './wrong';

/** What a save did, in words. */
export function savedText(s: SilenceSaved, isNew: boolean, now: number, zone: string): string {
  const { silence, onTheirWay } = s;
  const { window, muting } = silence;
  if (window === undefined || silence.state !== 'active') {
    return isNew && window !== undefined
      ? ts('said.later', { time: momentText(window.start, now, zone) })
      : ts('said.changed');
  }
  return [
    tn('said.until', muting, { time: momentText(window.end, now, zone) }),
    // Null: they couldn't be counted, and nothing is said of them.
    ...(onTheirWay === null || onTheirWay === 0 ? [] : [tn('said.onTheirWay', onTheirWay)]),
  ].join(' ');
}

export interface Acts {
  /** The silence that something is being done to. */
  readonly busy: string | null;
  readonly extend: (s: Silence, minutes: number) => void;
  /** `again`: opens the form for a new one like it. */
  readonly end: (s: Silence, which: 'window' | 'all', again?: () => void) => void;
  /** After a save. */
  readonly saved: (s: SilenceSaved, isNew: boolean) => void;
}

export function useActs(): Acts {
  const api = useApi();
  const qc = useQueryClient();
  const clock = useClock();
  const zone = useTimeZone();
  const [busy, setBusy] = useState<string | null>(null);
  const isBusy = useRef(false);

  const run = useCallback(
    (uid: string, f: () => Promise<SilenceChanged>, said: (r: SilenceChanged) => Said) => {
      // Two presses are one.
      if (isBusy.current) return;
      isBusy.current = true;
      setBusy(uid);
      f()
        .then(
          (r) => {
            say(said(r));
          },
          (e: unknown) => {
            say({ text: wrongText(e) });
          },
        )
        .then(() => invalidateSilences(qc))
        .catch(() => undefined)
        .finally(() => {
          isBusy.current = false;
          setBusy(null);
        });
    },
    [qc],
  );

  const extend = useCallback(
    (s: Silence, minutes: number) => {
      run(
        s.uid,
        async () => (await api.silences()).extend(s.uid, s.etag, minutes),
        (r) => ({
          text: ts('said.extended', {
            time: momentText(r.window?.end ?? r.last, clock.now(), zone),
          }),
        }),
      );
    },
    [api, clock, run, zone],
  );

  const end = useCallback(
    (s: Silence, which: 'window' | 'all', again?: () => void) => {
      run(
        s.uid,
        async () => (await api.silences()).end(s.uid, which),
        (r) => {
          const act = again === undefined ? {} : { act: { label: ts('again'), run: again } };
          if (!r.changed) return { text: ts('said.wasOver'), ...act };
          if (s.state === 'planned') return { text: ts('said.cancelled'), ...act };
          const told = s.muting === 0 ? [] : [tn('said.told', s.muting)];
          return which === 'window'
            ? { text: [ts('said.window'), ...told].join(' ') }
            : { text: [ts('said.ended'), ...told].join(' '), ...act };
        },
      );
    },
    [api, run],
  );

  const saved = useCallback(
    (s: SilenceSaved, isNew: boolean) => {
      void invalidateSilences(qc);
      say({
        text: savedText(s, isNew, clock.now(), zone),
        ...(isNew
          ? {
              act: {
                label: ts('said.undo'),
                run: () => {
                  end(s.silence, 'all');
                },
              },
            }
          : {}),
      });
    },
    [clock, end, qc, zone],
  );
  return { busy, extend, end, saved };
}
