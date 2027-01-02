/**
 * The exact change of an entry (ENT-018), a sentence for each part. It says nothing that the log doesn't: what was there before only where the diff
 * has it, a time only in a member that holds one, and a name or a value that has no words here as it is. What is left out is counted.
 */
import type { AuditEntry } from '../../../api/audit';
import { formatDate, formatTime } from '../../../i18n/format';
import type { When } from '../../shared/history/changeText';
import { keptFor, own, roleName, tau, type AuditTextId } from './words';

/** What the diff is of. */
type Of = Pick<AuditEntry, 'action' | 'resource'>;
/** A number is the place in a list, from 0. */
type Path = readonly (string | number)[];

/** Names of parts that say nothing by themselves. */
const WORDS: Readonly<Record<string, string>> = {
  for: 'waiting time',
  op: 'comparison',
  lang: 'language',
  dek_id: 'key',
  kek_ref: 'main key',
  expires_at: 'valid until',
  temporary: 'temporary password',
};
/** The maps in the specs, all of them of a rule: the names in them are somebody's own. Everywhere else a number is a place in a list. */
const MAPS = new Set<string | number | undefined>(['labels', 'annotations', 'vars', 'varAll']);
const isTyped = (path: readonly (string | number)[], i: number): boolean =>
  i === 1 && MAPS.has(path[0]);
const pathOf = (pointer: string): Path => {
  const all = pointer
    .split('/')
    .slice(1)
    .map((k) => k.replace(/~1/g, '/').replace(/~0/g, '~'));
  return all.map((k, i) => (/^\d+$/.test(k) && !isTyped(all, i) ? Number(k) : k));
};

/** `groupWait` and `group_wait` are "group wait". */
const word = (k: string | number): string =>
  typeof k === 'number'
    ? String(k + 1)
    : (own(WORDS, k) ??
      k
        .replace(/_/g, ' ')
        .replace(/([a-z])([A-Z])/g, (_, a: string, b: string) => `${a} ${b.toLowerCase()}`));
const upper = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
const nameOf = (path: Path): string =>
  upper(path.map((k, i) => (isTyped(path, i) ? String(k) : word(k))).join(' › '));

const LONG = 200;
/** So many parts are told, and so many of a list; the exact ones are in the export. */
const MOST = 20;
function few(all: readonly string[], n = MOST): readonly string[] {
  return all.length > n ? [...all.slice(0, n), tau('more', { n: all.length - n })] : all;
}

/** The members that hold a moment: in milliseconds, in microseconds where it is a number in a text, or as text. */
const TIMES: Readonly<Record<string, readonly string[]>> = {
  silence: ['until', 'schedule/from', 'schedule/until'],
  annotation: ['at', 'end_at'],
  token: ['expires_at'],
  // An export's filter.
  organisation: ['filter/from', 'filter/to', 'filter/before'],
};

const isObject = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isEmpty = (v: unknown): boolean =>
  v === null ||
  v === undefined ||
  v === '' ||
  (typeof v === 'object' && Object.keys(v).length === 0);
const isOne = (v: unknown): boolean => typeof v !== 'object' || v === null;

function valueOf(v: unknown, path: Path, of: Of, { timeZone }: When): string {
  if (typeof v === 'boolean') return tau(v ? 'yes' : 'no');
  if (own(TIMES, of.resource.kind)?.includes(path.join('/')) === true) {
    const text = String(v);
    const ms =
      typeof v === 'number' ? v : /^\d+$/.test(text) ? Number(text) / 1000 : Date.parse(text);
    if (Number.isFinite(ms)) return `${formatDate(ms, timeZone)}, ${formatTime(ms, timeZone)}`;
  }
  const text = typeof v === 'string' ? v : JSON.stringify(v);
  return text.length > LONG ? `${text.slice(0, LONG)}…` : text;
}

interface Part {
  readonly what: string;
  /** null: it is empty. */
  readonly to: string | null;
}
/** Each part of a value with its place: what is in an object or a list of them stands by itself. */
function parts(v: unknown, path: Path, of: Of, when: When): readonly Part[] {
  const what = nameOf(path);
  if (isEmpty(v)) return path.length === 0 ? [] : [{ what, to: null }];
  if (Array.isArray(v)) {
    if (v.every((x) => isOne(x)))
      return [{ what, to: few(v.map((x) => valueOf(x, path, of, when))).join(', ') }];
    return v.flatMap((x, i) => parts(x, [...path, i], of, when));
  }
  if (isObject(v)) return Object.entries(v).flatMap(([k, x]) => parts(x, [...path, k], of, when));
  return [{ what, to: valueOf(v, path, of, when) }];
}
/** What a thing has or had; the empty parts together, in a line of their own. */
function whole(all: readonly Part[], id: AuditTextId): string[] {
  const empty = all.filter((p) => p.to === null).map((p) => p.what);
  return [
    ...all.flatMap(({ what, to }) => (to === null ? [] : [tau(id, { what, to })])),
    ...(empty.length === 0
      ? []
      : [tau(id === 'was' ? 'empty.were' : 'empty.are', { all: few(empty).join(', ') })]),
  ];
}

interface Op {
  readonly op: string;
  readonly path: string;
  readonly value?: unknown;
}

/** What the entry of something new, or brought back, tells beside its document. */
const BESIDE: Readonly<Record<string, (v: unknown) => string>> = {
  '/folder': (v) =>
    v === 'root' || v === 'personal'
      ? tau(v === 'root' ? 'atTop.shared' : 'atTop.personal')
      : tau('inFolder', { folder: String(v) }),
  '/paused': (v) => tau(v === true ? 'startsPaused' : 'runsAgain'),
};

/** A JSON Patch. A `test` of the same place says what was there. */
function ofPatch(ops: readonly Op[], of: Of, when: When): string[] {
  const was = new Map(ops.filter((o) => o.op === 'test').map((o) => [o.path, o.value]));
  const changed = new Set(ops.filter((o) => o.op !== 'test').map((o) => o.path));
  // What was done besides stands behind the document in the log, where a long one would hide it.
  const isBeside = (o: Op): boolean => Object.hasOwn(BESIDE, o.path);
  const isNew = /\.(create|restore)$/.test(of.action);
  const inOrder = isNew ? [...ops.filter(isBeside), ...ops.filter((o) => !isBeside(o))] : ops;
  return inOrder.flatMap((o) => {
    const say = isNew && o.op !== 'test' ? own(BESIDE, o.path) : undefined;
    if (say !== undefined) return [say(o.value)];
    const path = pathOf(o.path);
    const isWhole = path.length === 0;
    const what = nameOf(path);
    const now = parts(o.value, path, of, when);
    if (o.op === 'test') return changed.has(o.path) ? [] : whole(now, 'is');
    const isKnown = was.has(o.path);
    const old = was.get(o.path);
    const before = (): string[] => (isKnown ? whole(parts(old, path, of, when), 'was') : []);
    switch (o.op) {
      case 'remove':
        return [...before(), ...(isWhole ? [] : [tau('removed', { what })])];
      case 'replace':
      case 'add':
        // The boards and rules that went along with a folder or a board: nobody added them.
        if (isWhole || ['/boards', '/rules'].includes(o.path))
          return [...before(), ...whole(now, 'is')];
        if (isKnown && isOne(old) && isOne(o.value) && !isEmpty(old) && !isEmpty(o.value))
          return [
            tau('fromTo', {
              what,
              from: valueOf(old, path, of, when),
              to: valueOf(o.value, path, of, when),
            }),
          ];
        return [
          ...before(),
          ...now.map(({ what, to }) =>
            to === null
              ? tau(o.op === 'add' ? 'added.empty' : 'emptied', { what })
              : tau(o.op === 'add' ? 'added' : 'now', { what, to }),
          ),
        ];
      default:
        return [JSON.stringify(o)];
    }
  });
}

/** What these policies list of a change: an empty list says that nothing was. */
const SETS = ['added', 'removed', 'changed', 'reordered'];
const noNothing = (v: unknown): unknown =>
  isObject(v)
    ? Object.fromEntries(Object.entries(v).filter(([k, x]) => !(SETS.includes(k) && isEmpty(x))))
    : v;

function ofObject(d: Readonly<Record<string, unknown>>, of: Of, when: When): string[] {
  const { kind, id } = of.resource;
  const out: string[] = [];
  const rest: Record<string, unknown> = { ...d };
  const take = (k: string): unknown => {
    const v = rest[k];
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- a copy of its own
    delete rest[k];
    return v;
  };
  const fromTo = (path: Path, [a, b]: readonly unknown[], say: (v: unknown) => string): void => {
    out.push(tau('fromTo', { what: nameOf(path), from: say(a), to: say(b) }));
  };
  const isPair = (v: unknown): v is readonly [unknown, unknown] =>
    Array.isArray(v) && v.length === 2;
  if (kind === 'user' || kind === 'service_account') {
    if (isPair(rest['role'])) fromTo(['role'], take('role') as readonly unknown[], roleName);
    if (isPair(rest['name'])) fromTo(['name'], take('name') as readonly unknown[], String);
    if (rest['name'] === true && take('name') === true) out.push(upper(tau('renamed')));
    if (typeof rest['active'] === 'boolean')
      out.push(upper(tau(take('active') === true ? 'enabled' : 'disabled')));
  }
  if (Array.isArray(rest['list'])) {
    // The boards of somebody who left; `more` of them have no title here.
    const titles = (take('list') as readonly { title: string }[]).map((b) => b.title);
    const more = Number(take('more') ?? 0);
    const all = few(titles);
    out.push(
      tau('boards', {
        n: String(take('boards')),
        all: (more > 0 && all.length === titles.length
          ? [...all, tau('more', { n: more })]
          : all
        ).join(', '),
      }),
    );
  }
  if (of.action === 'retention_policy.update' && 'from' in rest && 'to' in rest)
    out.push(upper(keptFor(id, take('from'), take('to'))));
  if (kind === 'redaction_policy' || kind === 'notification_policy') {
    if (typeof rest['from'] === 'number' && typeof rest['to'] === 'number') {
      const [from, to] = [take('from') as number, take('to') as number];
      out.push(tau(from < 1 ? 'version' : 'versions', { from, to }));
    }
    if (isObject(rest['detectors']))
      for (const [k, v] of Object.entries(take('detectors') as object)) {
        const say = (x: unknown): string => valueOf(x, [], of, when);
        if (isPair(v)) fromTo(['detectors', k], v, say);
        else out.push(...whole(parts(v, ['detectors', k], of, when), 'is'));
      }
    for (const [k, v] of Object.entries(rest)) {
      rest[k] = noNothing(v);
      if (isObject(v) && isEmpty(rest[k])) take(k);
    }
  }
  return [...out, ...whole(parts(rest, [], of, when), 'is')];
}

/** Never nothing: a diff without a part says that there is none. */
export function exactly(diff: unknown, of: Of, when: When): readonly string[] {
  const all = Array.isArray(diff)
    ? ofPatch(diff as readonly Op[], of, when)
    : isObject(diff)
      ? ofObject(diff, of, when)
      : [];
  return all.length === 0 ? [tau('nothing')] : few(all);
}
