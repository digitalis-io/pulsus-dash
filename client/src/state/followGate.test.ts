/**
 * The board's follow gate (ADR-0048): a chart whose refresh answer is in waits while another chart
 * still loads its own, and all are let go together when the last one is in, or at the round's
 * deadline; a chart that leaves (another window change, an unmount) no longer holds the others.
 */
import { describe, expect, it } from 'vitest';
import { FOLLOW_HOLD_MS } from '../engine/controller/morph';
import { FOLLOW_GATE_MS, FollowGate, type FollowGateTimers } from './followGate';

/** A manual clock for the gate's timer. */
function timers(): FollowGateTimers & { advance: (ms: number) => void; pending: () => number } {
  let now = 0;
  let next = 1;
  const due = new Map<number, { at: number; fn: () => void }>();
  return {
    setTimer: (fn, ms) => {
      const id = next++;
      due.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimer: (id) => {
      due.delete(id);
    },
    advance: (ms) => {
      now += ms;
      for (const [id, t] of [...due]) {
        if (t.at > now) continue;
        due.delete(id);
        t.fn();
      }
    },
    pending: () => due.size,
  };
}

describe('follow gate', () => {
  it('gate timing', () => {
    // A refresh's slowest real answers (a line's head bucket, about 1.5 s) are let in: the controller
    // holds 3 s, and the gate lets its charts go before that.
    expect(FOLLOW_HOLD_MS).toBe(3_000);
    expect(FOLLOW_GATE_MS).toBeLessThan(FOLLOW_HOLD_MS);
  });

  it('gate lets every chart go with the last answer', () => {
    const t = timers();
    const gate = new FollowGate(t);
    const [a, b, c] = [{}, {}, {}];
    const went: string[] = [];
    gate.hold(a);
    gate.hold(b);
    gate.hold(c);
    gate.ready(a, () => went.push('a'));
    gate.ready(b, () => went.push('b'));
    // Two answers are in; the third still loads: nothing glides yet.
    expect(went).toEqual([]);
    expect(gate.waiting(a)).toBe(true);
    gate.ready(c, () => went.push('c'));
    // The last answer lets all go, in one task, the waiting ones first.
    expect(went).toEqual(['a', 'b', 'c']);
    expect(gate.waiting(a)).toBe(false);
    // The round ended: its deadline is cleared.
    expect(t.pending()).toBe(0);
  });

  it('gate passes a chart through when nothing else loads', () => {
    const gate = new FollowGate(timers());
    const a = {};
    const went: string[] = [];
    // A follow's answer that was never held back (no load) goes at once.
    gate.ready(a, () => went.push('a'));
    expect(went).toEqual(['a']);
  });

  it('gate deadline', () => {
    const t = timers();
    const gate = new FollowGate(t);
    const [a, b, c] = [{}, {}, {}];
    const went: string[] = [];
    gate.hold(a);
    gate.hold(b);
    gate.hold(c);
    t.advance(400);
    gate.ready(a, () => went.push('a'));
    t.advance(FOLLOW_GATE_MS - 401);
    expect(went).toEqual([]);
    // The round's time is up (from its first load): the waiting go.
    t.advance(1);
    expect(went).toEqual(['a']);
    // Until the round ends, each answer goes as it comes.
    gate.ready(b, () => went.push('b'));
    expect(went).toEqual(['a', 'b']);
    gate.ready(c, () => went.push('c'));
    expect(went).toEqual(['a', 'b', 'c']);
    // A new round waits again.
    gate.hold(a);
    gate.hold(b);
    gate.ready(a, () => went.push('a2'));
    expect(went).toEqual(['a', 'b', 'c']);
    gate.ready(b, () => went.push('b2'));
    expect(went).toEqual(['a', 'b', 'c', 'a2', 'b2']);
  });

  it('gate leave', () => {
    const t = timers();
    const gate = new FollowGate(t);
    const [a, b] = [{}, {}];
    const went: string[] = [];
    gate.hold(a);
    gate.hold(b);
    gate.ready(a, () => went.push('a'));
    expect(went).toEqual([]);
    // The chart still loading leaves (unmounted): the waiting one goes.
    gate.leave(b);
    expect(went).toEqual(['a']);
    expect(t.pending()).toBe(0);
    // A waiting chart that leaves is not let go later.
    gate.hold(a);
    gate.hold(b);
    gate.ready(a, () => went.push('a2'));
    gate.leave(a);
    expect(gate.waiting(a)).toBe(false);
    gate.ready(b, () => went.push('b2'));
    expect(went).toEqual(['a', 'b2']);
  });

  it('gate hold again', () => {
    const gate = new FollowGate(timers());
    const [a, b] = [{}, {}];
    const went: string[] = [];
    gate.hold(a);
    gate.hold(b);
    gate.ready(a, () => went.push('a'));
    // A new tick before the round ended: the waiting chart loads again, so it is not let go, and
    // the other now waits for it.
    gate.hold(a);
    expect(gate.waiting(a)).toBe(false);
    gate.ready(b, () => went.push('b'));
    expect(went).toEqual([]);
    gate.ready(a, () => went.push('a2'));
    expect(went).toEqual(['b', 'a2']);
  });
});
