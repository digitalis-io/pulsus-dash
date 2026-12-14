//go:build itest

package notify_test

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The heartbeat's delivery itests (#645 §4.3): a parked job (send_at set) is never sent at or
// after its expires_at, whichever step a delay lands in, and a schema-20 claim (due_at only) never
// reaches one before it expired.

// hbE is the itests' E (poll 2 s): a job may start its send until target + 3.4 s.
const hbE = 3400 * time.Millisecond

// parkHB inserts a heartbeat job of cp parked at target (sendIn from Postgres's clock): send_at,
// expires_at = send_at + E, due_at = expires_at + 1 s, timeout timeoutMs. It returns the job id
// and its target and expiry on the Postgres clock.
func (e *env) parkHB(t *testing.T, cp uuid.UUID, sendIn time.Duration, timeoutMs int64) (uuid.UUID, time.Time, time.Time) {
	t.Helper()
	id := uuid.New()
	target := time.Now() // replaced by the row's value below
	payload, _ := json.Marshal(model.HeartbeatNotification(e.org, target.Add(-time.Second), target))
	key := core.HeartbeatJobKey(e.org, cp, "hook", target.Add(sendIn))
	r := storetest.QueryRows(t, e.tdb.SuperURL, `INSERT INTO delivery_jobs (org_id, id, idem_key, contact_point_id, integration_uid, integration_idx,
		integration_kind, kind, send_at, due_at, expires_at, max_attempts, timeout_ms, fencing, payload)
		SELECT $1, $2, $3, $4, 'hook', 0, 'webhook', 'notification', s, s + $6::interval + interval '1 second', s + $6::interval, 3, $7, 1, $8::jsonb
		FROM (SELECT clock_timestamp() + $5::interval AS s) x
		RETURNING (extract(epoch FROM send_at) * 1e6)::bigint::text, (extract(epoch FROM expires_at) * 1e6)::bigint::text`,
		uuid.UUID(e.org), id, key[:], cp, ms(sendIn), ms(hbE), timeoutMs, string(payload))
	if len(r) != 1 {
		t.Fatalf("park: %v", r)
	}
	us := func(s string) time.Time { v, _ := strconv.ParseInt(s, 10, 64); return time.UnixMicro(v) }
	return id, us(r[0][0]), us(r[0][1])
}

func ms(d time.Duration) string { return strconv.FormatInt(d.Milliseconds(), 10) + " milliseconds" }

// claimProxy forwards TCP to Postgres. Armed with an instant, it holds the reply to the next
// ClaimDeliveryJobs statement (found by its sqlc name in a Parse, then by its prepared name in a
// Bind) until that instant, and records when it forwarded it. refuse makes it drop every
// connection and refuse new ones.
type claimProxy struct {
	url string
	mu  sync.Mutex
	// armed is the instant the next claim reply is held until (zero: not armed).
	armed     time.Time
	forwarded time.Time
	afterHold func() // called right after the held reply was forwarded
	refusing  bool
	conns     map[net.Conn]net.Conn
}

func newClaimProxy(t *testing.T, target string) *claimProxy {
	t.Helper()
	rest := target[strings.LastIndex(target, "@")+1:]
	upstream := rest[:strings.IndexAny(rest, "/?")]
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	p := &claimProxy{url: strings.Replace(target, upstream, ln.Addr().String(), 1), conns: map[net.Conn]net.Conn{}}
	go func() {
		for {
			down, err := ln.Accept()
			if err != nil {
				return
			}
			p.mu.Lock()
			refusing := p.refusing
			p.mu.Unlock()
			if refusing {
				_ = down.Close()
				continue
			}
			up, err := net.Dial("tcp", upstream)
			if err != nil {
				_ = down.Close()
				continue
			}
			p.mu.Lock()
			p.conns[down] = up
			p.mu.Unlock()
			c := &proxyConn{p: p, stmts: map[string]bool{}}
			go c.client(up, down)
			go c.server(down, up)
		}
	}()
	t.Cleanup(func() {
		_ = ln.Close()
		p.drop()
	})
	return p
}

func (p *claimProxy) arm(until time.Time) {
	p.mu.Lock()
	p.armed = until
	p.mu.Unlock()
}

func (p *claimProxy) forwardedAt() time.Time {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.forwarded
}

func (p *claimProxy) drop() {
	p.mu.Lock()
	defer p.mu.Unlock()
	for d, u := range p.conns {
		_ = d.Close()
		_ = u.Close()
		delete(p.conns, d)
	}
}

func (p *claimProxy) refuse(on bool) {
	p.mu.Lock()
	p.refusing = on
	p.mu.Unlock()
	if on {
		p.drop()
	}
}

// proxyConn is one proxied connection: the client side parses the frontend messages to find the
// claim; hold is the instant the server side holds the claim's reply until.
type proxyConn struct {
	p     *claimProxy
	mu    sync.Mutex
	stmts map[string]bool // prepared statement names of the claim
	hold  time.Time
}

const claimMarker = "-- name: ClaimDeliveryJobs"

// client forwards the frontend stream (down → up), parsing its messages after the startup one.
func (c *proxyConn) client(up, down net.Conn) {
	defer func() { _ = up.Close(); _ = down.Close() }()
	var buf []byte
	started := false
	chunk := make([]byte, 32<<10)
	for {
		n, err := down.Read(chunk)
		if n > 0 {
			buf = append(buf, chunk[:n]...)
			for {
				if !started {
					if len(buf) < 4 {
						break
					}
					l := int(binary.BigEndian.Uint32(buf[:4]))
					if len(buf) < l {
						break
					}
					started, buf = true, buf[l:]
					continue
				}
				if len(buf) < 5 {
					break
				}
				l := int(binary.BigEndian.Uint32(buf[1:5]))
				if len(buf) < 1+l {
					break
				}
				c.message(buf[0], buf[5:1+l])
				buf = buf[1+l:]
			}
			if _, werr := up.Write(chunk[:n]); werr != nil {
				return
			}
		}
		if err != nil {
			return
		}
	}
}

func cstrings(b []byte, n int) []string {
	var out []string
	for range n {
		i := bytes.IndexByte(b, 0)
		if i < 0 {
			return out
		}
		out = append(out, string(b[:i]))
		b = b[i+1:]
	}
	return out
}

// message notes a claim: a Parse of its text (named or not), or a Bind of its prepared name.
func (c *proxyConn) message(typ byte, body []byte) {
	claim := false
	switch typ {
	case 'P':
		s := cstrings(body, 2)
		if len(s) == 2 && strings.Contains(s[1], claimMarker) {
			c.mu.Lock()
			c.stmts[s[0]] = true
			c.mu.Unlock()
			claim = true
		}
	case 'B':
		s := cstrings(body, 2)
		c.mu.Lock()
		claim = len(s) == 2 && c.stmts[s[1]]
		c.mu.Unlock()
	case 'Q':
		claim = strings.Contains(string(body), claimMarker)
	}
	if !claim {
		return
	}
	c.p.mu.Lock()
	until := c.p.armed
	c.p.armed = time.Time{}
	c.p.mu.Unlock()
	if !until.IsZero() {
		c.mu.Lock()
		c.hold = until
		c.mu.Unlock()
	}
}

// server forwards the backend stream (up → down), holding it while a claim's hold is pending.
func (c *proxyConn) server(down, up net.Conn) {
	defer func() { _ = up.Close(); _ = down.Close() }()
	chunk := make([]byte, 32<<10)
	for {
		n, err := up.Read(chunk)
		if n > 0 {
			c.mu.Lock()
			hold := c.hold
			c.hold = time.Time{}
			c.mu.Unlock()
			if !hold.IsZero() {
				time.Sleep(time.Until(hold))
			}
			if _, werr := down.Write(chunk[:n]); werr != nil {
				return
			}
			if !hold.IsZero() {
				c.p.mu.Lock()
				c.p.forwarded = time.Now()
				after := c.p.afterHold
				c.p.mu.Unlock()
				if after != nil {
					after()
				}
			}
		}
		if err != nil {
			return
		}
	}
}

// TestStrictExpiryDelayedClaim (#645 §4.3): a parked heartbeat job is never sent at or after its
// expires_at: (a) claimed past it, (b) held before or in the mark past it, (d) held after the mark
// past it, (e) a retry whose wait passes it, (g) a claim lost after the mark (re-claimed at least
// 13 s later, past it), (h) a claim reply held until after it, (i) one held to 0.5 s before it then
// 1 s after the mark, (j) as (h) with Postgres gone right after the reply: each ends expired
// without a send. (c) a 2 s pause after the mark and (f) a short retry inside E send once, starting
// by expires_at and arriving by target + W.
func TestStrictExpiryDelayedClaim(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		type tc struct {
			name    string
			sendIn  time.Duration
			timeout int64
			answer  func(int, http.ResponseWriter, *http.Request)
			hook    func(exp time.Time) func(notify.HookPoint, *notify.HookInfo) bool
			proxy   func(p *claimProxy, exp time.Time)
			sent    bool
			reqs    int // requests the receiver gets
			// transit, when set, holds each request from its arrival until transit(arrival, expiry)
			// before the receiver records and answers it; late: the record is past the expiry and
			// within the 5 s send timeout of the arrival.
			transit func(arrived, exp time.Time) time.Time
			late    bool
			// anchor restarts a delivered case's E at its claim (#711): at the first claim pass at
			// or after the target, expires_at becomes the Postgres clock + anchoredLifetime (due_at
			// 1 s later), so the steps a loaded host stretches before the delay under test are not
			// charged against a 3.4 s E.
			anchor bool
		}
		sleepAt := func(at notify.HookPoint, until func(exp time.Time) time.Time) func(time.Time) func(notify.HookPoint, *notify.HookInfo) bool {
			return func(exp time.Time) func(notify.HookPoint, *notify.HookInfo) bool {
				var once sync.Once
				return func(p notify.HookPoint, _ *notify.HookInfo) bool {
					if p == at {
						once.Do(func() { time.Sleep(time.Until(until(exp))) })
					}
					return true
				}
			}
		}
		pastExp := func(exp time.Time) time.Time { return exp.Add(500 * time.Millisecond) }
		retryAfter := func(s string) func(int, http.ResponseWriter, *http.Request) {
			return func(i int, w http.ResponseWriter, _ *http.Request) {
				if i == 0 {
					w.Header().Set("Retry-After", s)
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				w.WriteHeader(http.StatusOK)
			}
		}
		cases := []tc{
			{name: "a claimed past expiry", sendIn: -5 * time.Second},
			{name: "b held before the mark", hook: sleepAt(notify.HookBeforeMark, pastExp)},
			{name: "b held in the mark", hook: sleepAt(notify.HookInMark, pastExp)},
			{name: "c 2 s after the mark", hook: sleepAt(notify.HookAfterMark, func(time.Time) time.Time { return time.Now().Add(2 * time.Second) }), sent: true, reqs: 1,
				anchor: true},
			{name: "d held after the mark", hook: sleepAt(notify.HookAfterMark, pastExp)},
			{name: "k held at the send boundary", hook: sleepAt(notify.HookBeforeSend, pastExp)},
			{name: "e backoff past expiry", answer: retryAfter("10"), reqs: 1},
			{name: "f backoff inside E", answer: retryAfter("1"), sent: true, reqs: 2, anchor: true},
			// (l) The send starts before the expiry and reaches the receiver (recorded) only after it,
			// within the send's 5 s timeout: delivered. (m) The run is held at the notifier boundary
			// until 0.5 s before the expiry and the receiver answers 4 s after the send started: the
			// timeout runs from that start, so it is delivered too.
			{name: "l sent before expiry, received after it", transit: func(_, exp time.Time) time.Time { return exp.Add(500 * time.Millisecond) },
				sent: true, reqs: 1, late: true},
			{name: "m held at the boundary before expiry, answered within the timeout", transit: func(arrived, _ time.Time) time.Time {
				return arrived.Add(4 * time.Second)
			}, hook: sleepAt(notify.HookBeforeSend, func(exp time.Time) time.Time { return exp.Add(-500 * time.Millisecond) }), sent: true, reqs: 1, late: true},
			{name: "g claim lost after the mark", timeout: 1000},
			{name: "h claim reply held past expiry", proxy: func(p *claimProxy, exp time.Time) { p.arm(exp.Add(time.Second)) }},
			{name: "i claim reply held then 1 s after the mark", proxy: func(p *claimProxy, exp time.Time) { p.arm(exp.Add(-500 * time.Millisecond)) },
				hook: sleepAt(notify.HookAfterMark, func(time.Time) time.Time { return time.Now().Add(time.Second) })},
			{name: "j claim reply held then Postgres gone", proxy: func(p *claimProxy, exp time.Time) {
				p.mu.Lock()
				p.afterHold = func() { go p.refuse(true) }
				p.mu.Unlock()
				p.arm(exp.Add(time.Second))
			}},
		}
		for _, x := range cases {
			t.Run(c.Name+"/"+x.name, func(t *testing.T) {
				t.Parallel()
				e := newEnv(t, c)
				answer := x.answer
				if answer == nil {
					answer = status(200)
				}
				var rc *receiver
				var arrivedMu sync.Mutex
				var arrivals []time.Time
				var expAt time.Time // set once the job is parked
				if x.transit != nil {
					rc = newTransitReceiver(t, func(arrived time.Time) {
						arrivedMu.Lock()
						arrivals = append(arrivals, arrived)
						e := expAt
						arrivedMu.Unlock()
						time.Sleep(time.Until(x.transit(arrived, e)))
					}, answer)
				} else {
					rc = newReceiver(t, answer)
				}
				cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 2, TimeoutSeconds: 5, Heartbeat: true,
					Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
				sendIn := x.sendIn
				if sendIn == 0 {
					sendIn = 2 * time.Second
				}
				timeout := x.timeout
				if timeout == 0 {
					timeout = 5000
				}
				id, target, exp := e.parkHB(t, cp, sendIn, timeout)
				arrivedMu.Lock()
				expAt = exp
				arrivedMu.Unlock()
				o := wopts{workers: 2}
				var p *claimProxy
				if x.proxy != nil {
					p = newClaimProxy(t, e.tdb.AppURL)
					db, err := store.Open(itestCtx(t), p.url, 4)
					if err != nil {
						t.Fatal(err)
					}
					t.Cleanup(db.Close)
					o.db = db
				}
				var mu sync.Mutex
				var locals []time.Time
				// claimExp is each claim token's claim_expires_at (now() + 13 s with the 1 s timeout),
				// read on the Postgres clock while its run is in the claimed hook.
				claimExp := map[int64]time.Time{}
				var armOnce, anchorOnce sync.Once
				anchored := exp // the expiry the W check is against: exp, or the anchored one
				var hook func(notify.HookPoint, *notify.HookInfo) bool
				if x.hook != nil {
					hook = x.hook(exp)
				}
				lost := x.timeout == 1000
				o.at = func(pt notify.HookPoint, info *notify.HookInfo) bool {
					if pt == notify.HookClaimStart && p != nil {
						// No claim pass starts before the target has passed; the first one after it
						// arms the proxy before its claim statement (#711). The claim loop runs one
						// pass at a time, so the held reply is that pass's claim, the one that takes
						// the job.
						time.Sleep(time.Until(target.Add(100 * time.Millisecond)))
						armOnce.Do(func() { x.proxy(p, exp) })
					}
					if pt == notify.HookClaimStart && x.anchor && !time.Now().Before(target) {
						anchorOnce.Do(func() {
							v := storetest.QueryString(t, e.tdb.SuperURL, `UPDATE delivery_jobs SET expires_at = a.x, due_at = a.x + interval '1 second'
								FROM (SELECT clock_timestamp() + make_interval(secs => $2) AS x) a WHERE id = $1
								RETURNING (extract(epoch FROM expires_at) * 1e6)::bigint::text`, id, anchoredLifetime.Seconds())
							us, err := strconv.ParseInt(v, 10, 64)
							if err != nil {
								t.Errorf("anchored expires_at %q: %v", v, err)
							}
							mu.Lock()
							anchored = time.UnixMicro(us)
							mu.Unlock()
						})
					}
					if pt == notify.HookClaimed && info.Job == id {
						mu.Lock()
						locals = append(locals, info.Local)
						mu.Unlock()
						if lost {
							ce := storetest.QueryString(t, e.tdb.SuperURL, `SELECT (extract(epoch FROM claim_expires_at) * 1e6)::bigint::text
								FROM delivery_jobs WHERE id = $1 AND claim_token = $2`, id, info.Token)
							v, err := strconv.ParseInt(ce, 10, 64)
							if err != nil {
								t.Errorf("claim %d: claim_expires_at %q: %v", info.Token, ce, err)
							}
							mu.Lock()
							claimExp[info.Token] = time.UnixMicro(v)
							mu.Unlock()
						}
					}
					if lost && pt == notify.HookAfterMark && info.Job == id && info.Token == 1 {
						return false // the run ends after the mark: the claim is lost
					}
					if hook != nil && info != nil && info.Job == id {
						return hook(pt, info)
					}
					return true
				}
				e.start(t, o)
				if x.name[0] == 'j' {
					time.Sleep(time.Until(exp.Add(4 * time.Second)))
					if n := rc.count(); n != 0 {
						t.Errorf("%d sends while Postgres was gone", n)
					}
					p.refuse(false)
				}
				waitFor(t, 60*time.Second, "the job to finish", e.done(t, id))
				j := e.job(t, id)
				if n := rc.count(); n != x.reqs {
					t.Errorf("%d requests, want %d", n, x.reqs)
				}
				if !x.sent && j.status != "expired" {
					t.Errorf("job %s, want expired", j.status)
				}
				if x.sent {
					reqs := rc.all()
					if j.status != "delivered" || len(reqs) == 0 {
						t.Fatalf("job %s, %d requests; want delivered", j.status, len(reqs))
					}
					mu.Lock()
					w := anchored.Add(5 * time.Second) // W: the expiry + the 5 s send timeout
					mu.Unlock()
					if last := reqs[len(reqs)-1]; last.at.After(w) {
						t.Errorf("arrived %v after the expiry, want ≤ W (the expiry + 5 s)", last.at.Sub(w.Add(-5*time.Second)))
					}
				}
				started := storetest.QueryInt(t, e.tdb.SuperURL, `SELECT count(*) FROM notification_deliveries d JOIN delivery_jobs j ON j.id = d.job_id
					WHERE d.job_id = $1 AND d.attempt >= 1 AND d.at >= j.expires_at`, id)
				if started != 0 {
					t.Errorf("%d sends marked at or after expires_at", started)
				}
				if x.late {
					reqs := rc.all()
					arrivedMu.Lock()
					got := append([]time.Time(nil), arrivals...)
					arrivedMu.Unlock()
					if len(reqs) != 1 || len(got) != 1 || !reqs[0].at.After(exp) || reqs[0].at.Sub(got[0]) > 5*time.Second {
						t.Errorf("recorded %v, arrived %v, expiry %v: want recorded after the expiry, within 5 s of the arrival", reqs, got, exp)
					}
				}
				switch x.name[0] {
				case 'a', 'h', 'j':
					if j.attempt != 0 {
						t.Errorf("attempt %d, want 0", j.attempt)
					}
				case 'f':
					if due := storetest.QueryString(t, e.tdb.SuperURL, "SELECT (due_at = expires_at + interval '1 second')::text FROM delivery_jobs WHERE id = $1", id); due != "true" {
						t.Errorf("the retry moved due_at; want only send_at moved")
					}
					if n := rc.count(); n != 2 {
						t.Errorf("%d requests, want 2 (503, then 200)", n)
					}
				case 'g':
					// On the Postgres clock (#711): a claim's claim_expires_at is its now() + 13 s, so
					// the re-claim's now() is its claim_expires_at − 13 s.
					mu.Lock()
					first, second := claimExp[1], claimExp[2]
					mu.Unlock()
					const claimLen = 13 * time.Second
					if first.IsZero() || second.IsZero() || second.Sub(first) < claimLen || second.Add(-claimLen).Before(exp) {
						t.Errorf("re-claim %v after the claim (expiry %v after it), want ≥ %v and past expires_at", second.Sub(first),
							exp.Sub(first.Add(-claimLen)), claimLen)
					}
				}
				if p != nil {
					mu.Lock()
					first := time.Time{}
					if len(locals) > 0 {
						first = locals[0]
					}
					mu.Unlock()
					if fw := p.forwardedAt(); x.name[0] != 'j' && (fw.IsZero() || first.IsZero() || first.After(fw)) {
						t.Errorf("Local %v, the proxy forwarded the claim at %v: want Local ≤ the forward", first, fw)
					}
				}
			})
		}
	}
}

// oldClaim is the schema-20 ClaimDeliveryJobs (due_at only, db_now the transaction's now()).
const oldClaim = `WITH c AS (SELECT d.id, (d.claim_expires_at IS NOT NULL) AS lost FROM delivery_jobs d
  WHERE d.org_id = $1 AND d.done_at IS NULL AND d.due_at <= now()
    AND (d.claim_expires_at IS NULL OR d.claim_expires_at <= now())
  ORDER BY d.due_at LIMIT 32 FOR UPDATE SKIP LOCKED)
UPDATE delivery_jobs j SET claimed_by = $2::uuid, claim_token = j.claim_token + 1,
  claim_expires_at = now() + make_interval(secs => 3 * j.timeout_ms / 1000.0 + 10)
FROM c WHERE j.org_id = $1 AND j.id = c.id
RETURNING (extract(epoch FROM now()) * 1e6)::bigint, (extract(epoch FROM j.expires_at) * 1e6)::bigint, (extract(epoch FROM j.due_at) * 1e6)::bigint`

// TestOldClaimSkipsHeartbeat (#645 §4.3): the schema-20 claim, run every 100 ms from before the
// target to expiry + 2 s, never returns a parked job before now() ≥ due_at, and then only past its
// expires_at; un-parking a job (due_at = now()) is refused by delivery_jobs_parked (23514).
func TestOldClaimSkipsHeartbeat(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 2, TimeoutSeconds: 5, Heartbeat: true,
				Hook: notifytest.Hook{URL: "http://hook.example.test/hb"}})
			id, _, exp := e.parkHB(t, cp, time.Second, 5000)
			worker := uuid.New()
			var claimedAt, dueAt, expAt int64
			end := exp.Add(2 * time.Second)
			for time.Now().Before(end) && claimedAt == 0 {
				err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
					rows, err := tx.QueryInt64sForTest(ctx, oldClaim, uuid.UUID(e.org), worker)
					if err != nil {
						return err
					}
					for _, r := range rows {
						claimedAt, expAt, dueAt = r[0], r[1], r[2]
					}
					return nil
				})
				if err != nil {
					t.Fatalf("old claim: %v", err)
				}
				time.Sleep(100 * time.Millisecond)
			}
			if claimedAt != 0 && (claimedAt < dueAt || claimedAt <= expAt) {
				t.Errorf("the old claim took the job at %d (due %d, expires %d): want only at now() ≥ due_at > expires_at", claimedAt, dueAt, expAt)
			}
			if claimedAt == 0 {
				t.Logf("the old claim never took the job before expiry + 2 s (due_at is 1 s past it)")
			}
			id2, _, _ := e.parkHB(t, cp, 30*time.Second, 5000)
			err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
				return tx.ExecForTest(ctx, "UPDATE delivery_jobs SET due_at = now() WHERE org_id = pulsus_org() AND id = $1", id2)
			})
			if store.SQLState(err) != "23514" {
				t.Errorf("un-parking a job: %v, want 23514", err)
			}
			_ = id
		})
	}
}

// newTransitReceiver is newReceiver whose every request is first held by hold(arrival) (a slow
// network or receiver), then recorded and answered.
func newTransitReceiver(t *testing.T, hold func(arrived time.Time), answer func(i int, w http.ResponseWriter, r *http.Request)) *receiver {
	t.Helper()
	rc := &receiver{}
	rc.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		arrived := time.Now()
		b, _ := io.ReadAll(r.Body)
		hold(arrived)
		rc.mu.Lock()
		i := len(rc.reqs)
		rc.reqs = append(rc.reqs, req{at: time.Now(), header: r.Header.Clone(), body: b, path: r.URL.RequestURI()})
		rc.mu.Unlock()
		answer(i, w, r)
	}))
	t.Cleanup(rc.Close)
	return rc
}
