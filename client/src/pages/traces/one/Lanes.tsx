/**
 * The lanes of one trace with all that moves them (T23-042 to T23-044): the canvas, the buttons over it, the bar below, and
 * what the pointer is at. What they do is `lanesView.ts`, how they look `traces/draw`.
 */
import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type PointerEvent,
  type Ref,
} from 'react';
import { useBoxCanvas } from '../../../charts/useBoxCanvas';
import { usePanZoom } from '../../../charts/usePanZoom';
import { count, to } from '../../../i18n/messages.tracesOne';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { Tooltip } from '../../../kit/Tooltip';
import { allRows } from '../../../traces/draw/rows';
import { leastHeight, type Sight } from '../../../traces/draw/scene';
import { FEEL, LanesView, type LanesTold, type Pointed } from './lanesView';
import { RunTip, StepTip } from './StepTip';
import { attributeWords } from './words';
import styles from './OnePage.module.css';

export interface LanesHandle {
  /** Brings a step into sight, closer if it is thin there. */
  readonly show: (i: number) => void;
}

interface Tip {
  readonly at: Pointed;
  readonly x: number;
  readonly y: number;
}

export function Lanes({
  ref,
  onTable,
  ...p
}: LanesTold & {
  readonly ref?: Ref<LanesHandle>;
  readonly onTable: () => void;
}): JSX.Element {
  const { scene, shown } = p;
  const { lanes, by, rows } = scene.facts;
  const steps = scene.cols.n - (scene.cols.madeUp ? 1 : 0);
  const [tip, setTip] = useState<Tip | null>(null);
  const [whole, setWhole] = useState(true);
  const thumb = useRef<HTMLElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const [view] = useState(
    () =>
      new LanesView(setWhole, () => {
        setTip(null);
      }),
  );
  const box = useBoxCanvas(view.draw);
  const { ref: canvas } = box;
  const zoom = usePanZoom({
    canvas,
    frame: view.frame,
    ...FEEL,
    onView: view.moved,
    onPress: view.press,
    onDouble: view.double,
  });
  useLayoutEffect(() => {
    view.take(p, box, zoom, thumb.current, scroll.current);
  });
  useEffect(() => {
    const el = stage.current;
    el?.style.setProperty('--least', String(shown === null ? leastHeight(lanes.length) : 0));
    // It is no higher than its rows.
    if (shown === null) el?.style.removeProperty('--most');
    else el?.style.setProperty('--most', String(allRows(shown)));
  }, [lanes.length, shown]);
  useImperativeHandle(
    ref,
    () => ({
      show: (i) => {
        view.show(i);
      },
    }),
    [view],
  );

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (view.key(e.key, e.shiftKey)) e.preventDefault();
  };
  const onPointerMove = (e: PointerEvent<HTMLCanvasElement>): void => {
    if (e.pointerType === 'touch') return;
    if (e.buttons !== 0) return;
    const [x, y] = placeOf(e);
    const at = view.point(x, y);
    setTip(at === null ? null : { at, x: e.clientX, y: e.clientY });
  };

  return (
    <div ref={stage} className={cx(styles['stage'])} data-trace-lanes="">
      {/* Rows scroll in here, and the canvas stays in sight: it draws those that are. */}
      <div
        ref={scroll}
        className={cx(styles['scroll'], rows !== null && styles['rows'])}
        onScroll={view.scrolled}
        onWheelCapture={(e) => {
          // Over the names the wheel is the browser's: it scrolls.
          const x = e.clientX - e.currentTarget.getBoundingClientRect().left;
          if (!e.ctrlKey && !e.metaKey && !e.shiftKey && view.onNames(x)) e.stopPropagation();
        }}
        onPointerMoveCapture={(e) => {
          // A drag up or down isn't one along the time: the canvas doesn't hear of it.
          if (e.pointerType === 'touch' || e.buttons === 0) return;
          const r = e.currentTarget.getBoundingClientRect();
          if (view.drag(e.clientX - r.left, e.clientY - r.top)) e.stopPropagation();
        }}
      >
        <canvas
          ref={canvas}
          className={cx(styles['lanes'])}
          tabIndex={0}
          // It has keys of its own, and says what they lead to.
          // eslint-disable-next-line jsx-a11y/no-interactive-element-to-noninteractive-role
          role="application"
          aria-roledescription={to('lanes.role')}
          aria-label={
            rows === null
              ? to('lanes.label', { n: lanes.length, by: attributeWords(by) })
              : to('rows.label', { n: count(steps) })
          }
          data-whole={whole && rows === null ? '' : undefined}
          onKeyDown={onKeyDown}
          onPointerMove={onPointerMove}
          onPointerDown={(e) => {
            if (e.pointerType !== 'touch' && e.button === 0) view.grab(...placeOf(e));
          }}
          onPointerUp={() => {
            view.letGo();
          }}
          onPointerCancel={() => {
            view.letGo();
          }}
          onPointerLeave={() => {
            setTip(null);
            view.leave();
          }}
        />
      </div>
      <div className={cx(styles['zoom'])}>
        <Button
          className={cx(styles['small'])}
          isDisabled={whole}
          onPress={() => {
            zoom.whole();
          }}
        >
          {to('lanes.all')}
        </Button>
        <Button
          className={cx(styles['small'])}
          isDisabled={whole}
          aria-label={to('lanes.out')}
          onPress={() => {
            zoom.step(-1);
          }}
        >
          −
        </Button>
        <Button
          className={cx(styles['small'])}
          aria-label={to('lanes.in')}
          onPress={() => {
            zoom.step(1);
          }}
        >
          +
        </Button>
        <Tooltip label={to('lanes.table')}>
          <Button className={cx(styles['small'])} aria-label={to('lanes.table')} onPress={onTable}>
            <Icon name="list" className={cx(styles['smallIcon'])} />
          </Button>
        </Tooltip>
      </div>
      <Bar
        thumb={thumb}
        whole={whole}
        length={scene.cols.length}
        onHold={() => view.hold()}
        onMove={(from, width) => {
          view.moveTo(from, width);
        }}
        onDrop={() => {
          view.drop();
        }}
      />
      {tip !== null &&
        ('i' in tip.at ? (
          <StepTip scene={scene} i={tip.at.i} usual={p.usual(tip.at.i)} x={tip.x} y={tip.y} />
        ) : (
          <RunTip scene={scene} run={tip.at.run} x={tip.x} y={tip.y} />
        ))}
    </div>
  );
}

/** Where the pointer is on the canvas. */
function placeOf(e: PointerEvent<HTMLCanvasElement>): [x: number, y: number] {
  const r = e.currentTarget.getBoundingClientRect();
  return [e.clientX - r.left, e.clientY - r.top];
}

/** Where the view stands in the whole, for the pointer; with the keys Shift and an arrow move. Beside the thumb a press brings it there. */
function Bar({
  thumb,
  ...p
}: {
  readonly thumb: Ref<HTMLElement>;
  readonly whole: boolean;
  readonly length: number;
  readonly onHold: () => Sight;
  readonly onMove: (from: number, width: number) => void;
  readonly onDrop: () => void;
}): JSX.Element {
  const drag = useRef<{ readonly at: number; readonly width: number } | null>(null);
  const at = (e: PointerEvent<HTMLDivElement>): number => {
    const r = e.currentTarget.getBoundingClientRect();
    return ((e.clientX - r.left) / r.width) * p.length;
  };
  const drop = (): void => {
    if (drag.current === null) return;
    drag.current = null;
    p.onDrop();
  };
  return (
    <div
      className={cx(styles['bar'])}
      title={to('lanes.bar')}
      aria-hidden="true"
      data-whole={p.whole ? '' : undefined}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        const v = p.onHold();
        const width = v.to - v.from;
        const x = at(e);
        const beside = x < v.from || x > v.to;
        if (beside) p.onMove(x - width / 2, width);
        const from = beside ? Math.max(0, Math.min(p.length - width, x - width / 2)) : v.from;
        drag.current = { at: x - from, width };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (d !== null) p.onMove(at(e) - d.at, d.width);
      }}
      onPointerUp={drop}
      onPointerCancel={drop}
      onLostPointerCapture={drop}
    >
      <i ref={thumb} />
    </div>
  );
}
