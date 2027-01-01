/**
 * The application shell (D9, ADR-0014 §10): skip link, collapsible sidebar, page header and the
 * scrolling page body; under the header, the ST engine's banner (plan #68 C2d2). Owns the window
 * keys and auto-refresh, which act on the URL time Context.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Outlet } from 'react-router';
import { useShellFocusRequest } from '../app/providers';
import { engineMode, onEngineMode } from '../engine/mode';
import { quickRangeOf } from '../i18n/format';
import { useAutoRefresh } from '../state/useAutoRefresh';
import { usePhone } from '../state/usePhone';
import { useStep } from '../state/useStep';
import { useTimeContext } from '../state/useTimeContext';
import { useWindowKeys } from '../state/useWindowKeys';
import { UrlTimeZone } from '../state/zoneParam';
import { safeStorage } from '../theme/theme';
import { EngineModeBanner } from './EngineModeBanner';
import { Header } from './Header';
import { PageTitleProvider } from './PageTitle';
import { Sidebar } from './Sidebar';
import { readSidebarState, writeSidebarState, type SidebarState } from './sidebarState';
import { SkipLink } from './SkipLink';
import { UpdatedHint } from './UpdatedHint';
import styles from './AppShell.module.css';
import { cx } from '../kit/cx';
import { ValueGrabDialog } from '../charts/ValueGrabDialog';

/** The shell under the URL's zone (#294): the header, the window keys and every page use it. */
export function AppShell() {
  return (
    <UrlTimeZone>
      <ShellBody />
    </UrlTimeZone>
  );
}

/** Widths (px) of the page beside the menu from which its header has room for one line, for one with the start of a range that isn't a quick one, and for all of that range: one of over a
 * year beside a board's shortest name, its buttons and a silence about to end (`e2e:header-narrow`). */
const ROOM_LINE = 480;
const ROOM_START = 620;
const ROOM_RANGE = 848;
/** `lines`: two, as on a phone, where the page has the whole window. `short`: one, with the start of such a range. */
function headerAt(width: number, isQuick: boolean): 'lines' | 'short' | undefined {
  if (width === 0 || width >= ROOM_RANGE) return undefined;
  return width < (isQuick ? ROOM_LINE : ROOM_START) ? 'lines' : 'short';
}

function ShellBody() {
  const time = useTimeContext();
  const focusRequest = useShellFocusRequest();
  const mainRef = useRef<HTMLElement>(null);
  const [sidebar, setSidebar] = useState<SidebarState>(() => readSidebarState(safeStorage()));
  const isQuick = quickRangeOf(time.search) !== null;
  const [column, setColumn] = useState<HTMLElement | null>(null);
  const header = useStep(column, (width) => headerAt(width, isQuick));
  const phone = usePhone();
  // Once it was there it stays, hidden, in a window made narrow: with the dialogs opened from it.
  const [wide, setWide] = useState(!phone);
  if (!phone && !wide) setWide(true);
  // Plan #68 C2d2 §4.4: the ST engine's banner, once per page.
  const mode = useSyncExternalStore(onEngineMode, engineMode);
  useWindowKeys(time.dispatch);
  useAutoRefresh(time.search.refresh, time.refreshTick);

  useEffect(() => {
    performance.mark('shell-ready');
    document.documentElement.dataset['shellReady'] = 'true';
    if (focusRequest.consume()) mainRef.current?.focus();
  }, [focusRequest]);

  const toggle = (): void => {
    const next: SidebarState = sidebar === 'collapsed' ? 'expanded' : 'collapsed';
    writeSidebarState(safeStorage(), next);
    setSidebar(next);
  };

  return (
    <PageTitleProvider>
      <SkipLink />
      <div className={cx(styles['shell'])} data-sidebar={sidebar}>
        {/* On a phone it is a sheet that the header opens (`PhoneMenu`). */}
        {wide && <Sidebar state={sidebar} onToggle={toggle} hidden={phone} />}
        <div ref={setColumn} className={cx(styles['column'])} data-header={header}>
          <Header />
          <EngineModeBanner mode={mode} />
          <UpdatedHint />
          <main id="main" ref={mainRef} tabIndex={-1} className={cx(styles['main'])}>
            <Outlet />
          </main>
        </div>
      </div>
      <ValueGrabDialog />
    </PageTitleProvider>
  );
}
