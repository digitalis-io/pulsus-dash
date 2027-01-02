import {
  Dialog as AriaDialog,
  Heading,
  Modal,
  ModalOverlay,
  type DialogProps as AriaDialogProps,
} from 'react-aria-components';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import styles from './Dialog.module.css';
import { cx } from './cx';
import { Icon, type IconName } from './Icon';
import {
  elementOrigin,
  lastZoomOrigin,
  placeZoom,
  zoomRect,
  type ZoomOrigin,
  type ZoomRect,
} from './zoomOrigin';

export interface ModalDialogProps {
  title: string;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
  /** False: only the dialog's own buttons close it (a choice the user must make). */
  isDismissable?: boolean;
  /**
   * Asked when the user closes the dialog (Escape, the overlay, a `slot="close"` button), before
   * the exit plays: false keeps it open, and `onOpenChange` is not called. Omitted: it closes.
   */
  onCloseRequest?: () => boolean;
  /** Asked at a press beside the dialog: false keeps it open. Omitted: it closes. */
  closesOnPressOutside?: () => boolean;
  /**
   * `wide`: most of the viewport (a full-screen panel). `editor`: a fixed-size editing window,
   * 800 × 720 px, capped to the viewport less 24 px a side; it neither moves nor resizes.
   * `list`: rows with a button each, 640 px wide and as high as they need (one's own access tokens, #60).
   * `fit`: as wide as what is in it.
   * `text`: as wide as `editor`, as high as what it holds needs, up to `editor`'s height.
   * `sheet`: a list beside its detail (the import dialog), 1080 × 720 px, capped the same way.
   * `workspace`: the panel editor's working window (owner decision 2026-12-01), nearly the whole
   * viewport: 24 px from each edge (16 px on a small screen), at most 1600 px wide.
   */
  size?: 'default' | 'list' | 'fit' | 'text' | 'wide' | 'editor' | 'sheet' | 'workspace';
  /**
   * The element the dialog zooms open from and closes back to (#282), read when it opens. Omitted:
   * the element last pressed (the trigger), else the focused one, else the viewport centre.
   */
  origin?: () => Element | null;
  /** A small tag after the title (decorative: the dialog's name stays the title). */
  tag?: string;
  /**
   * `glass`: the surface is the menu material where the browser can blur, so what lies behind
   * shows faintly (opaque `surface-1` otherwise, under reduced transparency and forced colours).
   */
  material?: 'solid' | 'glass';
  /**
   * An icon before the title, in the accent on its tint (owner decision 2026-12-01): what the
   * dialog is for, at a glance. Decorative: the dialog's name stays the title.
   */
  icon?: IconName;
  /** It is never higher than the window: its `DialogBody` scrolls, and what stands around that stays in sight. */
  scrolls?: boolean;
  /** The dialog's content is still loading (`aria-busy`; #752: an on-demand dialog's shell). */
  busy?: boolean;
}

/** The surface's origin as it opens: the given element, else the last press, else the focused one. */
function openOrigin(origin: (() => Element | null) | undefined): ZoomOrigin | null {
  if (origin !== undefined) return elementOrigin(origin());
  return lastZoomOrigin() ?? elementOrigin(document.activeElement);
}

/** Unmounts once the exit animation ends; then the dialog reports the close (`onExited`). */
function ExitSentinel({ onExited }: { onExited: () => void }) {
  const latest = useRef(onExited);
  useEffect(() => {
    latest.current = onExited;
  });
  useEffect(
    () => () => {
      latest.current();
    },
    [],
  );
  return null;
}

/**
 * A modal dialog with a heading; unless `isDismissable` is false, Escape and the overlay close it.
 * It zooms open from its origin and back to it on close (#282); a close the dialog asks for
 * (Escape, the overlay, a `slot="close"` button) reaches `onOpenChange` once the exit has played,
 * so a parent that unmounts it on close still sees the motion.
 */
export function ModalDialog({
  title,
  isOpen,
  onOpenChange,
  children,
  isDismissable = true,
  size = 'default',
  origin,
  onCloseRequest,
  closesOnPressOutside,
  tag,
  material = 'solid',
  icon,
  scrolls = false,
  busy = false,
}: ModalDialogProps) {
  const [closing, setClosing] = useState(false);
  const closingRef = useRef(false);
  const shown = isOpen && !closing;
  // The origin is read as the dialog opens, before focus moves into it.
  const [wasShown, setWasShown] = useState(false);
  const [opened, setOpened] = useState<ZoomOrigin | null>(null);
  const [from, setFrom] = useState<ZoomRect | null>(null);
  if (shown !== wasShown) {
    setWasShown(shown);
    // Open: from the origin; close: back into it where it still is, else from where it was.
    const o = shown ? openOrigin(origin) : opened;
    if (shown) setOpened(o);
    setFrom(zoomRect(o) ?? (shown ? null : from));
  }
  const modalRef = useCallback(
    (el: HTMLElement | null) => {
      if (el !== null) placeZoom(el, from);
    },
    [from],
  );
  // `aria-busy` on the dialog element: React Aria's Dialog does not pass it through.
  const busyRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const el = busyRef.current;
    if (el === null) return;
    if (busy) el.setAttribute('aria-busy', 'true');
    else el.removeAttribute('aria-busy');
  });
  const onExited = useCallback(() => {
    if (!closingRef.current) return;
    closingRef.current = false;
    setClosing(false);
    onOpenChange(false);
  }, [onOpenChange]);
  return (
    <ModalOverlay
      data-modal-scrim=""
      isOpen={shown}
      onOpenChange={(open) => {
        if (open) {
          onOpenChange(true);
          return;
        }
        if (onCloseRequest !== undefined && !onCloseRequest()) return;
        closingRef.current = true;
        setClosing(true);
      }}
      isDismissable={isDismissable}
      isKeyboardDismissDisabled={!isDismissable}
      {...(closesOnPressOutside === undefined
        ? {}
        : { shouldCloseOnInteractOutside: closesOnPressOutside })}
      className={cx(styles['overlay'])}
    >
      <Modal
        ref={modalRef}
        data-material={material}
        className={cx(
          styles['modal'],
          size === 'wide'
            ? styles['wideModal']
            : size === 'editor'
              ? styles['editorModal']
              : size === 'text'
                ? styles['textModal']
                : size === 'sheet'
                  ? styles['sheetModal']
                  : size === 'workspace'
                    ? styles['workspaceModal']
                    : undefined,
          material === 'glass' ? styles['glass'] : undefined,
        )}
      >
        <AriaDialog
          ref={busyRef}
          className={cx(
            styles['dialog'],
            size === 'default' ? undefined : (styles[size] ?? styles['editor']),
            scrolls && styles['scrolls'],
          )}
        >
          <Heading slot="title" className={cx(styles['title'])}>
            {icon !== undefined && (
              <span className={cx(styles['titleIcon'])} data-title-icon="">
                <Icon name={icon} />
              </span>
            )}
            {title}
            {tag !== undefined && (
              <span className={cx(styles['tag'])} data-tag="" aria-hidden="true">
                {tag}
              </span>
            )}
          </Heading>
          {children}
          <ExitSentinel onExited={onExited} />
        </AriaDialog>
      </Modal>
    </ModalOverlay>
  );
}

/** What scrolls in a dialog with `scrolls`, or in a form in it. The keyboard gets to it while there is more than fits. */
export function DialogBody({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [isLong, setLong] = useState(false);
  // After each render, as what is in it may have changed, and when its room changes.
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return undefined;
    const measure = (): void => {
      setLong(el.scrollHeight > el.clientHeight);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => {
      ro.disconnect();
    };
  }, [children]);
  return (
    <div
      ref={ref}
      role="group"
      aria-label={label}
      className={cx(styles['body'])}
      {...(isLong ? { tabIndex: 0 } : {})}
    >
      {children}
    </div>
  );
}

/** A non-modal dialog for popovers. */
export function Dialog({
  className,
  ...props
}: Omit<AriaDialogProps, 'className'> & { className?: string }) {
  return <AriaDialog {...props} className={cx(styles['plain'], className)} />;
}
