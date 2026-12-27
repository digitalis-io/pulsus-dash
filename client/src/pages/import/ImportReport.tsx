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

function Notes({ notes }: { notes: readonly Note[] }): JSX.Element | null {
  if (notes.length === 0) return null;
  return (
    <ul className={cx(styles['notes'])}>
      {notes.map((n, i) => (
        <li key={`${n.code} ${String(i)}`} data-level={n.level}>
          {noteText(n)}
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

function Panels({
  panels,
  all,
  onAll,
  onHot,
}: {
  panels: readonly { readonly p: PanelReport; readonly at: number }[];
  all: boolean;
  onAll: () => void;
  onHot: (at: number | null) => void;
}): JSX.Element {
  return (
    <>
      <ul className={cx(styles['panels'])}>
        {(all ? panels : panels.slice(0, FIRST)).map(({ p, at }) => (
          <li
            key={at}
            data-import-panel={at}
            tabIndex={-1}
            className={cx(styles['panel'])}
            onPointerEnter={() => {
              onHot(at);
            }}
            onPointerLeave={() => {
              onHot(null);
            }}
          >
            <span className={cx(styles['panelName'])}>
              <strong>{p.title === '' ? ti('untitled') : p.title}</strong>
              <span className={cx(styles['kind'])}>{p.kind}</span>
            </span>
            <Notes notes={p.notes} />
            {p.queries !== undefined && p.queries.length > 0 && (
              <details className={cx(styles['queries'])}>
                <summary>{ti('queries')}</summary>
                {p.queries.map((q, i) => (
                  // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- it scrolls
                  <pre key={i} tabIndex={0}>
                    {q}
                  </pre>
                ))}
              </details>
            )}
          </li>
        ))}
      </ul>
      {!all && panels.length > FIRST && (
        <Button variant="ghost" onPress={onAll}>
          {ti('more', { n: panels.length })}
        </Button>
      )}
    </>
  );
}

const hasLook = (p: PanelReport): boolean => p.notes.some((n) => n.level === 'look');

export function ImportReport({ report, spec }: { report: Report; spec: BoardSpec }): JSX.Element {
  const [opened, setOpened] = useState<Readonly<Record<string, boolean>>>({});
  const [whole, setWhole] = useState<ReadonlySet<string>>(new Set());
  const [hotAt, setHotAt] = useState<number | null>(null);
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
    () => new Set(hotAt === null ? [] : report.panels[hotAt]?.target),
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
    setHotAt(at);
    requestAnimationFrame(() => {
      const el = root.current?.querySelector<HTMLElement>(`[data-import-panel="${String(at)}"]`);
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
