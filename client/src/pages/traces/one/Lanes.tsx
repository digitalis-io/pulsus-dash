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
import { to } from '../../../i18n/messages.tracesOne';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { Tooltip } from '../../../kit/Tooltip';
import { leastHeight, type Sight } from '../../../traces/draw/scene';
import { FEEL, LanesView, type LanesTold } from './lanesView';
import { StepTip } from './StepTip';
import { attributeWords } from './words';
import styles from './OnePage.module.css';

export interface LanesHandle {
  /** Brings a step into sight, closer if it is thin there. */
  readonly show: (i: number) => void;
}

interface Tip {
  readonly i: number;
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
  const { scene } = p;
  const { lanes, by } = scene.facts;
  const [tip, setTip] = useState<Tip | null>(null);
  const [whole, setWhole] = useState(true);
  const thumb = useRef<HTMLElement>(null);
  const stage = useRef<HTMLDivElement>(null);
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
    view.take(p, box, zoom, thumb.current);
  });
  useEffect(() => {
    stage.current?.style.setProperty('--least', String(leastHeight(lanes.length)));
  }, [lanes.length]);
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
    if (e.buttons !== 0 || e.pointerType === 'touch') return;
    const r = e.currentTarget.getBoundingClientRect();
    const i = view.point(e.clientX - r.left, e.clientY - r.top);
    setTip(i < 0 ? null : { i, x: e.clientX, y: e.clientY });
  };

  return (
    <div ref={stage} className={cx(styles['stage'])} data-trace-lanes="">
      <canvas
        ref={canvas}
        className={cx(styles['lanes'])}
        tabIndex={0}
        // It has keys of its own, and says what they lead to.
        // eslint-disable-next-line jsx-a11y/no-interactive-element-to-noninteractive-role
        role="application"
        aria-roledescription={to('lanes.role')}
        aria-label={to('lanes.label', { n: lanes.length, by: attributeWords(by) })}
        data-whole={whole ? '' : undefined}
        onKeyDown={onKeyDown}
        onPointerMove={onPointerMove}
        onPointerLeave={() => {
          setTip(null);
        }}
      />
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
      {tip !== null && <StepTip scene={scene} usual={p.usual(tip.i)} {...tip} />}
    </div>
  );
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
