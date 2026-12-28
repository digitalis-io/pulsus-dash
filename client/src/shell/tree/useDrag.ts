/**
 * Dragging a row of the board tree by the mouse (#877, plan §4.6): native drag events, on the tree and on
 * the copy of Personal's row at the lower edge. A row can be dropped on a folder, on an area, or on a board,
 * which is its folder. Resting on a closed folder opens it for the drag; near an edge the list scrolls. The
 * keyboard and touch have Move to…, which follows the same rules.
 */
import { useEffect, useRef, type DragEvent, type PointerEvent } from 'react';
import { size } from '../../styles/tokens';
import styles from './BoardTree.module.css';
import {
  allFolders,
  around,
  moveBlock,
  parentAt,
  type ParentNode,
  type RowNode,
  type TreeModel,
  type TreeNode,
} from './model';
import type { TreeView } from './openState';
import { tt } from './text';

/** Resting this long on a row that can't take what is dragged says why. */
const WHY_MS = 500;
/** Resting this long on a closed folder opens it. */
const REST_MS = 600;
/** The list scrolls at most this fast, in px per ms, and this slowly where that begins. */
const SCROLL_MAX = 0.6;
const SCROLL_MIN = 0.08;
/** A frame that came late scrolls no further than this many ms would. */
const FRAME_MAX = 50;
/** The drag's own data: no address and no text, so nothing else takes a row that is dropped on it. */
const ROW_TYPE = 'application/x-pulsus-board-row';

export interface DragOptions {
  /** What is drawn; `model` has every row. */
  readonly view: TreeView;
  readonly model: TreeModel;
  readonly nodeAt: (target: EventTarget) => RowNode | null;
  /** The row may be dragged now. */
  readonly may: (node: TreeNode) => boolean;
  readonly onStart: () => void;
  readonly onEnd: () => void;
  /** Why the row `el` can't take it; null: no more. */
  readonly onWhy: (why: { readonly text: string; readonly el: Element } | null) => void;
  readonly onMove: (node: TreeNode, to: ParentNode) => void;
}

interface Drag {
  readonly key: string;
  readonly view: TreeView;
  /** The folders that resting on them opened. */
  readonly sprung: string[];
  /** The key of the row under the pointer, and what it was told by: the tree, or Personal's copy. */
  under: string | null;
  by: EventTarget | null;
  over: ParentNode | null;
  /** The tree that this was decided by. */
  model: TreeModel;
  rest: number;
  why: number;
  y: number;
  frame: number;
}

/** The label under the pointer: the row's glyph and name, lifted. In the page until the browser has drawn it. */
function lift(row: Element): HTMLElement {
  const label = document.createElement('div');
  label.className = styles['lifted'] ?? '';
  const face = document.createElement('div');
  for (const part of row.firstElementChild?.children ?? []) {
    if (part.classList.contains(styles['chevron'] ?? '-')) continue;
    const copy = part.cloneNode(true) as Element;
    copy.removeAttribute('id');
    face.append(copy);
  }
  // Personal's colours come from its area, which the label is not in.
  const own = getComputedStyle(row);
  for (const name of ['--folder-front', '--folder-back'])
    label.style.setProperty(name, own.getPropertyValue(name));
  label.append(face);
  label.setAttribute('aria-hidden', 'true');
  document.body.append(label);
  window.setTimeout(() => {
    label.remove();
  });
  return label;
}

/** How fast the list scrolls with the pointer at `y`: only between the rows that stay at its edges. */
function speedAt(list: Element, y: number): number {
  const box = list.getBoundingClientRect();
  const row = size.control;
  const pinned = list.parentElement?.hasAttribute('data-pinned') === true ? row : 0;
  const up = y - box.top - row;
  const down = box.bottom - pinned - y;
  const near = (px: number): number => SCROLL_MIN + (SCROLL_MAX - SCROLL_MIN) * (1 - px / row);
  if (up >= 0 && up < row) return -near(up);
  if (down >= 0 && down < row) return near(down);
  return 0;
}

const listOf = (): Element | null => document.querySelector('[data-tree-area]');

export function useDrag(o: DragOptions) {
  const latest = useRef(o);
  useEffect(() => {
    latest.current = o;
  });
  const now = useRef<Drag | null>(null);
  /** What the button went down on. */
  const grip = useRef({ mouse: true, button: false });

  /** Ends the drag; `to` is where it was dropped, whose folders stay open. */
  const end = (to: ParentNode | null): void => {
    const d = now.current;
    if (d === null) return;
    now.current = null;
    window.clearTimeout(d.rest);
    window.clearTimeout(d.why);
    cancelAnimationFrame(d.frame);
    listOf()?.removeAttribute('data-dragging');
    window.removeEventListener('pointermove', onLost);
    latest.current.onWhy(null);
    latest.current.onEnd();
    d.view.flag({ drag: [], bar: [], drop: [] });
    const stay = new Set(to === null ? [] : [to, ...around(to)].map((n) => n.uid));
    const close = d.sprung.filter((uid) => !stay.has(uid));
    if (close.length > 0) d.view.setOpen(close, false);
  };
  /** The mouse moves by itself again: the drag is over, and its row was gone, so nobody said so. */
  const lost = useRef<() => void>(() => undefined);
  useEffect(() => {
    lost.current = () => {
      end(null);
    };
  });
  const onLostRef = useRef(() => {
    lost.current();
  });
  const onLost = onLostRef.current;
  useEffect(
    () => () => {
      lost.current();
    },
    [],
  );

  const scroll = (): void => {
    const d = now.current;
    const list = listOf();
    if (d === null || list === null || d.frame !== 0 || speedAt(list, d.y) === 0) return;
    /** Kept here: the list itself may keep whole pixels only. */
    let top = list.scrollTop;
    let last = performance.now();
    const step = (at: number): void => {
      const speed = speedAt(list, d.y);
      if (now.current !== d || speed === 0) {
        d.frame = 0;
        return;
      }
      const end = list.scrollHeight - list.clientHeight;
      top = Math.min(end, Math.max(0, top + speed * Math.min(FRAME_MAX, Math.max(0, at - last))));
      last = at;
      list.scrollTop = top;
      d.frame = requestAnimationFrame(step);
    };
    d.frame = requestAnimationFrame(step);
  };

  const dragged = (d: Drag): TreeNode | null => {
    const { model } = latest.current;
    const uid = d.key.slice(2);
    return (d.key.startsWith('f:') ? model.folders.get(uid) : model.boards.get(uid)) ?? null;
  };

  /** The pointer came to another row, `el`; null: to none. */
  const enter = (d: Drag, under: RowNode | null, el: Element | null): void => {
    window.clearTimeout(d.rest);
    window.clearTimeout(d.why);
    latest.current.onWhy(null);
    d.under = under?.key ?? null;
    d.model = latest.current.model;
    const node = dragged(d);
    const to = under === null ? null : under.kind === 'board' ? under.parent : under;
    const block = node === null || to === null ? null : moveBlock(node, to);
    d.over = node !== null && block === null ? to : null;
    d.view.flag({ drop: d.over === null ? [] : [d.over.key] });
    if (el !== null && block !== null && block !== 'here' && block !== 'itself')
      d.why = window.setTimeout(() => {
        latest.current.onWhy({ text: tt(`block.${block}`), el });
      }, WHY_MS);
    if (under === null || under.kind === 'board' || d.view.isOpen(under.uid)) return;
    if (block === 'itself' || block === 'inside') return;
    d.rest = window.setTimeout(() => {
      d.sprung.push(under.uid);
      d.view.setOpen([under.uid], true);
    }, REST_MS);
  };

  /** `row`: always that one, as on the copy of Personal's; else the row under the pointer. */
  const target = (row?: ParentNode) => {
    const onDragOver = (e: DragEvent): void => {
      const d = now.current;
      if (d === null) return;
      d.by = e.currentTarget;
      d.y = e.clientY;
      scroll();
      const under = row ?? latest.current.nodeAt(e.target);
      if ((under?.key ?? null) !== d.under || d.model !== latest.current.model)
        enter(
          d,
          under,
          row === undefined
            ? ((e.target as Element).closest('[data-tree-key]')?.firstElementChild ?? null)
            : e.currentTarget,
        );
      if (d.over === null) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
    };
    return {
      // A browser tells a new element of the pointer by `dragenter`, and only then by `dragover`.
      onDragEnter: onDragOver,
      onDragOver,
      onDragLeave: (e: DragEvent): void => {
        const d = now.current;
        // What is entered hears of it first.
        if (d === null || d.by !== e.currentTarget) return;
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        d.y = Number.NaN;
        enter(d, null, null);
      },
      onDrop: (e: DragEvent): void => {
        const d = now.current;
        if (d === null) return;
        e.preventDefault();
        // As they are now: a folder that was read again may be in the other area.
        const node = dragged(d);
        const to = (d.over === null ? null : parentAt(latest.current.model, d.over.uid)) ?? null;
        end(to);
        if (node !== null && to !== null && moveBlock(node, to) === null)
          latest.current.onMove(node, to);
      },
    };
  };

  return {
    target,
    onPointerDown: (e: PointerEvent): void => {
      grip.current = {
        mouse: e.pointerType !== 'touch' && e.pointerType !== 'pen',
        button: (e.target as Element).closest('button') !== null,
      };
    },
    onDragStart: (e: DragEvent): void => {
      const node = latest.current.nodeAt(e.target);
      const row = (e.target as Element).closest('[data-tree-row]');
      if (
        node === null ||
        node.kind === 'area' ||
        row === null ||
        !grip.current.mouse ||
        grip.current.button ||
        !latest.current.may(node)
      ) {
        e.preventDefault();
        return;
      }
      end(null);
      const { view, model } = latest.current;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData(ROW_TYPE, node.uid);
      e.dataTransfer.setDragImage(lift(row), 0, size.control);
      const d: Drag = {
        key: node.key,
        view,
        sprung: [],
        under: null,
        by: null,
        over: null,
        model,
        rest: 0,
        why: 0,
        y: Number.NaN,
        frame: 0,
      };
      now.current = d;
      const barred = model.areas
        .flatMap((a): ParentNode[] => [a, ...allFolders(a.items)])
        .filter((f) => ['tooDeep', 'nameTaken'].includes(moveBlock(node, f) ?? ''));
      view.flag({ drag: [node.key], bar: barred.map((f) => f.key) });
      listOf()?.setAttribute('data-dragging', '');
      window.addEventListener('pointermove', onLost);
      latest.current.onStart();
    },
    onDragEnd: (): void => {
      end(null);
    },
  };
}
