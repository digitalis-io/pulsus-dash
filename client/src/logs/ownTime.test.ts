// unit:log-own-time (T26-012): which lines begin with a time of their own.
import { describe, expect, it } from 'vitest';
import { hasOwnTime } from './ownTime';

/** 2027-01-02T01:34:00.971Z */
const AT = Date.UTC(2027, 0, 2, 1, 34, 0, 971);
const S = String(Math.floor(AT / 1000));
const MS = String(AT);
const DAY = 86_400_000;
const has = (line: string, atMs = AT, rangeMs = DAY) => hasOwnTime(line, atMs, rangeMs);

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
    // The level, the thread or the process first.
    'INFO  [main] 2027-01-02 01:34:00,971 Server.java:12 - ready',
    'INFO  [Native-Transport-Requests-12] 2027-01-02 01:34:00,971 ready',
    '[main] INFO 2027-01-02 01:34:00,971 ready',
    '1:M 02 Jan 2027 01:34:00.971 * ready',
    'I, [2027-01-02T01:34:00.971123 #7]  INFO -- : ready',
    'Jan 02, 2027 1:34:00 AM com.example.Main run',
    '[01:34:00 INF] ready',
    '2027-01-02  1:34:00 7 [Note] ready',
    'https 2027-01-02T01:34:00.971123Z app/web/7 10.0.0.7:33317 ready',
    '10.0.0.7:33317 [02/Jan/2027:01:34:00.971] front back/web 0/0/1',
    '{"t":{"$date":"2027-01-02T01:34:00.971+00:00"},"s":"I","msg":"ready"}',
    '{"log":"a \\"b\\"\\n","time":"2027-01-02T01:34:00.971Z"}',
    // In another zone.
    '2027-01-02T15:34:00+14:00 ready',
    '2027-01-01 13:34:00 ready',
    '01/01/2027 20:34:00 ready',
    '07:04:00.971 INFO ready',
    '[07:19:01] ready',
  ])('%j has one', (line) => {
    expect(has(line)).toBe(true);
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
    // How long something took, and another day.
    '00:00:12.345 total',
    '[00:01:30] 45% done',
    '00:03:12.120 --> 00:03:14.880',
    '00:10:00 warning: the lease ends soon',
    '2028-05-01T00:00:00Z is when the certificate ends',
    '2027-06-01 10:00:00 next run of the backup',
    '1970-01-01T00:00:00Z the clock is not set',
    'Jun  1 10:00:00 is next',
    '{"id":7,"date":"2027-08-01T10:00:00Z","guests":2}',
    '{"id":7,"date":"2027-01-02T10:00:00Z","guests":2}',
    '2027-01-03T00:00:00Z is when the token ends',
    '[retry] 2027-01-02 02:00:00 is next',
    '10.0.0.7 - - [02/Jan/2026:01:34:00 +0000] "GET / HTTP/1.1" 200 7',
    // Out of sight on a phone.
    '{"level":"info","logger":"com.example.orders.Service","message":"order 1234 was placed","timestamp":"2027-01-02T01:34:00Z"}',
    `{"level":"info","service":"${'x'.repeat(30)}","time":"2027-01-02T01:34:00Z"}`,
    `level=info caller=${'x'.repeat(40)} ts=2027-01-02T01:34:00Z msg=ready`,
    `${'x'.repeat(45)} - - [02/Jan/2027:01:34:00 +0000] "GET / HTTP/1.1" 200 7`,
    `INFO [${'x'.repeat(39)}] 2027-01-02 01:34:00,971 ready`,
  ])('%j has none', (line) => {
    expect(has(line)).toBe(false);
  });

  it('digits count within a day of the stored time', () => {
    const off = (h: number) => has(`${S} ready`, AT + h * 3_600_000);
    expect([-20, 0, 20].map(off)).toEqual([true, true, true]);
    expect([-72, 72].map(off)).toEqual([false, false]);
  });

  it.each(['2027-01-02 01:34:00 ready', 'Jan  2 01:34:00 ready', 'I0102 01:34:00.971 ready'])(
    '%j counts where a zone explains what it is off',
    (line) => {
      const off = (min: number) => has(line, AT + min * 60_000);
      // Zones are from 12 hours behind to 14 before, by quarters of an hour.
      expect([0, 0.4, -60, 330, 345, 12 * 60, -14 * 60].map(off)).toEqual(Array(7).fill(true));
      expect([2, -7, 67, 13 * 60, -15 * 60, 24 * 60, 200 * 1440].map(off)).toEqual(
        Array(7).fill(false),
      );
    },
  );

  it('a time without seconds may be anywhere in its minute', () => {
    const at = Date.UTC(2027, 0, 2, 1, 34);
    expect([0, 30, 59].map((s) => has('2027-01-02 01:34 ready', at + s * 1000))).toEqual([
      true,
      true,
      true,
    ]);
    expect([-30, 120].map((s) => has('2027-01-02 01:34 ready', at + s * 1000))).toEqual([
      false,
      false,
    ]);
  });

  it('a day without a year is the one near the stored time', () => {
    const eve = Date.UTC(2026, 11, 31, 23, 59, 59);
    expect(has('Jan  1 00:00:01 ready', eve)).toBe(true);
    expect(has('Dec 31 23:59:59 ready', eve + 5_000)).toBe(true);
  });

  it('a time without a day counts at the same time of the day, in a list of a day at most', () => {
    const line = '01:34:00 INFO ready';
    expect([0, 20_000, 9 * 3_600_000, 5 * DAY].map((ms) => has(line, AT + ms))).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect([60_000, 420_000, -120_000].map((ms) => has(line, AT + ms))).toEqual([
      false,
      false,
      false,
    ]);
    expect(has(line, AT, DAY + 1)).toBe(false);
    expect(has('2027-01-02 01:34:00 INFO ready', AT, 30 * DAY)).toBe(true);
  });

  it('the codes of a terminal take no room', () => {
    expect(has(`${'\u001b[1m\u001b[32m'.repeat(5)}INFO\u001b[0m 2027-01-02 01:34:00 ready`)).toBe(
      true,
    );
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
      '[i]',
      '[',
      '1:m ',
      '{"t":{',
      'sat ',
      '\\\\',
    ].map((x) => x.repeat(50_000));
    const t0 = performance.now();
    for (let i = 0; i < 200; i += 1) for (const x of slow) has(x);
    // 4,000 lines, where a screen has some 60.
    expect(performance.now() - t0).toBeLessThan(500);
  });
});
