/**
 * What became of a dashboard (#888 part B; SRF-025, VIZ-142): the board in small, then its panels by verdict, the
 * worst first, each with what differs and the queries as they were. Used before an import and, from a board's
 * menu, long after it. All texts come from a file: they are drawn as text only.
 */
import { useMemo, useRef, useState, type JSX, type ReactNode } from 'react';
import type { BoardSpec } from '../../api/types';
import type {
  ImportReport as Report,
  Note,
  PanelReport,
  VariableReport,
  Verdict,
} from '../../import/report';
import { noteText } from '../../i18n/messages.import';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { BoardMap } from './BoardMap';
import styles from './ImportReport.module.css';
import { ti } from './text';
import { VerdictMark } from './VerdictMark';

/** Rows drawn at first; a file may have a thousand panels. */
const FIRST = 60;
/** Panels named in one row at first. */
const NAMES = 6;

const sentence = (s: string): string => (/[.!?…]$/.test(s) ? s : `${s}.`);

function Notes({ notes }: { notes: readonly Note[] }): JSX.Element | null {
  if (notes.length === 0) return null;
  return (
    <ul className={cx(styles['notes'])}>
      {notes.map((n, i) => (
        <li key={`${n.code} ${String(i)}`} data-level={n.level}>
          {sentence(noteText(n))}
        </li>
      ))}
    </ul>
  );
}

/** A part that opens; what is in it is drawn once it is open. */
function Part({
  name,
  title,
  n,
  detail,
  verdict,
  open,
  onOpen,
  children,
}: {
  name: string;
  title: string;
  n: number | null;
  detail?: string;
  verdict?: Verdict;
  open: boolean;
  onOpen: (name: string, open: boolean) => void;
  children: () => ReactNode;
}): JSX.Element {
  return (
    <details
      className={cx(styles['part'])}
      open={open}
      onToggle={(e) => {
        onOpen(name, e.currentTarget.open);
      }}
    >
      <summary className={cx(styles['partTitle'])}>
        {verdict !== undefined && <VerdictMark verdict={verdict} />}
        <span>{title}</span>
        {n !== null && <span className={cx(styles['number'])}>{n}</span>}
        {detail !== undefined && <span className={cx(styles['means'])}>{detail}</span>}
      </summary>
      {open && children()}
    </details>
  );
}

interface Entry {
  readonly p: PanelReport;
  readonly at: number;
}
/** Panels about which the same is to be said. */
interface Gathered {
  readonly of: readonly Entry[];
  readonly notes: readonly Note[];
}

/** Equal notes of several panels once, and all that is said of the same panels together, in the order of the board. */
function gather(panels: readonly Entry[]): Gathered[] {
  const byNote = new Map<string, { readonly note: Note; readonly of: Entry[] }>();
  const silent: Entry[] = [];
  for (const e of panels) {
    if (e.p.notes.length === 0) silent.push(e);
    for (const [text, note] of new Map(e.p.notes.map((n) => [noteText(n), n]))) {
      const have = byNote.get(text);
      if (have === undefined) byNote.set(text, { note, of: [e] });
      else have.of.push(e);
    }
  }
  const byPanels = new Map<string, { readonly of: Entry[]; readonly notes: Note[] }>();
  for (const { note, of } of byNote.values()) {
    const key = of.map((e) => e.at).join(' ');
    const have = byPanels.get(key);
    if (have === undefined) byPanels.set(key, { of, notes: [note] });
    else have.notes.push(note);
  }
  // What may change a number first; a detail that isn't drawn after it.
  const rank = (g: Gathered): number =>
    g.notes.some((n) => n.level === 'missing' || n.level === 'approximated') ? 0 : 1;
  const all: Gathered[] = [...byPanels.values()].sort((a, b) => rank(a) - rank(b));
  return silent.length === 0 ? all : [...all, { of: silent, notes: [] }];
}

const nameOf = (p: PanelReport): string => (p.title === '' ? ti('untitled') : p.title);

/** The panels by name; many are counted until somebody asks. */
function Names({ of }: { of: readonly Entry[] }): JSX.Element {
  const [all, setAll] = useState(false);
  const some = all || of.length <= NAMES + 1 ? of : of.slice(0, NAMES);
  return (
    <span className={cx(styles['panelName'])}>
      <strong>{some.map(({ p }) => nameOf(p)).join(', ')}</strong>
      {some.length < of.length && (
        <Button
          variant="ghost"
          className={cx(styles['more'])}
          onPress={() => {
            setAll(true);
          }}
        >
          {ti('morePanels', { n: of.length - some.length })}
        </Button>
      )}
    </span>
  );
}

function Panels({
  panels,
  all,
  onAll,
  onHot,
}: {
  panels: readonly Entry[];
  all: boolean;
  onAll: () => void;
  onHot: (at: readonly number[]) => void;
}): JSX.Element {
  const rows = useMemo(() => gather(panels), [panels]);
  const asked = panels.filter(({ p }) => p.queries !== undefined && p.queries.length > 0);
  return (
    <>
      <ul className={cx(styles['panels'])}>
        {(all ? rows : rows.slice(0, FIRST)).map((g) => {
          const at = g.of.map((e) => e.at);
          return (
            <li
              key={at.join(' ')}
              data-import-panel={at.join(' ')}
              tabIndex={-1}
              className={cx(styles['panel'])}
              onPointerEnter={() => {
                onHot(at);
              }}
              onPointerLeave={() => {
                onHot([]);
              }}
            >
              <Names of={g.of} />
              <Notes notes={g.notes} />
            </li>
          );
        })}
      </ul>
      {!all && rows.length > FIRST && (
        <Button variant="ghost" onPress={onAll}>
          {ti('more', { n: rows.length })}
        </Button>
      )}
      {asked.length > 0 && <Queries of={asked} />}
    </>
  );
}

/** The queries that were changed or have no place, drawn once somebody opens them. */
function Queries({ of }: { of: readonly Entry[] }): JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <details
      className={cx(styles['queries'])}
      onToggle={(e) => {
        setOpen(e.currentTarget.open);
      }}
    >
      <summary>{ti('queries')}</summary>
      {open &&
        of.map(({ p, at }) => (
          <div key={at}>
            <span>{nameOf(p)}</span>
            {p.queries?.map((q, i) => (
              // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- it scrolls
              <pre key={i} tabIndex={0}>
                {q}
              </pre>
            ))}
          </div>
        ))}
    </details>
  );
}

const hasLook = (p: PanelReport): boolean => p.notes.some((n) => n.level === 'look');

export function ImportReport({ report, spec }: { report: Report; spec: BoardSpec }): JSX.Element {
  const [opened, setOpened] = useState<Readonly<Record<string, boolean>>>({});
  const [whole, setWhole] = useState<ReadonlySet<string>>(new Set());
  const [hotAt, setHotAt] = useState<readonly number[]>([]);
  const root = useRef<HTMLDivElement>(null);
  const { parts, byTarget, variables } = useMemo(() => {
    const all = report.panels.map((p, at) => ({ p, at }));
    const of = (f: (p: PanelReport) => boolean) => all.filter(({ p }) => f(p));
    return {
      parts: {
        missing: of((p) => p.verdict === 'missing'),
        approximated: of((p) => p.verdict === 'approximated'),
        look: of((p) => p.verdict === 'exact' && hasLook(p)),
        exact: of((p) => p.verdict === 'exact' && !hasLook(p)),
      },
      byTarget: new Map(all.flatMap(({ p, at }) => p.target.map((id) => [id, at] as const))),
      variables: report.variables.filter((v) => v.notes.length > 0),
    };
  }, [report]);
  const hot = useMemo(
    () => new Set(hotAt.flatMap((at) => report.panels[at]?.target ?? [])),
    [report, hotAt],
  );
  const onOpen = (name: string, open: boolean): void => {
    setOpened((o) => ({ ...o, [name]: open }));
  };
  const isOpen = (name: string): boolean =>
    opened[name] ?? (name === 'missing' || name === 'approximated');
  /** A press in the small board shows the panel's entry. */
  const pick = (id: string): void => {
    const at = byTarget.get(id);
    const name = (['missing', 'approximated', 'look', 'exact'] as const).find((k) =>
      parts[k].some((x) => x.at === at),
    );
    if (at === undefined || name === undefined) return;
    onOpen(name, true);
    setWhole((w) => new Set([...w, name]));
    setHotAt([at]);
    requestAnimationFrame(() => {
      const el = root.current?.querySelector<HTMLElement>(`[data-import-panel~="${String(at)}"]`);
      el?.scrollIntoView({ block: 'nearest' });
      el?.focus({ preventScroll: true });
    });
  };
  const panels = (
    name: keyof typeof parts,
    title: string,
    verdict: Verdict,
    detail: string,
  ): ReactNode =>
    parts[name].length > 0 && (
      <Part
        name={name}
        title={title}
        n={parts[name].length}
        verdict={verdict}
        detail={detail}
        open={isOpen(name)}
        onOpen={onOpen}
      >
        {() => (
          <Panels
            panels={parts[name]}
            all={whole.has(name)}
            onAll={() => {
              setWhole((w) => new Set([...w, name]));
            }}
            onHot={setHotAt}
          />
        )}
      </Part>
    );
  const { exact } = report.verdicts;
  return (
    <div ref={root} className={cx(styles['report'])}>
      <BoardMap
        spec={spec}
        verdictOf={(id) => report.panels[byTarget.get(id) ?? -1]?.verdict ?? null}
        hot={hot}
        onPick={pick}
      />
      {report.panels.length === 0 ? (
        <p className={cx(styles['line'])}>{ti('noPanels')}</p>
      ) : (
        exact === report.panels.length &&
        parts.look.length === 0 && <p className={cx(styles['line'])}>{ti('allExact')}</p>
      )}
      {panels('missing', ti('missing'), 'missing', ti('missingMeans'))}
      {panels('approximated', ti('approximated'), 'approximated', ti('approximatedMeans'))}
      {variables.length > 0 && (
        <Part
          name="variables"
          title={ti('variables')}
          n={variables.length}
          open={isOpen('variables')}
          onOpen={onOpen}
        >
          {() => <Variables variables={variables} />}
        </Part>
      )}
      {report.board.length > 0 && (
        <Part
          name="board"
          title={ti('board')}
          n={report.board.length}
          open={isOpen('board')}
          onOpen={onOpen}
        >
          {() => (
            <div className={cx(styles['panel'])}>
              <Notes notes={report.board} />
            </div>
          )}
        </Part>
      )}
      {panels('look', ti('look'), 'exact', '')}
      {panels('exact', ti('exact'), 'exact', ti('exactMeans'))}
      {report.cut !== undefined && (
        <p className={cx(styles['line'])}>{ti('cut', { n: report.cut })}</p>
      )}
    </div>
  );
}

function Variables({ variables }: { variables: readonly VariableReport[] }): JSX.Element {
  return (
    <ul className={cx(styles['panels'])}>
      {variables.map((v) => (
        <li key={v.name} className={cx(styles['panel'])}>
          <span className={cx(styles['panelName'])}>
            <VerdictMark verdict={v.verdict} />
            <strong>{v.name}</strong>
          </span>
          <Notes notes={v.notes} />
        </li>
      ))}
    </ul>
  );
}
