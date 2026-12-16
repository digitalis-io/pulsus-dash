/**
 * The lines of the log harness page `log-json` (#369, T26 §10 `golden:log-stream`): by entry, a
 * JSON line (nested objects, an array, a large integer and `2.50` as written), a logfmt line and a
 * plain line in turn. Deterministic: the same `i` is always the same line.
 */
const METHODS = ['GET', 'POST', 'PUT', 'DELETE'] as const;
const PATHS = ['/api/orders', '/api/cart', '/api/payments', '/api/users'] as const;

export function jsonLine(i: number): string {
  const method = METHODS[i % METHODS.length] ?? 'GET';
  const path = `${PATHS[(i >> 2) % PATHS.length] ?? '/'}/${String(1000 + (i % 997))}`;
  switch (i % 3) {
    case 0:
      return (
        `{"level":"info","msg":"request served","http":{"method":"${method}","path":"${path}",` +
        `"status":${String(i % 11 === 0 ? 503 : 200)},"headers":{"accept":"application/json"}},` +
        `"duration_ms":2.50,"tags":["edge","eu-west-1",${String(i % 5)}],` +
        `"trace_id":"4bf92f3577b34da6a3ce929d0e0e${String(4736 + (i % 9000)).padStart(4, '0')}",` +
        `"order_id":12345678901234567890,"cached":${i % 2 === 0 ? 'true' : 'false'},"user":null}`
      );
    case 1:
      return `level=info msg="cache refresh done" keys=${String(i % 97)} took=3.20ms region=eu-west-1`;
    default:
      return `worker ${String(i % 8)} heartbeat ok`;
  }
}

/** `jsonWide` (#379, `e2e:log-fling`): entry `i % 10 === 3` is one object of 150 keys of 120
 *  characters each, so its wrapped line passes 100 lines and its open tree scrolls inside its row;
 *  every other entry is `jsonLine(i)`. */
export function jsonWideLine(i: number): string {
  if (i % 10 !== 3) return jsonLine(i);
  const pairs: string[] = [];
  for (let k = 0; k < 150; k += 1) {
    pairs.push(`"key_${String(k).padStart(3, '0')}":"${'v'.repeat(119)}${String(k % 10)}"`);
  }
  return `{${pairs.join(',')}}`;
}
