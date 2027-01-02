// unit:log-own-time (T26-012): which lines begin with a time of their own.
import { describe, expect, it } from 'vitest';
import { hasOwnTime } from './ownTime';

/** 2027-01-02T01:34:00.971Z */
const AT = Date.UTC(2027, 0, 2, 1, 34, 0, 971);
const S = String(Math.floor(AT / 1000));
const MS = String(AT);

describe('unit:log-own-time', () => {
  it.each([
    '2027-01-02T01:34:00Z ready',
    '2027-01-02T01:34:00.971123456+01:00 ready',
    '2027-01-02T01:34:00+0100 ready',
    '2027-01-02 01:34:00,971 INFO ready',
    '2027-01-02 01:34:00.971 UTC [42] LOG:  ready',
    '2027-01-02 01:34:00.971:INFO:main: ready',
    '2027-01-02 - 01:34:00 - ready',
    '2027-01-02T01:34:00Z',
    '2027/01/02 01:34:00 [error] 7#7: refused',
    '2027.01.02 01:34:00 ready',
    '20270102T013400Z ready',
    '[2027-01-02 01:34:00] ready',
    '[2027-01-02T01:34:00.971Z][INFO] ready',
    '[02/Jan/2027:01:34:00 +0000] ready',
    '02-Jan-2027 01:34:00.971 INFO ready',
    '02 Jan 2027 01:34:00 ready',
    'Sat, 02 Jan 2027 01:34:00 GMT ready',
    '01/02/2027 1:34:00 AM ready',
    'Jan  2 01:34:00 host app[1]: ready',
    '<34>Jan  2 01:34:00 host app: ready',
    '<165>1 2027-01-02T01:34:00.971Z host app - - ready',
    '[Sat Jan 02 01:34:00.971123 2027] [core:notice] ready',
    'I0102 01:34:00.971123       1 main.go:7] ready',
    'E20270102 01:34:00.971123 7 main.cc:7] refused',
    '01:34:00.971 [main] INFO ready',
    '01:34:00 INFO ready',
    '[01:34:00] ready',
    'INFO 2027-01-02 01:34:00 ready',
    '[INFO] 2027-01-02 01:34:00 ready',
    'WARN: [2027-01-02T01:34:00Z] ready',
    '[I 2027-01-02 01:34:00.971 app] ready',
    '\u001b[2m2027-01-02T01:34:00.971Z\u001b[0m \u001b[32m INFO\u001b[0m ready',
    '\u001b[32mINFO\u001b[0m[2027-01-02T01:34:00Z] ready',
    `${S} ready`,
    `${MS} ready`,
    `${S}.971 [0] ready`,
    `[${MS}] ready`,
    `${MS}000000 ready`,
    'time="2027-01-02T01:34:00Z" level=info msg=ready',
    'ts=2027-01-02T01:34:00.971Z caller=main.go:7 level=info msg=ready',
    'level=info ts=2027-01-02T01:34:00.971Z msg=ready',
    't=2027-01-02T01:34:00+0000 lvl=info msg=ready',
    `level=info ts=${S}.971 msg=ready`,
    '{"time":"2027-01-02T01:34:00.971Z","level":"info","msg":"ready"}',
    '{ "level": "info", "ts": "2027-01-02T01:34:00.971Z", "msg": "ready" }',
    '{"@timestamp":"2027-01-02T01:34:00.971Z","message":"ready"}',
    `{"level":"info","ts":${S}.971123,"msg":"ready"}`,
    `{"level":30,"time":${MS},"pid":7,"msg":"ready"}`,
    // Access logs: the address or host, the ident and the user come first.
    '10.0.0.7 - - [02/Jan/2027:01:34:00 +0000] "GET / HTTP/1.1" 200 7',
    '10.0.0.7 - ann [02/Jan/2027:01:34:00 +0000] "GET / HTTP/1.1" 200 7 "-" "agent/1.0"',
    '10.0.0.7 ident ann [02/Jan/2027:01:34:00 -0730] "GET / HTTP/1.1" 200 7',
    '::1 - - [02/Jan/2027:01:34:00 +0000] "GET / HTTP/1.1" 200 7',
    '2001:db8::7 - - [02/Jan/2027:01:34:00 +0000] "GET / HTTP/1.1" 200 7',
    '[2001:db8::7] - - [02/Jan/2027:01:34:00 +0000] "GET / HTTP/1.1" 200 7',
    'web1 - - [02/Jan/2027:01:34:00 +0000] "GET / HTTP/1.1" 200 7',
    '- - - [02/Jan/2027:01:34:00 +0000] "GET / HTTP/1.1" 200 7',
    'shop.example:443 10.0.0.7 - - [02/Jan/2027:01:34:00 +0000] "GET / HTTP/1.1" 200 7',
    'shop.example - - - [02/Jan/2027:01:34:00 +0000] "GET / HTTP/1.1" 200 7',
  ])('%j has one', (line) => {
    expect(hasOwnTime(line, AT)).toBe(true);
  });

  it.each([
    '',
    'ready',
    '    at com.example.Main(Main.java:42)',
    'ready at 2027-01-02T01:34:00Z',
    'job 2027-01-02T01:34:00Z is ready',
    // A day, and no time of it.
    '2027-01-02 backup is ready',
    '2027-13-02 01:34:00 ready',
    '2027-01-02 25:34:00 ready',
    '2027-01-02 01:34:00abc',
    // Ids, numbers, addresses, versions, how long it took.
    '1234567890 is the id of the order',
    '1234567890123 is the id of the order',
    `${S}5 ready`,
    `${S}-17 ready`,
    `${S}abc ready`,
    '42 rows in 7 ms',
    '20270102 ready',
    '10.12.13.14 - - ready',
    // Near the form of an access log, and not it.
    'ready [02/Jan/2027:01:34:00 +0000] "GET / HTTP/1.1" 200 7',
    'the job ran [02/Jan/2027:01:34:00 +0000] "nightly"',
    'backup - done [02/Jan/2027:01:34:00 +0000]',
    '10.0.0.7 - - was here at [02/Jan/2027:01:34:00 +0000] "GET / HTTP/1.1" 200 7',
    '10.0.0.7 - - [42] "GET / HTTP/1.1" 200 7',
    '10.0.0.7 - - [02/Jan/2027:25:34:00 +0000] "GET / HTTP/1.1" 200 7',
    `${'x'.repeat(200)} - - [02/Jan/2027:01:34:00 +0000] "GET / HTTP/1.1" 200 7`,
    '10:20:30:40:50:60 joined',
    '01:34:00 since the last one',
    '1.27.3 ready',
    '3f2a1c9e-1111-2222-3333-444455556666 ready',
    'E0102 is the code of the error',
    'May 2 apples',
    'INFO ready',
    'level=info msg=ready',
    'timeout=2027-01-02T01:34:00Z msg=ready',
    'level=info time=12.5 msg=ready',
    'msg="a b" started_at=2027-01-02T01:34:00Z',
    '{"msg":"ready"}',
    '{"level":"info","time":12.5,"msg":"ready"}',
    '{"order":{"time":"2027-01-02T01:34:00Z"}}',
    `{"msg":"${'x'.repeat(300)}","time":"2027-01-02T01:34:00Z"}`,
    '{"a":1,"b":2,"c":3,"d":4,"e":5,"time":"2027-01-02T01:34:00Z"}',
  ])('%j has none', (line) => {
    expect(hasOwnTime(line, AT)).toBe(false);
  });

  it('digits are a time only near the stored one; any other form may differ from it', () => {
    expect(hasOwnTime(`${S} ready`, AT + 3_600_000)).toBe(true);
    expect(hasOwnTime(`${S} ready`, AT + 3 * 86_400_000)).toBe(false);
    expect(hasOwnTime('2019-05-06 07:08:09 ready', AT)).toBe(true);
  });

  it('a line made to be slow is read at once', () => {
    const slow = [
      ' ',
      '[',
      'info ',
      '<1>1 ',
      '\u001b[32m',
      '1',
      '2027-01-02 ',
      'jan ',
      'a=1 ',
      '{"a":1,',
      '"',
      'a.b ',
      '- ',
      '.:',
    ].map((x) => x.repeat(50_000));
    const t0 = performance.now();
    for (let i = 0; i < 200; i += 1) for (const x of slow) hasOwnTime(x, AT);
    // 2,800 lines, where a screen has some 60.
    expect(performance.now() - t0).toBeLessThan(500);
  });
});
