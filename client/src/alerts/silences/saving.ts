/**
 * Saving the silence of a form. It is sent with the number of rules that the person saw, so the server refuses it when it covers
 * more by now; and never while the numbers in sight are those of an earlier question: a press then waits for the new ones, and counts
 * only when they are the same. A wide one is asked once more. When an answer is lost nobody knows what is stored: the next press finds
 * out, and leaves what the form says then.
 */
import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import {
  SilenceStaleError,
  type Silence,
  type SilenceInput,
  type SilencePreview,
  type SilenceSaved,
} from '../../api/silences';
import { isApiError } from '../../api/types';
import { useApi } from '../../app/providers';
import { useClock } from '../../state/useTimeContext';
import { useCounted, type Counted } from './reads';
import { isEmpty } from './scope';
import { serverNow } from './serverClock';
import { reasonOf } from './wrong';
import { MIN } from './zoned';

/** What the person is asked to agree to. */
export interface Sure {
  readonly rules: number;
  readonly unsure: number;
  readonly alerts: number;
  readonly everything: boolean;
  /** It covers more than when it was counted. */
  readonly grown: boolean;
}

export type Need = 'what' | 'why';
export const REASON_MIN = 3;

export interface Saving {
  readonly counted: Counted;
  /** What is missing, once Save was pressed. */
  readonly need: Need | null;
  readonly sure: Sure | null;
  readonly busy: boolean;
  readonly error: unknown;
  /** Its present state, when somebody else changed it. */
  readonly stale: Silence | null;
  readonly save: () => void;
  readonly back: () => void;
}

const LETTERS = 'abcdefghijklmnopqrstuvwxyz0123456789';
/** A name of our own for a new silence: sent twice, it is made once. */
function newUid(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(14));
  return Array.from(bytes, (b) => LETTERS[b % LETTERS.length] ?? 'a').join('');
}

/** The rules without a series that count as covered: the most that can be among those to confirm. */
const unsureIn = (p: SilencePreview): number => Math.max(0, p.confirmRules - p.covers.rules);

/** What the person goes by when they press Save. */
const numbersOf = (p: SilencePreview): string =>
  JSON.stringify([p.covers.alerts, p.covers.rules, p.confirmRules, p.unsure.count]);

/** The same whatever the order of the members, which the server has in its own. */
function canon(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canon);
  if (typeof v !== 'object' || v === null) return v;
  return Object.entries(v)
    .filter(([, x]) => x !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, x]) => [k, canon(x)]);
}
const isSame = (a: unknown, b: unknown): boolean =>
  JSON.stringify(canon(a)) === JSON.stringify(canon(b));

/** Whether a stored silence is what was sent at `at`: a length is stored as the moments that it stood for. */
export function isAs(s: Silence, sent: SilenceInput, at: number): boolean {
  const minutes = sent.schedule?.minutes;
  return (
    s.reason === sent.reason &&
    isSame(s.scope, sent.scope) &&
    (minutes === undefined
      ? isSame(s.schedule, sent.schedule)
      : Math.abs((s.window?.end ?? 0) - at - minutes * MIN) < 1.5 * MIN)
  );
}

export function useSaving(p: {
  readonly body: Omit<SilenceInput, 'uid' | 'confirmRules'>;
  /** The silence that is changed; null: a new one. */
  readonly of: Pick<Silence, 'uid' | 'etag'> | null;
  readonly onSaved: (s: SilenceSaved) => void;
}): Saving {
  const { body, of, onSaved } = p;
  const api = useApi();
  const clock = useClock();
  const nothing = isEmpty(body.scope);
  const { reason = '', ...asked } = body;
  const question = JSON.stringify(asked);
  const counted = useCounted(
    nothing ? null : { ...asked, ...(of === null ? {} : { uid: of.uid }) },
  );
  const [pressed, setPressed] = useState(false);
  /** For the question it was asked about alone. */
  const [asking, setAsking] = useState<{ readonly of: string; readonly sure: Sure } | null>(null);
  const [failed, setFailed] = useState<{ readonly of: string; readonly error: unknown } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  /** Pressed before the numbers were there: for this question, and with these in sight. */
  const [waiting, setWaiting] = useState<{ readonly of: string; readonly seen: string } | null>(
    null,
  );
  const isBusy = useRef(false);
  const uid = useRef('');
  /** What was sent before from this form: one of these may be stored, though its answer was lost. */
  const tried = useRef<{ readonly input: SilenceInput; readonly at: number }[]>([]);

  const whole = question + reason;
  const sure = asking?.of === question ? asking.sure : null;
  const error = failed?.of === whole ? failed.error : null;
  const isShort = reason.trim().length < REASON_MIN;
  const need = !pressed ? null : nothing ? 'what' : isShort ? 'why' : null;

  const send = async (confirmRules: number): Promise<SilenceSaved> => {
    const silences = await api.silences();
    const input = { ...asked, reason: reason.trim(), confirmRules };
    const now = serverNow(clock);
    const isMine = (s: Silence): boolean => tried.current.some((t) => isAs(s, t.input, t.at));
    /** Over one that is stored from an earlier try: what the form says now holds, not what it said then. */
    const over = async (s: Silence): Promise<SilenceSaved> =>
      isAs(s, input, now)
        ? { silence: s, changed: true, onTheirWay: null, unsure: { count: 0, rules: [] } }
        : silences.update(s.uid, s.etag, input);
    const create = (): Promise<SilenceSaved> => {
      uid.current ||= newUid();
      return silences.create({ ...input, uid: uid.current });
    };
    try {
      return await (of === null ? create() : silences.update(of.uid, of.etag, input));
    } catch (e) {
      if (of !== null) {
        if (!(e instanceof SilenceStaleError) || !isMine(e.current)) throw e;
        return await over(e.current);
      }
      if (reasonOf(e) !== 'silence.uid.taken') throw e;
      const s = await silences.get(uid.current);
      if (s.state === 'ended') {
        uid.current = '';
        return await create();
      }
      // Somebody else may have changed it since.
      if (s.updatedAt !== s.createdAt && !isMine(s)) throw new SilenceStaleError(s);
      return await over(s);
    } finally {
      tried.current.push({ input, at: now });
    }
  };

  const save = (): void => {
    setPressed(true);
    const { shown, fresh } = counted;
    if (nothing || isShort || isBusy.current || shown === null) return;
    if (!fresh) {
      if (counted.wrong === null) setWaiting({ of: whole, seen: numbersOf(shown) });
      return;
    }
    setWaiting(null);
    if (sure === null && shown.warnings.includes('broad')) {
      setFailed(null);
      setAsking({
        of: question,
        sure: {
          rules: shown.confirmRules,
          unsure: unsureIn(shown),
          alerts: shown.covers.alerts,
          everything: asked.scope.everything === true,
          grown: false,
        },
      });
      return;
    }
    isBusy.current = true;
    setBusy(true);
    setFailed(null);
    send(sure?.rules ?? shown.confirmRules)
      .then(onSaved, (e: unknown) => {
        if (isApiError(e, 'conflict') && reasonOf(e) === 'silence.confirm') {
          const n = (k: string): number => Number(e.detail.hint?.[k] ?? 0);
          setAsking({
            of: question,
            sure: {
              rules: n('confirmRules'),
              unsure: n('unsure'),
              alerts: n('alerts'),
              everything: asked.scope.everything === true,
              grown: true,
            },
          });
          counted.retry();
          return;
        }
        setAsking(null);
        setFailed({ of: whole, error: e });
      })
      .finally(() => {
        isBusy.current = false;
        setBusy(false);
      });
  };

  // It can't be counted: what was pressed before is not to be sent when it can be again.
  if (waiting !== null && counted.wrong !== null) setWaiting(null);
  const onCounted = useEffectEvent(() => {
    if (waiting === null || counted.shown === null) return;
    if (waiting.of === whole && waiting.seen === numbersOf(counted.shown)) save();
    else setWaiting(null);
  });
  const { fresh } = counted;
  const isWaiting = waiting?.of === whole;
  useEffect(() => {
    if (!fresh || !isWaiting) return undefined;
    const id = window.setTimeout(() => {
      onCounted();
    }, 0);
    return () => {
      window.clearTimeout(id);
    };
  }, [fresh, isWaiting]);

  const back = useCallback(() => {
    setAsking(null);
  }, []);
  return {
    counted,
    need,
    sure,
    busy: busy || (isWaiting && !fresh && counted.wrong === null),
    error,
    stale: error instanceof SilenceStaleError ? error.current : null,
    save,
    back,
  };
}
