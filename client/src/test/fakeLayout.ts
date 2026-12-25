/**
 * Layout for `LogStream` in jsdom (plan #66 Part B §2): jsdom lays nothing out, so the scroller
 * (`[data-log-scroller]`) gets fixed `offsetWidth`/`offsetHeight` and `clientWidth`/`clientHeight`
 * (the list reads the client box), the minimap's strip (`[data-log-minimap-strip]`, T26-001) is
 * 12 × `strip` px (default 0: nothing is drawn), and the scrollbar's track
 * (`[data-log-scrollbar-track]`, T26-065, #379) is `size.height` high. Other elements keep jsdom's
 * 0. Returns a restore function.
 */
export function installLayout(size: { width: number; height: number; strip?: number }): () => void {
  const names = ['offsetWidth', 'offsetHeight', 'clientWidth', 'clientHeight'] as const;
  const saved = names.map(
    (n) => [n, Object.getOwnPropertyDescriptor(HTMLElement.prototype, n)] as const,
  );
  for (const n of names) {
    const base =
      Object.getOwnPropertyDescriptor(HTMLElement.prototype, n) ??
      Object.getOwnPropertyDescriptor(Element.prototype, n);
    Object.defineProperty(HTMLElement.prototype, n, {
      configurable: true,
      get(this: HTMLElement): number {
        if (this.hasAttribute('data-log-scroller')) {
          return n.endsWith('Width') ? size.width : size.height;
        }
        if (this.hasAttribute('data-log-minimap-strip')) {
          return n.endsWith('Width') ? 12 : (size.strip ?? 0);
        }
        if (this.hasAttribute('data-log-scrollbar-track')) {
          return n.endsWith('Width') ? 6 : size.height;
        }
        const v: unknown = base?.get?.call(this);
        return typeof v === 'number' ? v : 0;
      },
    });
  }
  return () => {
    for (const [n, d] of saved) {
      if (d === undefined) Reflect.deleteProperty(HTMLElement.prototype, n);
      else Object.defineProperty(HTMLElement.prototype, n, d);
    }
  };
}

/**
 * Layout for `PanelTable` in jsdom (plan #173 Part 3b): every grid (`[role=grid]`, the virtualiser's
 * scroller) is `size`; other elements keep jsdom's 0. Returns a restore function.
 */
export function installGridLayout(
  size: { width: number; height: number } = { width: 600, height: 280 },
): () => void {
  const names = ['offsetWidth', 'offsetHeight', 'clientWidth', 'clientHeight'] as const;
  const saved = names.map(
    (n) => [n, Object.getOwnPropertyDescriptor(HTMLElement.prototype, n)] as const,
  );
  for (const n of names) {
    const base =
      Object.getOwnPropertyDescriptor(HTMLElement.prototype, n) ??
      Object.getOwnPropertyDescriptor(Element.prototype, n);
    Object.defineProperty(HTMLElement.prototype, n, {
      configurable: true,
      get(this: HTMLElement): number {
        if (this.getAttribute('role') === 'grid') {
          return n.endsWith('Width') ? size.width : size.height;
        }
        const v: unknown = base?.get?.call(this);
        return typeof v === 'number' ? v : 0;
      },
    });
  }
  return () => {
    for (const [n, d] of saved) {
      if (d === undefined) Reflect.deleteProperty(HTMLElement.prototype, n);
      else Object.defineProperty(HTMLElement.prototype, n, d);
    }
  };
}

/** The grid's box: `width` wide, its top at 100 px; every other element has none (jsdom). */
export function installGridBox(width: number): () => void {
  const rect = Object.getOwnPropertyDescriptor(Element.prototype, 'getBoundingClientRect');
  Element.prototype.getBoundingClientRect = function (this: Element) {
    if (this.hasAttribute('data-board-grid')) {
      return DOMRect.fromRect({ x: 0, y: 100, width, height: 4000 });
    }
    return DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 });
  };
  return () => {
    if (rect !== undefined) Object.defineProperty(Element.prototype, 'getBoundingClientRect', rect);
  };
}
