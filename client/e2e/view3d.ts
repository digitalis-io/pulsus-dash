/**
 * Helpers of the 3D view specs (#69 Part 1): the gallery's 3D set (`&set=3d`, `dev/Gallery3d.tsx`)
 * and the test build's hooks (`window.__dashTest`, `engine/testHooks.ts`, the probe build only).
 */
import type { Locator, Page } from '@playwright/test';
import { GALLERY_URL } from './helpers.ts';

export const SET_3D = `${GALLERY_URL}&set=3d`;

export function entry(page: Page, id: string): Locator {
  return page.locator(`[data-gallery-id="${id}"]`);
}

/** The chart host of an entry: `data-view3d` (`2d` | `3d`) and `data-view-p` follow `view3d`. */
export function chart(page: Page, id: string): Locator {
  return entry(page, id).locator('[data-frame-id]');
}

export function button3d(page: Page, id: string): Locator {
  return entry(page, id).getByRole('button', { name: '3D view' });
}

/** Every `data-view-p` value the host showed since `watchP`, in order. */
export async function watchP(page: Page, id: string): Promise<void> {
  await chart(page, id).evaluate((el) => {
    const seen: string[] = [];
    (el as HTMLElement & { __pSeen?: string[] }).__pSeen = seen;
    new MutationObserver(() => {
      seen.push(el.getAttribute('data-view-p') ?? '');
    }).observe(el, { attributes: true, attributeFilter: ['data-view-p'] });
  });
}

export async function seenP(page: Page, id: string): Promise<number[]> {
  return chart(page, id).evaluate((el) =>
    ((el as HTMLElement & { __pSeen?: string[] }).__pSeen ?? []).map(Number),
  );
}

export interface TestHooks {
  device(): Promise<{ deviceId: number; devicesCreated: number }>;
  contexts(): Promise<{ viewport: number; frameId: string | null; type: string }[]>;
  text(
    frameId: string,
  ): Promise<{ text: string; faces: string[]; advance: number; x: number; y: number }[]>;
  instances(
    frameId: string,
    p: number,
  ): Promise<{
    series: number;
    lanes: number[];
    fadeFrom: number;
    fadeAlpha: number;
    planeAlpha: number;
    planes: number;
    ribbon: boolean;
  }>;
  /** The renderer's upload counters of a frame (`debug_counters`). */
  counters(frameId: string): Promise<{
    valueEncodes: number;
    rangesBuilds: number;
    valueSlices: number;
    /** #410: 3D fill geometry bytes uploaded. */
    fillBytes: number;
    /** #410 part 2: 3D marks geometry bytes uploaded (bars' boxes, points' sprites). */
    marksBytes: number;
  }>;
  /** The frame's last View record: its camera (`engine/testHooks.ts`); null: none sent. */
  view(frameId: string): Promise<ViewRecord | null>;
  /** Resolves with `performance.now()` when the frame's next `drawn` reaches the main thread. */
  nextDrawn(frameId: string): Promise<number>;
}

/** A View record as the view controller sends it (`controller/view.ts` `ViewRecord`). */
export interface ViewRecord {
  readonly mode: 'flat' | 'morph' | 'orbit';
  readonly t: number;
  readonly p: number;
  readonly pose: {
    readonly yaw: number;
    readonly pitch: number;
    readonly distance: number;
    readonly target: readonly [number, number, number];
    readonly projection: {
      readonly kind: string;
      readonly fovY?: number;
      readonly halfHeight?: number;
    };
    readonly depth: number;
  };
}

/** The frame id of an entry's chart. */
export async function frameIdOf(page: Page, id: string): Promise<string> {
  const f = await chart(page, id).getAttribute('data-frame-id');
  if (f === null) throw new Error(`${id}: no frame`);
  return f;
}
