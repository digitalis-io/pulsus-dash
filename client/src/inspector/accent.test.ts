// unit:inspector-accent (owner decision 2026-12-01, T25 §4.4): the context accent of every target
// kind, and the label keys' kinds and hues.
import { describe, expect, it } from 'vitest';
import { seriesColourIndex } from '../engine/canvas2d/seriesColour';
import { accentOf, labelHue, labelKind } from './accent';
import type { InspectorTarget } from './types';

const log = (level: 'error' | 'unknown'): InspectorTarget => ({
  type: 'logLine',
  streamKey: 's',
  labels: {},
  tsNs: 0n,
  level,
  line: 'x',
  metadata: null,
  parsed: null,
});

const point: InspectorTarget = {
  type: 'point',
  vis: 'line',
  key: 'a3',
  labels: { verb: 'read' },
  name: 'read',
  tMs: 0,
  value: 1,
};

describe('unit:inspector-accent', () => {
  it('a log line takes its level; an unknown level is neutral', () => {
    expect(accentOf(log('error'), null)).toEqual({ kind: 'level', level: 'error' });
    expect(accentOf(log('unknown'), null)).toEqual({ kind: 'none' });
  });

  it('a point takes the colour the chart drew its series in; a crossed state wins', () => {
    expect(accentOf(point, null)).toEqual({
      kind: 'series',
      index: seriesColourIndex({ key: 'a3', labels: { verb: 'read' } }),
    });
    expect(accentOf(point, 'failing')).toEqual({ kind: 'state', state: 'failing' });
  });

  it('a point and a value take the colour given to their series (T28-004)', () => {
    const value: InspectorTarget = {
      type: 'value',
      key: 'a3',
      labels: { verb: 'read' },
      name: 'read',
      value: 1,
      tMs: null,
      state: null,
    };
    for (const target of [point, value]) {
      expect(accentOf(target, null, { a3: 6 })).toEqual({ kind: 'series', index: 6 });
      expect(accentOf(target, null, { b4: 6 })).toEqual(accentOf(target, null));
      expect(accentOf(target, 'watch', { a3: 6 })).toEqual({ kind: 'state', state: 'watch' });
    }
  });

  it('a value without a series and a heatmap bucket are neutral', () => {
    expect(
      accentOf(
        { type: 'value', key: null, labels: {}, name: 'x', value: 1, tMs: null, state: null },
        null,
      ),
    ).toEqual({ kind: 'none' });
    expect(
      accentOf(
        {
          type: 'bucket',
          index: 0,
          tMs: 0,
          toMs: 1,
          lower: null,
          upper: 1,
          count: 1,
          countUnit: { kind: 'none' },
        },
        null,
      ),
    ).toEqual({ kind: 'none' });
  });

  it('well-known label keys, with their common prefixes and suffixes', () => {
    expect(labelKind('namespace')).toBe('namespace');
    expect(labelKind('k8s_namespace_name')).toBe('namespace');
    expect(labelKind('pod')).toBe('pod');
    expect(labelKind('service_name')).toBe('service');
    expect(labelKind('cluster')).toBe('cluster');
    expect(labelKind('instance')).toBe('instance');
    expect(labelKind('node')).toBe('instance');
    expect(labelKind('job')).toBe('job');
    expect(labelKind('container')).toBe('container');
    expect(labelKind('container_runtime')).toBeNull();
    expect(labelKind('app')).toBeNull();
  });

  it('a key has one hue in 0..7, the same every time', () => {
    for (const k of ['app', 'pod', 'namespace', '', 'a-very-long-label-name']) {
      const h = labelHue(k);
      expect(h).toBeGreaterThanOrEqual(0);
      expect(h).toBeLessThan(8);
      expect(labelHue(k)).toBe(h);
    }
    expect(new Set(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map(labelHue)).size).toBeGreaterThan(3);
  });
});
