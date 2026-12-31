/**
 * Saving the silence of a form. It is sent with the number of rules that the person saw, so the server refuses it when it covers
 * more by now; and never while the numbers in sight are those of an earlier question: a press then waits for the new ones, and counts
 * only when they are the same. A wide one is asked once more.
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
import { useCounted, type Counted } from './reads';
import { isEmpty } from './scope';
import { reasonOf } from './wrong';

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

export function useSaving(p: {
  readonly body: Omit<SilenceInput, 'uid' | 'confirmRules'>;
  /** The silence that is changed; null: a new one. */
  readonly of: Pick<Silence, 'uid' | 'etag'> | null;
  readonly onSaved: (s: SilenceSaved) => void;
}): Saving {
  const { body, of, onSaved } = p;
  const api = useApi();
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
  const [uid] = useState(newUid);

  const whole = question + reason;
  const sure = asking?.of === question ? asking.sure : null;
  const error = failed?.of === whole ? failed.error : null;
  const isShort = reason.trim().length < REASON_MIN;
  const need = !pressed ? null : nothing ? 'what' : isShort ? 'why' : null;

  const send = async (confirmRules: number): Promise<SilenceSaved> => {
    const silences = await api.silences();
    const input = { ...asked, reason: reason.trim(), confirmRules };
    if (of !== null) return silences.update(of.uid, of.etag, input);
    try {
      return await silences.create({ ...input, uid });
    } catch (e) {
      // The answer to an earlier try was lost: it is there.
      if (reasonOf(e) !== 'silence.uid.taken') throw e;
      const silence = await silences.get(uid);
      return { silence, changed: true, onTheirWay: null, unsure: { count: 0, rules: [] } };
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
