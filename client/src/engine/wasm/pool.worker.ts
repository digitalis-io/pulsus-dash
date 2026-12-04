/**
 * A rayon pool worker (plan #68 C1 §3.3, T03 §4.2): instantiates the engine on the render
 * worker's shared memory and runs one pool thread for good (`pool_run` parks in `Atomics.wait`
 * between jobs, which a worker may do). A failure of the thread is posted as `pool-error` (#611).
 */
import init, { pool_run } from 'virtual:dash-engine';
import type { PoolMessage, RenderToMain } from './protocol';

interface Scope {
  addEventListener(type: 'message', cb: (e: MessageEvent<PoolMessage>) => void): void;
  postMessage(m: RenderToMain): void;
}

const scope = self as unknown as Scope;
scope.addEventListener('message', (e) => {
  const m = e.data;
  void init({ module_or_path: m.module, memory: m.memory })
    .then(() => {
      pool_run(m.ptr);
    })
    .catch(() => {
      // #611: a trap in the thread rejects here, which raises no error event on main: say so (no
      // payload), and main fails the worker set.
      scope.postMessage({ t: 'pool-error' });
    });
});
