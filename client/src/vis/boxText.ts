/** A name cut to the room of its box. */

export interface Cut {
  /** What to write; empty when nothing fits. */
  readonly text: string;
  /** Its width, px. */
  readonly width: number;
  /** Whether it is the name itself. */
  readonly whole: boolean;
}

export const boxText = (
  _g: CanvasRenderingContext2D,
  text: string,
  _font: string,
  _room: number,
): Cut => ({ text, width: 0, whole: false });

export const forgetWidths = (): void => undefined;
