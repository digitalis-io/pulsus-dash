/**
 * The gallery's scenes of boxes (`?set=boxes`, ADR-0100): each made-up scene of `boxScenes.ts` as a
 * Canvas 2D picture that stands up. `&scene=map|landscape` shows one (`most`: for the bench only);
 * `&pose=stand` starts it standing; `&still=1` holds the dashes. A press keeps the box, and in the
 * map all that calls it or is called by it.
 */
import { useMemo, useState } from 'react';
import { useLocation } from 'react-router';
import { BoxScene } from '../charts/BoxScene';
import { useBoxCanvas } from '../charts/useBoxCanvas';
import { Card } from '../kit/Card';
import { cx } from '../kit/cx';
import { usePageTitle } from '../shell/PageTitle';
import { colour, font } from '../styles/tokens';
import { useResolvedTheme } from '../theme/useResolvedTheme';
import { boxText } from '../vis/boxText';
import styles from './BoxGallery.module.css';
import { callsAround, landscapeScene, mapScene, mostScene, type BoxSceneData } from './boxScenes';
import { t } from './t';

/** `#rrggbbaa` of a colour of the seam, whose lowest byte is red. */
const css = (c: number): string =>
  [0, 8, 16, 24].reduce((s, by) => s + ((c >>> by) & 255).toString(16).padStart(2, '0'), '#');

/** The 2D picture as a page would draw it, from the same arrays. */
function Flat({ s }: { s: BoxSceneData }) {
  const theme = useResolvedTheme();
  const { ref } = useBoxCanvas((g, { w, h }) => {
    const { span, corner = 0, ribbonsUnder = false } = s.spec;
    const x = (v: number): number => ((v - span.x0) / (span.x1 - span.x0)) * w;
    const z = (v: number): number => ((v - span.z0) / (span.z1 - span.z0)) * h;
    const f = s.frame;
    const at = (a: Float32Array, i: number): number => a[i] ?? 0;
    const ribbons = (): void => {
      f.ribbonPx.forEach((px, i) => {
        const p = (k: number): [number, number] => [
          x(at(f.ribbon, 12 * i + 3 * k)),
          z(at(f.ribbon, 12 * i + 3 * k + 2)),
        ];
        g.strokeStyle = css(f.ribbonColour[i] ?? 0);
        g.lineWidth = px;
        g.beginPath();
        g.moveTo(...p(0));
        g.bezierCurveTo(...p(1), ...p(2), ...p(3));
        g.stroke();
      });
    };
    g.fillStyle = colour[theme]['surface-1'];
    g.fillRect(0, 0, w, h);
    if (ribbonsUnder) ribbons();
    f.id.forEach((_, i) => {
      const [bx, bz, bw, bd] = [0, 1, 2, 3].map((k) => at(f.box, 6 * i + k)) as [
        number,
        number,
        number,
        number,
      ];
      g.fillStyle = css(f.colour[i] ?? 0);
      g.beginPath();
      g.roundRect(x(bx), z(bz), x(bx + bw) - x(bx), z(bz + bd) - z(bz), corner);
      g.fill();
    });
    if (!ribbonsUnder) ribbons();
    g.fillStyle = colour[theme].text;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    const face = `${String(font.weight.semibold)} ${String(font.size.sm)}px ${font.family.ui}`;
    for (const l of s.spec.labels) {
      g.fillText(boxText(g, l.text, face, w).text, x(l.at[0]), z(l.at[2]));
    }
  });
  return <canvas ref={ref} className={cx(styles['canvas'])} data-box-flat="" />;
}

function Scene({ s, start, still }: { s: BoxSceneData; start: 'plan' | 'stand'; still: boolean }) {
  const [pose, setPose] = useState(start);
  const [hover, setHover] = useState<number | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const spec = useMemo(
    () => ({
      ...s.spec,
      pose,
      selected,
      moving: s.spec.moving && !still,
      focus: s.id === 'map' && selected !== null ? callsAround(selected) : null,
    }),
    [s, pose, selected, still],
  );
  const name = (id: number | null): string =>
    id === null ? '–' : (s.spec.labels.find((l) => l.id === id)?.text ?? String(id));
  return (
    <Card title={s.spec.title}>
      <div className={cx(styles['scene'])} data-gallery-id={`boxes-${s.id}`}>
        <BoxScene
          spec={spec}
          frame={s.frame}
          flat={<Flat s={s} />}
          onPose={setPose}
          onHover={setHover}
          onSelect={(id) => {
            setSelected(id === selected ? null : id);
          }}
        />
      </div>
      <p className={cx(styles['said'])} data-box-said="">
        {t('boxGallery.said', { hover: name(hover), selected: name(selected) })}
      </p>
    </Card>
  );
}

function Scenes({
  one,
  start,
  still,
}: {
  one: string | null;
  start: 'plan' | 'stand';
  still: boolean;
}) {
  const theme = useResolvedTheme();
  const scenes = useMemo(
    () =>
      [mapScene, landscapeScene, mostScene]
        .map((make) => make(theme))
        .filter((s) => (one === null ? s.id !== 'most' : s.id === one)),
    [theme, one],
  );
  return (
    <div className={cx(styles['page'])}>
      {scenes.map((s) => (
        <Scene key={s.id} s={s} start={start} still={still} />
      ))}
    </div>
  );
}

export function BoxGallery() {
  usePageTitle(t('boxGallery.title'));
  const query = new URLSearchParams(useLocation().search);
  return (
    <Scenes
      one={query.get('scene')}
      start={query.get('pose') === 'stand' ? 'stand' : 'plan'}
      still={query.get('still') === '1'}
    />
  );
}
