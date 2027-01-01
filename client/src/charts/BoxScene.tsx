/**
 * A picture that can stand up (ADR-0100, VIZ-031): the caller's own 2D picture (`flat`), and the
 * same as a scene of boxes on the shared engine, turned from the one into the other by the *2D / 3D*
 * switch or `T`. The engine is loaded by the first turn and not before. Where there is none, 3D is
 * off and says why. The page keeps the pose (`spec.pose`, `onPose`), the selection and the focus,
 * and gives the scene its table; nothing here is told by the picture alone.
 *
 * | Input, standing | Does |
 * |---|---|
 * | drag, arrows | turns |
 * | Shift, right or middle drag; Shift + arrows | moves |
 * | wheel, pinch, `+`, `-` | nearer, further, about the pointer |
 * | double-click, `Home` | back to where it stood up |
 * | press | `onSelect` with the box, null beside them all |
 */
import {
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import {
  boxesRefused,
  NO_BOX,
  type BoxesSpec,
  type BoxFrame,
  type BoxPlaces,
} from '../engine/boxes';
import { ChartEngineContext } from '../engine/index';
import { tb } from '../i18n/messages.boxes';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import { inTextField } from '../kit/inTextField';
import { SegmentedControl } from '../kit/SegmentedControl';
import { space } from '../styles/tokens';
import { reducedMotion, subscribeMotion } from '../theme/motion';
import { useResolvedTheme } from '../theme/useResolvedTheme';
import { placeNames, stemOf, type NameBox } from './boxLabels';
import { BoxRun, type BoxState } from './boxRun';
import styles from './BoxScene.module.css';

export interface BoxSceneProps {
  readonly spec: BoxesSpec;
  readonly frame: BoxFrame;
  /** The caller's 2D picture; it fills the same place. */
  readonly flat: ReactNode;
  /** The switch or `T` asks for the other pose. */
  readonly onPose: (pose: BoxesSpec['pose']) => void;
  /** The box under the pointer, with the pointer's place in the scene, CSS px. */
  readonly onHover?: (id: number | null, at: { readonly x: number; readonly y: number }) => void;
  readonly onSelect?: (id: number | null) => void;
  /** The engine put a picture on the canvas. */
  readonly onDrawn?: () => void;
  /** Where the page has the switch, null: it isn't there yet; absent: in the scene's corner. */
  readonly switchIn?: Element | null;
  /** Whether it can stand, each time that changes: the page's own keys and words go by it. */
  readonly onCan?: (can: boolean) => void;
  /** The id of what says the same in words. */
  readonly describedBy?: string;
}

/** Past this the scene stands more than it lies: the floors get their names. */
const STANDS = 0.5;

/** Whether `el` is in sight; true until it is known. */
function useInSight(el: React.RefObject<Element | null>): boolean {
  const [seen, setSeen] = useState(true);
  useEffect(() => {
    if (el.current === null || typeof IntersectionObserver === 'undefined') return undefined;
    const o = new IntersectionObserver((entries) => {
      setSeen(entries.at(-1)?.isIntersecting ?? true);
    });
    o.observe(el.current);
    return () => {
      o.disconnect();
    };
  }, [el]);
  return seen;
}

export function BoxScene({
  spec,
  frame,
  flat,
  onPose,
  onHover,
  onSelect,
  onDrawn,
  switchIn,
  onCan,
  describedBy,
}: BoxSceneProps) {
  const engine = useContext(ChartEngineContext);
  const theme = useResolvedTheme();
  const still = useSyncExternalStore(subscribeMotion, reducedMotion);
  const id = useId();
  const host = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const names = useRef<HTMLDivElement>(null);
  const own = useRef<HTMLDivElement>(null);
  const run = useRef<BoxRun | null>(null);
  const seen = useInSight(host);
  const [state, setState] = useState<BoxState>('flat');
  const [off, setOff] = useState<string | null>(null);
  const refused = useMemo(() => boxesRefused(spec, frame), [spec, frame]);
  const available = off === null && refused === null;
  const pose = available ? spec.pose : 'plan';
  useEffect(() => {
    onCan?.(available);
  }, [available, onCan]);

  const sizes = useRef<NameBox[]>([]);
  const last = useRef<readonly [BoxPlaces, number]>([[], 0]);
  const place = (at: BoxPlaces, up: number): void => {
    last.current = [at, up];
    const box = stage.current;
    const all = names.current?.children;
    if (box === null || all === undefined) return;
    // Floors come after the names of boxes: beside their corner, and only once it stands.
    const shown = at.map((p, i) =>
      i < spec.labels.length ? p : ([p[0] - space['2'], p[1], up > STANDS ? p[2] : 0] as const),
    );
    placeNames(sizes.current, shown, box.clientWidth, box.clientHeight).forEach((p, i) => {
      const el = all[i];
      if (!(el instanceof HTMLElement)) return;
      el.style.visibility = p === null ? 'hidden' : 'inherit';
      if (p === null) return;
      el.style.transform = `translate(${p[0].toFixed(1)}px, ${p[1].toFixed(1)}px)`;
      const [name, its] = [sizes.current[i], shown[i]];
      if (name?.side !== 'over' || its === undefined) return;
      // One that stands further from its box than others do has a line to it.
      const { x, y, h } = stemOf(name, p, its);
      el.style.setProperty('--stem-x', `${x.toFixed(1)}px`);
      el.style.setProperty('--stem-y', `${y.toFixed(1)}px`);
      el.style.setProperty('--stem-h', `${h.toFixed(1)}px`);
    });
  };
  const live = useRef({ place, onHover, onSelect, onDrawn, onPose });
  useLayoutEffect(() => {
    live.current = { place, onHover, onSelect, onDrawn, onPose };
  });

  useLayoutEffect(() => {
    const el = stage.current;
    if (el === null) return undefined;
    const r = new BoxRun({
      stage: el,
      className: cx(styles['canvas']),
      id,
      engine: () => engine.boxes?.() ?? Promise.resolve('error'),
      onState: (s, reason) => {
        setState(s);
        if (s === 'off') {
          setOff(reason ?? 'error');
          live.current.onPose('plan');
        }
      },
      onPlaces: (at, up) => {
        live.current.place(at, up);
      },
      onHover: (box, at) => {
        el.toggleAttribute('data-box', box !== null);
        live.current.onHover?.(box, at);
      },
      onPress: (box) => {
        live.current.onSelect?.(box);
      },
      onDrawn: () => {
        live.current.onDrawn?.();
      },
    });
    run.current = r;
    const o = new ResizeObserver(() => {
      r.resize(el.clientWidth, el.clientHeight);
    });
    o.observe(el);
    r.resize(el.clientWidth, el.clientHeight);
    return () => {
      o.disconnect();
      r.dispose();
      run.current = null;
    };
  }, [engine, id]);

  useLayoutEffect(() => {
    if (refused !== null) {
      run.current?.refuse();
      return;
    }
    run.current?.update({ spec: { ...spec, pose }, frame, theme, runs: seen && !still });
  }, [spec, pose, frame, theme, seen, still, refused, engine, id]);

  // The names' sizes, once for their words.
  useLayoutEffect(() => {
    const measure = (): void => {
      const all = [...(names.current?.children ?? [])];
      sizes.current = all.map((el, i): NameBox => {
        const l = spec.labels[i];
        return {
          w: (el as HTMLElement).offsetWidth,
          h: (el as HTMLElement).offsetHeight,
          keep: l?.keep === true,
          side: l === undefined ? 'end' : l.keep ? 'over' : (l.align ?? 'middle'),
        };
      });
      live.current.place(...last.current);
    };
    measure();
    const { fonts } = document as { fonts?: FontFaceSet };
    fonts?.addEventListener('loadingdone', measure);
    return () => fonts?.removeEventListener('loadingdone', measure);
  }, [spec.labels, spec.floors]);

  const keep = useMemo(() => (spec.focus === null ? null : new Set(spec.focus)), [spec.focus]);
  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.altKey || e.ctrlKey || e.metaKey || inTextField(e.target)) return;
    if ((e.key === 't' || e.key === 'T') && !e.shiftKey) {
      if (!available) return;
      onPose(pose === 'plan' ? 'stand' : 'plan');
    } else if (run.current?.key(e.key, e.shiftKey, e.target === e.currentTarget) !== true) return;
    e.preventDefault();
    e.stopPropagation();
  };
  const why =
    refused === null
      ? t('chart.view3dUnavailable')
      : refused.why === 'empty'
        ? tb('empty')
        : tb(refused.why, { what: refused.what });
  const up = state === 'shown';
  // What had the focus in the 2D picture is hidden now, and the keys would go with it.
  useLayoutEffect(() => {
    if (up && own.current?.contains(document.activeElement) === true)
      host.current?.focus({ preventScroll: true });
  }, [up]);
  const control = (
    <>
      {!available && (
        <span id={`${id}why`} className={cx(styles['refused'])}>
          {why}
        </span>
      )}
      <SegmentedControl
        label={t('chart.view3d')}
        options={[
          { id: 'plan', label: tb('flat') },
          {
            id: 'stand',
            label: tb('stand'),
            isDisabled: !available,
            ...(available ? {} : { describedBy: `${id}why` }),
          },
        ]}
        value={pose}
        onChange={onPose}
      />
    </>
  );
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- keys of the scene
    <div
      ref={host}
      className={cx(styles['scene'])}
      role="group"
      aria-label={spec.title}
      {...(describedBy === undefined ? {} : { 'aria-describedby': describedBy })}
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- the scene has keys
      tabIndex={0}
      onKeyDown={onKeyDown}
      data-box-scene={state}
      {...(off === null ? {} : { 'data-engine-reason': off })}
    >
      <div ref={own} className={cx(styles['flat'])} {...(up ? { 'data-behind': '' } : {})}>
        {flat}
      </div>
      <div ref={stage} className={cx(styles['stage'])} {...(up ? { 'data-shown': '' } : {})}>
        <div ref={names} className={cx(styles['names'])} aria-hidden="true">
          {spec.labels.map((l, i) => (
            <span
              key={i}
              className={cx(
                styles['name'],
                l.keep && styles['keep'],
                l.id === NO_BOX && styles['beside'],
                keep !== null && l.id !== NO_BOX && !keep.has(l.id) && styles['back'],
              )}
            >
              {l.text}
              {l.sub !== undefined && <small>{l.sub}</small>}
            </span>
          ))}
          {spec.floors?.map((f, i) => (
            <span key={`floor ${String(i)}`} className={cx(styles['name'], styles['beside'])}>
              {f.name}
            </span>
          ))}
        </div>
      </div>
      <div className={cx(styles['tools'])}>
        {up && pose === 'stand' && spec.heightOf !== '' && (
          <span className={cx(styles['height'])}>{spec.heightOf}</span>
        )}
        {switchIn === undefined
          ? control
          : switchIn === null
            ? null
            : createPortal(control, switchIn)}
      </div>
    </div>
  );
}
