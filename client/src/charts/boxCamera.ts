/**
 * How a hand moves a standing scene of boxes (ADR-0100): turn, move and near, pure. The engine
 * counts distances in the one at which the scene fits, so nothing here knows the scene.
 */
import { BOX_HOME, type BoxesSpec, type BoxPose } from '../engine/boxes';

export const homeOf = (s: BoxesSpec): BoxPose => ({ ...BOX_HOME, ...s.home });

export const turned = (p: BoxPose, _dx: number, _dy: number): BoxPose => p;

export const moved = (p: BoxPose, _dx: number, _dy: number, _high: number): BoxPose => p;

export const nearer = (
  p: BoxPose,
  _factor: number,
  _x: number,
  _y: number,
  _high: number,
): BoxPose => p;

export const between = (_a: BoxPose, b: BoxPose, _k: number): BoxPose => b;
