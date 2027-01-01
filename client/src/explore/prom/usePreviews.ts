/**
 * The small charts of the PromQL page (T07-038): which are read, when, and for how long they are good. They stand outside
 * of React's state, so a chart that comes draws its own row and tile anew and nothing else.
 */
import { useCallback, useEffect, useLayoutEffect, useSyncExternalStore } from 'react';
import type { PromMatcher, PromPreview } from '../../api/promBrowse';
import { whenFree } from '../../data/whenFree';
import { canon, KEEP_MS } from './facts';
import { useVisible } from '../lists/rest';
import type { PromScope } from './reads';

export interface SmallChart extends PromPreview {
  /** The range is longer than what the server draws. */
  readonly isLastDay?: boolean;
  /** Of the series that fit the filters, not of all. */
  readonly isNarrowed?: boolean;
}

export type SendPreviews = (
  names: readonly string[],
  signal: AbortSignal,
) => Promise<readonly SmallChart[]>;

/** Names of one read: the most that the server takes. */
export const BATCH = 12;
/** A list that is scrolled by asks for nothing on its way. */
export const STILL_MS = 200;
/** What couldn't be read is tried again after this. */
export const FAILED_MS = 60_000;
/** Answers that are kept, the oldest going first: a long way through a list. */
const MOST = 2_000;

interface Entry {
  /** When it is read again if it is in sight. */
  readonly goodTo: number;
  readonly preview: SmallChart;
}

const DAY_MS = 24 * 3_600_000;

const failed = (name: string): SmallChart => ({ name, points: null, reason: 'failed' });

export class Previews {
  #source = '';
  #about = '';
  #send: SendPreviews | null = null;
  #visible = true;
  /** What is in sight, by who shows it. */
  readonly #wants = new Map<string, readonly string[]>();
  /** By what they are about and the name, the last read at the end. */
  readonly #kept = new Map<string, Entry>();
  /** Lines in sight about the filters or the range before, until their own come. */
  #stay: ReadonlyMap<string, SmallChart> = new Map();
  #running: { readonly names: readonly string[]; readonly stop: AbortController } | null = null;
  /** Rows come to rest, or the next line gets too old. */
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** Nothing is read before. */
  #still = 0;
  readonly #listeners = new Set<() => void>();

  readonly subscribe = (l: () => void): (() => void) => {
    this.#listeners.add(l);
    return () => {
      this.#listeners.delete(l);
    };
  };

  get(name: string): SmallChart | null {
    return this.#kept.get(this.#key(name))?.preview ?? this.#stay.get(name) ?? null;
  }

  /** What the charts are about from now on: the source, and the range and filters in it. */
  look(source: string, about: string, send: SendPreviews): void {
    this.#send = send;
    if (source === this.#source && about === this.#about) return;
    if (source !== this.#source) {
      this.#kept.clear();
      this.#stay = new Map();
    } else {
      const lines = this.#wanted().map((name) => [name, this.get(name)] as const);
      this.#stay = new Map(lines.filter((l): l is readonly [string, SmallChart] => l[1] !== null));
    }
    this.#source = source;
    this.#about = about;
    this.#stop();
    this.#tell();
    this.#rest();
  }

  /** The metrics that `who` shows now, the most wanted first; `ms`: how long they rest before they are read. */
  want(who: string, names: readonly string[], ms = STILL_MS): void {
    if ((this.#wants.get(who) ?? []).join('\n') === names.join('\n')) return;
    this.#wants.set(who, names);
    const wanted = new Set(this.#wanted());
    this.#stay = new Map([...this.#stay].filter(([name]) => wanted.has(name)));
    if (this.#running?.names.some((n) => wanted.has(n)) === false) this.#stop();
    this.#rest(ms);
  }

  /** A tab that nobody sees reads nothing. */
  show(visible: boolean): void {
    if (visible === this.#visible) return;
    this.#visible = visible;
    if (!visible) this.#stop();
    this.#rest();
  }

  #key(name: string): string {
    return `${this.#about}\n${name}`;
  }

  #wanted(): readonly string[] {
    return [...new Set([...this.#wants.values()].flat())];
  }

  #tell(): void {
    for (const l of this.#listeners) l();
  }

  #stop(): void {
    this.#running?.stop.abort();
    this.#running = null;
  }

  #rest(ms = STILL_MS): void {
    const now = Date.now();
    // Of several that change together the longest rest counts.
    this.#still = Math.max(this.#still, now + ms);
    this.#wait(this.#still - now);
  }

  #wait(ms: number): void {
    clearTimeout(this.#timer);
    this.#timer =
      this.#visible && this.#wanted().length > 0
        ? setTimeout(() => {
            this.#timer = undefined;
            this.#next();
          }, ms)
        : undefined;
  }

  #next(): void {
    if (this.#running !== null || this.#send === null) return;
    const now = Date.now();
    const wanted = this.#wanted();
    const goodTo = (name: string) => this.#kept.get(this.#key(name))?.goodTo ?? 0;
    const names = wanted.filter((n) => goodTo(n) <= now).slice(0, BATCH);
    if (names.length === 0) {
      if (wanted.length > 0) this.#wait(Math.min(...wanted.map(goodTo)) - now);
      return;
    }
    const stop = new AbortController();
    this.#running = { names, stop };
    const take = (answer: readonly SmallChart[]) => {
      if (!stop.signal.aborted) this.#take(names, answer);
    };
    this.#send(names, stop.signal).then(take, () => {
      take([]);
    });
  }

  #take(names: readonly string[], answer: readonly SmallChart[]): void {
    const by = new Map(answer.map((p) => [p.name, p]));
    const at = Date.now();
    for (const name of names) {
      const key = this.#key(name);
      const old = this.#kept.get(key)?.preview;
      const now = by.get(name) ?? failed(name);
      // A line isn't taken away because the next one couldn't be read.
      const isFailed = now.reason === 'failed';
      const preview = isFailed && old?.points != null ? old : now;
      this.#kept.delete(key);
      this.#kept.set(key, { goodTo: at + (isFailed ? FAILED_MS : KEEP_MS), preview });
    }
    for (const key of this.#kept.keys()) {
      if (this.#kept.size <= MOST) break;
      this.#kept.delete(key);
    }
    this.#running = null;
    this.#tell();
    // Rows on their way come to rest first.
    if (this.#timer === undefined) this.#next();
  }
}

/** Says what the charts are about: the range as written, and the filters. */
export function useLookAt(s: PromScope, matchers: readonly PromMatcher[]): void {
  const visible = useVisible();
  const { previews } = s;
  // Before anything is drawn: another source has metrics of the same names.
  useLayoutEffect(() => {
    const own = s.filters.map((f) => [f.key, f.value]);
    previews.look(
      s.tenant,
      JSON.stringify([s.range, own, canon(matchers)]),
      async (names, signal) => {
        const p = await s.api.promBrowse();
        return whenFree(
          signal,
          () => !signal.aborted,
          () => {
            const { fromMs, toMs } = s.window();
            const isLastDay = toMs - fromMs > DAY_MS;
            const isNarrowed = matchers.length + s.filters.length > 0;
            const filters = s.filters.length === 0 ? {} : { filters: s.filters };
            return p
              .previews(s.tenant, { matchers, names, ...filters, fromMs, toMs }, signal)
              .then((all) => all.map((x) => ({ ...x, isLastDay, isNarrowed })));
          },
        );
      },
    );
  }, [previews, s, matchers]);
  useEffect(() => {
    previews.show(visible);
  }, [previews, visible]);
}

/** The names that `who` shows, for as long as it is there. */
export function useWant(previews: Previews, who: string, names: readonly string[]): void {
  useEffect(() => {
    previews.want(who, names);
  }, [previews, who, names]);
  useEffect(
    () => () => {
      previews.want(who, []);
    },
    [previews, who],
  );
}

/** The chart of a metric; null: it hasn't been read. */
export function usePreview(previews: Previews, name: string): SmallChart | null {
  const get = useCallback(() => previews.get(name), [previews, name]);
  return useSyncExternalStore(previews.subscribe, get);
}
