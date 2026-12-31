/**
 * Line icons copied in as SVG files (ADR-0014 §1; `src/icons/`, ISC). Drawn as a CSS mask over
 * `currentcolor`, so icons follow the text colour in both themes without inline SVG markup.
 */
import styles from './Icon.module.css';

export type IconName =
  | 'activity'
  | 'layout-dashboard'
  | 'chart-line'
  | 'scroll-text'
  | 'settings'
  | 'panel-left-close'
  | 'panel-left-open'
  | 'move-horizontal'
  | 'clock'
  | 'refresh-cw'
  | 'chevron-down'
  | 'chevron-up'
  | 'chevron-right'
  | 'sliders-horizontal'
  | 'sun'
  | 'moon'
  | 'monitor'
  | 'play'
  | 'pause'
  | 'info'
  | 'log-out'
  | 'link'
  | 'calendar'
  | 'check'
  | 'plus'
  | 'maximize-2'
  | 'ellipsis'
  | 'move'
  | 'x'
  | 'share-2'
  | 'square-arrow-out-up-right'
  | 'copy'
  | 'pencil'
  | 'panel-right-close'
  | 'panel-right-open'
  | 'arrow-up-right'
  | 'git-branch'
  | 'flame'
  | 'box'
  | 'cuboid'
  | 'filter'
  | 'lock'
  | 'key'
  | 'list'
  | 'tags'
  | 'compass'
  | 'code'
  | 'zap'
  | 'sparkles'
  | 'pin'
  | 'bell'
  | 'bell-off'
  | 'layers'
  | 'hexagon'
  | 'server'
  | 'network'
  | 'boxes'
  | 'briefcase'
  | 'list-tree'
  | 'send'
  | 'history'
  | 'eye'
  | 'trash-2'
  | 'import';

const CLASS: Readonly<Record<IconName, string | undefined>> = {
  activity: styles['activity'],
  'layout-dashboard': styles['layoutDashboard'],
  'chart-line': styles['chartLine'],
  'scroll-text': styles['scrollText'],
  settings: styles['settings'],
  'panel-left-close': styles['panelLeftClose'],
  'panel-left-open': styles['panelLeftOpen'],
  'move-horizontal': styles['moveHorizontal'],
  clock: styles['clock'],
  'refresh-cw': styles['refreshCw'],
  'chevron-down': styles['chevronDown'],
  'chevron-up': styles['chevronUp'],
  'chevron-right': styles['chevronRight'],
  'sliders-horizontal': styles['slidersHorizontal'],
  sun: styles['sun'],
  moon: styles['moon'],
  monitor: styles['monitor'],
  play: styles['play'],
  pause: styles['pause'],
  info: styles['info'],
  'log-out': styles['logOut'],
  link: styles['link'],
  calendar: styles['calendar'],
  check: styles['check'],
  plus: styles['plus'],
  'maximize-2': styles['maximize2'],
  ellipsis: styles['ellipsis'],
  move: styles['move'],
  x: styles['x'],
  'share-2': styles['share2'],
  'square-arrow-out-up-right': styles['squareArrowOutUpRight'],
  copy: styles['copy'],
  pencil: styles['pencil'],
  'panel-right-close': styles['panelRightClose'],
  'panel-right-open': styles['panelRightOpen'],
  'arrow-up-right': styles['arrowUpRight'],
  'git-branch': styles['gitBranch'],
  flame: styles['flame'],
  box: styles['box'],
  cuboid: styles['cuboid'],
  filter: styles['filter'],
  lock: styles['lock'],
  key: styles['key'],
  list: styles['list'],
  tags: styles['tags'],
  compass: styles['compass'],
  code: styles['code'],
  zap: styles['zap'],
  sparkles: styles['sparkles'],
  pin: styles['pin'],
  bell: styles['bell'],
  'bell-off': styles['bellOff'],
  layers: styles['layers'],
  hexagon: styles['hexagon'],
  server: styles['server'],
  network: styles['network'],
  boxes: styles['boxes'],
  briefcase: styles['briefcase'],
  'list-tree': styles['listTree'],
  send: styles['send'],
  history: styles['history'],
  eye: styles['eye'],
  'trash-2': styles['trash2'],
  import: styles['import'],
};

export function Icon({ name, className }: { name: IconName; className?: string }) {
  const cls = [styles['icon'], CLASS[name], className].filter(Boolean).join(' ');
  return <span className={cls} aria-hidden="true" />;
}
