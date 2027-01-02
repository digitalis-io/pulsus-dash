/**
 * The lines of the log harness page `log-own-time` (T26-012): most begin with a time of their own, each in another form, and
 * some have none, so that they keep the stored one. The same `i` is always the same line.
 */
const LINES = [
  '2026-01-01T23:59:59.971Z INFO  request served method=GET path=/api/orders status=200 took=12ms',
  '2026-01-01 23:59:59,968 WARN  [main] pool is nearly full: 46 of 50 connections in use',
  'worker 3 heartbeat ok',
  'E0101 23:59:59.964123       1 reconcile.go:142] "could not update the status" object="shop/cart"',
  '    at com.example.orders.Service.place(Service.java:142)',
  '    at com.example.orders.Http.handle(Http.java:77)',
  'level=info ts=2026-01-01T23:59:59.96Z caller=head.go:512 msg="checkpoint done" took=3.2s',
  '{"time":"2026-01-01T23:59:59.955Z","level":"info","msg":"request served","status":200}',
  '10.0.0.7 - - [01/Jan/2026:23:59:59 +0000] "GET /api/cart HTTP/1.1" 200 512',
  '\u001b[2m2026-01-01T23:59:59.951Z\u001b[0m \u001b[32m INFO\u001b[0m orders::http: listening on port 9000',
  'Jan  1 23:59:59 node-2 kernel: eth0: link is up',
  '1767311999.948 [7] connection accepted from 10.0.0.7',
  'order 1234567890 is paid',
  'INFO  [main] 2026-01-01 23:59:59,944 Server.java:12 - ready',
  '{"level":"info","logger":"com.example.orders.Service","message":"order 42 was placed","time":"2026-01-01T23:59:59.94Z"}',
  '00:03:12.345 total for 7 steps',
  '2026-03-01T00:00:00Z is when the certificate ends',
] as const;

export const ownTimeLine = (i: number): string => LINES[i % LINES.length] ?? '';
