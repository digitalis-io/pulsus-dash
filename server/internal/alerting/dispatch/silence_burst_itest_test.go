//go:build itest

package dispatch

import (
	"bytes"
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:silence-burst (ADR-0098 §4): when a broad silence ends, new alerts go first, from the dispatcher to the send, and the messages of a group stay in
// their order.

// noWorkerEnv are silOptions without a delivery worker.
func noWorkerEnv(interim bool, tm Timing, tree string) silOptions {
	return silOptions{interim: interim, timing: tm, tree: tree, env: []func(*envOptions){noWorker}}
}

// otherRoute sends the alerts of the rule Other to the webhook "second".
const otherRoute = `{"name":"other","matchers":[{"name":"alertname","op":"=","value":"Other"}],"receiver":"second"}`

// only leaves the contact point oncall one kind of integration, before anything was sent.
func (x *silEnv) only(t *testing.T, kind string) uuid.UUID {
	t.Helper()
	return uuid.MustParse(x.q(`UPDATE contact_points SET integrations = jsonb_path_query_array(integrations, '$[*] ? (@.kind == $k)', jsonb_build_object('k', $1::text))
		WHERE uid = 'oncall' RETURNING id::text`, kind))
}

// delivered ends the jobs that wait, as if they had been sent.
func (x *silEnv) delivered(t *testing.T) {
	t.Helper()
	storetest.Exec(t, x.tdb.SuperURL, "UPDATE delivery_jobs SET status = 'delivered', done_at = now() WHERE org_id = $1 AND done_at IS NULL", uuid.UUID(x.org))
}

// bulk makes n rules with a firing alert each, in a group each (app b00000 and on), with few statements.
func (x *silEnv) bulk(t *testing.T, n int) {
	t.Helper()
	x.rule(t, x.org, "bulk", nil) // makes the folder
	for _, sql := range []string{
		`INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
			SELECT $1, md5('bulk' || g)::uuid, 'bulk-' || g, f.id, gen_random_uuid(), 'Bulk' || g, 'threshold', 1, 1, 0 FROM folders f, generate_series(1, $2::int) g
			WHERE f.org_id = $1 AND f.uid = 'root' AND $3::timestamptz IS NOT NULL`,
		`INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, source)
			SELECT $1, md5('bulk' || g)::uuid, 1, jsonb_build_object('title', 'Bulk' || g, 'severity', '', 'annotations', '{}'::jsonb), 1, sha256('x'), 'local', 'ui'
			FROM generate_series(1, $2::int) g WHERE $3::timestamptz IS NOT NULL`,
		`INSERT INTO alert_events (org_id, rule_id, labels_hash, kind, idem_key, fencing, body, visible_at)
			SELECT $1, md5('bulk' || g)::uuid, int8send(1), 'transition', sha256(convert_to('bulk' || g, 'UTF8')), 1, jsonb_build_object('v', 1, 'rule', 'r',
				'ruleId', md5('bulk' || g)::uuid::text, 'version', 1, 'placeholder', false, 'labels', jsonb_build_object('app', 'b' || lpad(g::text, 5, '0')), 'from', 'pending',
				'to', 'firing', 'flags', '[]'::jsonb, 'data', 'ok', 't', to_char($3::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'value', 1, 'notify', true), $3
			FROM generate_series(1, $2::int) g`,
	} {
		storetest.Exec(t, x.tdb.SuperURL, sql, uuid.UUID(x.org), n, x.t0)
	}
	for x.n(t, "SELECT count(*) FROM alert_events WHERE org_id = $1 AND consumed_at IS NULL", uuid.UUID(x.org)) > 0 {
		x.passS(t, 0)
	}
	for x.n(t, "SELECT count(*) FROM nflog WHERE org_id = $1", uuid.UUID(x.org)) < n {
		x.passS(t, 1)
	}
	x.delivered(t)
}

// unmuted is how many alerts were told again.
func (x *silEnv) unmuted(t *testing.T) int {
	t.Helper()
	return x.n(t, "SELECT count(*) FROM nflog WHERE org_id = $1 AND reason = 'unmuted'", uuid.UUID(x.org))
}

// backlog leaves n groups told again at 92 s, at the end of a silence, whose messages all wait.
func (x *silEnv) backlog(t *testing.T, n int) {
	t.Helper()
	x.bulk(t, n)
	x.silence(t, "all", `{"everything":true}`, 10, 90)
	for x.clock.Set(x.at(61)); ; {
		x.henv.pass(t, x.d, x.w)
		if x.n(t, "SELECT count(*) FROM notify_groups WHERE org_id = $1 AND next_flush_at <= $2", uuid.UUID(x.org), x.at(61)) == 0 {
			break
		}
	}
	for x.unmuted(t) < n {
		x.passS(t, 92)
	}
	if got := x.n(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND done_at IS NULL AND after_mute", uuid.UUID(x.org)); got < n {
		t.Fatalf("%d messages wait that are marked, want at least %d", got, n)
	}
}

// page fires an alert of a new rule and decides its first message; it returns when that was.
func (x *silEnv) page(t *testing.T, title string, s int) time.Time {
	t.Helper()
	x.emitL(t, x.org, x.ruleT(t, x.org, strings.ToLower(title), title), 1, "firing", x.at(s), map[string]string{"app": strings.ToLower(title)})
	x.passS(t, s, s+1)
	return time.Now()
}

// waitPage waits until PagerDuty got the page and returns when it arrived.
func (x *silEnv) waitPage(t *testing.T, title string) time.Time {
	t.Helper()
	var at time.Time
	waitCond(t, "the page "+title, func() bool {
		for _, ev := range x.pd.Events() {
			if bytes.Contains(ev.Raw, []byte(title)) {
				at = ev.At
				return true
			}
		}
		return false
	})
	return at
}

// slowly sets the contact point's time for a send.
func (x *silEnv) slowly(t *testing.T, cp uuid.UUID, seconds int) {
	t.Helper()
	storetest.Exec(t, x.tdb.SuperURL, "UPDATE contact_points SET delivery = delivery || jsonb_build_object('timeoutSeconds', $2::int) WHERE id = $1", cp, seconds)
}

// TestAfterMuteMark: which messages are marked, at the end of a mute.
func TestAfterMuteMark(t *testing.T) {
	bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
		for _, k := range []struct {
			name string
			run  func(x *silEnv)
			want string // by message, marked or not
		}{
			{"still fires", func(*silEnv) {}, "unmuted:true"},
			{"turned NoData", func(x *silEnv) { x.podIs(t, 1, "n1", "nodata", 70) }, "new_alerts:true"},
			{"turned NoData, and another alert ended", func(x *silEnv) {
				x.podIs(t, 1, "n1", "nodata", 70)
				x.podIs(t, 2, "n2", "resolved", 70)
			}, "new_alerts:false"},
			{"another began in the silence", func(x *silEnv) { x.podIs(t, 3, "n3", "firing", 20) }, "new_alerts:true"},
			{"another began after its last deadline", func(x *silEnv) { x.podIs(t, 3, "n3", "firing", 91) }, "new_alerts:false"},
			// Its old incident is closed at once, so the message that opens the new one may not wait.
			{"the contact point was edited", func(x *silEnv) { x.editDefault(t) }, "first:false retired:false"},
			{"over", func(x *silEnv) {
				x.podIs(t, 1, "n1", "resolved", 70)
				x.podIs(t, 2, "n2", "resolved", 70)
			}, "all_resolved:false"},
		} {
			x := newSilEnv(t, c, noWorkerEnv(interim, silTiming, ""))
			x.podIs(t, 1, "n1", "firing", 0)
			x.podIs(t, 2, "n2", "firing", 0)
			x.pass(t, 0, 1)
			x.delivered(t)
			x.silence(t, "s", podsScope, 10, 90)
			k.run(x)
			x.pass(t, 61, 92, 121)
			got := x.q(`SELECT string_agg(DISTINCT (payload->>'reason') || ':' || after_mute, ' ') FROM delivery_jobs WHERE org_id = $1 AND done_at IS NULL`, uuid.UUID(x.org))
			if got != k.want {
				t.Errorf("%s: %s, want %s", k.name, got, k.want)
			}
		}
	})
}

// TestMuteEndOrder: 300 groups come out of a mute and 5 new alerts start: the 5 are decided before the second 20 of the 300. And looks go on
// when more regular deadlines are due than a pass can decide.
func TestMuteEndOrder(t *testing.T) {
	const h = 3600
	bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
		x := newSilEnv(t, c, noWorkerEnv(interim, longTiming, ""))
		x.bulk(t, 300)
		x.silence(t, "all", `{"everything":true}`, 10, 13*h)
		for x.n(t, "SELECT count(*) FROM notify_groups WHERE org_id = $1 AND look_at IS NOT NULL", uuid.UUID(x.org)) < 300 {
			x.pass(t, 12*h+1)
		}
		x.pass(t, 13*h+2)
		if got := x.unmuted(t); got != maxLooks {
			t.Fatalf("%d told again in the first pass, want %d", got, maxLooks)
		}
		for i := range 5 {
			title := fmt.Sprintf("New%d", i)
			x.emitL(t, x.org, x.ruleT(t, x.org, strings.ToLower(title), title), 1, "firing", x.at(13*h+1), map[string]string{"app": title})
		}
		x.pass(t, 13*h+3)
		order := x.q(`SELECT string_agg(left(payload->>'reason', 1), '' ORDER BY order_seq) FROM delivery_jobs WHERE org_id = $1 AND done_at IS NULL AND integration_kind = 'webhook'`, uuid.UUID(x.org))
		if want := strings.Repeat("u", maxLooks) + "fffff" + strings.Repeat("u", maxLooks); order != want {
			t.Errorf("the messages are decided in the order %s, want %s", order, want)
		}

		// 30 regular deadlines, each of which takes a tenth of the budget.
		for i := range 30 {
			title := fmt.Sprintf("Busy%d", i)
			x.emitL(t, x.org, x.ruleT(t, x.org, strings.ToLower(title), title), 1, "firing", x.at(13*h+4), map[string]string{"app": title})
		}
		x.pass(t, 13*h+4)
		x.d.o.Budget = defaultBudget
		x.d.withHook(func(_ context.Context, p hookPoint, reason string) error {
			if p == hookFlushAfterNflog && reason == "first" {
				time.Sleep(defaultBudget / 10)
			}
			return nil
		})
		for was, i := x.unmuted(t), 0; i < 2; i++ {
			x.pass(t, 13*h+6)
			now := x.unmuted(t)
			if now == was {
				t.Errorf("no look was decided in pass %d while regular deadlines were due", i)
			}
			was = now
		}
	})
}

// TestBurstSlowReceiver: 300 messages after a mute wait for a PagerDuty that takes 10 s for each. A new page there and one to another contact point
// are both on the wire within 2 s.
func TestBurstSlowReceiver(t *testing.T) {
	bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
		x := newSilEnv(t, c, noWorkerEnv(interim, silTiming, silTree(silTiming, otherRoute, "")))
		x.slowly(t, x.only(t, "pagerduty"), 30)
		x.pd.SetDelay(func(int) time.Duration { return 10 * time.Second })
		x.backlog(t, 300)
		x.startWorker(t, nil) // 4 at once
		waitCond(t, "marked messages in flight", func() bool { return len(x.pd.Events()) >= 2 })
		time.Sleep(time.Second)
		if n := len(x.pd.Events()); n != 2 {
			t.Errorf("%d messages after the mute are in flight, want half of the 4 slots", n)
		}
		at := x.page(t, "NewPage", 93)
		if took := x.waitPage(t, "NewPage").Sub(at); took > 2*time.Second {
			t.Errorf("the new page is on the wire after %v", took)
		}
		if interim { // it has one contact point
			return
		}
		at = x.page(t, "Other", 95)
		waitCond(t, "the page to the other", func() bool { return x.rc.Count() == 1 })
		if took := x.rc.Posts()[0].At.Sub(at); took > 2*time.Second {
			t.Errorf("the page to another contact point arrives after %v", took)
		}
	})
}

// TestBurstRateLimited: 300 messages after a mute wait for a PagerDuty that is limited to 30 a minute: a new page after 5 s and one after 40 s
// arrive within 2 s each. With a limit of one it takes one interval at most.
func TestBurstRateLimited(t *testing.T) {
	t.Run("30 a minute", func(t *testing.T) {
		bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
			x := newSilEnv(t, c, noWorkerEnv(interim, silTiming, ""))
			x.limit(t, x.only(t, "pagerduty"), 30, 60)
			x.activate(t)
			x.backlog(t, 300)
			start := time.Now()
			x.startWorker(t, nil)
			for i, after := range []time.Duration{5 * time.Second, 40 * time.Second} {
				time.Sleep(time.Until(start.Add(after)))
				if n := len(x.pd.Events()) - i; n != 15 {
					t.Errorf("after %v %d messages after the mute were sent, want 15, half of the limit", after, n)
				}
				title := fmt.Sprintf("NewPage%d", i)
				at := x.page(t, title, 93+2*i)
				if took := x.waitPage(t, title).Sub(at); took > 2*time.Second {
					t.Errorf("the page after %v arrives after %v", after, took)
				}
			}
		})
	})
	t.Run("one", func(t *testing.T) {
		bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
			x := newSilEnv(t, c, noWorkerEnv(interim, silTiming, ""))
			x.limit(t, x.only(t, "pagerduty"), 1, Wsec)
			x.activate(t)
			x.backlog(t, 40)
			x.startWorker(t, nil)
			waitCond(t, "the first", func() bool { return len(x.pd.Events()) > 0 })
			at := x.page(t, "NewPage", 93)
			if took := x.waitPage(t, "NewPage").Sub(at); took > W+2*time.Second {
				t.Errorf("the new page arrives after %v, want one interval of %v at most", took, W)
			}
		})
	})
	// Admission goes by the dispatcher's clock, so nothing has to be waited for.
	t.Run("digest", func(t *testing.T) {
		bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
			x := newSilEnv(t, c, noWorkerEnv(interim, silTiming, ""))
			cp := x.only(t, "webhook")
			x.bulk(t, 6)
			x.limit(t, cp, 4, 60)
			x.activate(t)
			x.silence(t, "all", `{"everything":true}`, 10, 90)
			x.pass(t, 61, 92)
			digests := func() string {
				return x.q("SELECT coalesce(string_agg(cause || ':' || members, ' ' ORDER BY cause), '') FROM notify_digests WHERE org_id = $1 AND state = 'open'", uuid.UUID(x.org))
			}
			jobs := func(marked bool) int {
				return x.n(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND done_at IS NULL AND after_mute = $2", uuid.UUID(x.org), marked)
			}
			if got := digests(); got != "after_mute:4" || jobs(true) != 2 {
				t.Fatalf("digests %q and %d messages of their own, want after_mute:4 and 2, half of the limit", got, jobs(true))
			}
			x.page(t, "NewA", 93)
			x.page(t, "NewB", 95)
			if got := digests(); got != "after_mute:4" || jobs(false) != 2 {
				t.Errorf("digests %q and %d new messages, want these to be sent by themselves", got, jobs(false))
			}
			x.page(t, "NewC", 97)
			if got := digests(); got != "after_mute:4 rate_limit:1" {
				t.Errorf("digests %q, want one of their own for new alerts over the limit", got)
			}
			x.delivered(t)
			x.pass(t, 170)
			if got := x.q(`SELECT string_agg((payload->'digest'->>'cause') || ':' || after_mute, ' ' ORDER BY after_mute) FROM delivery_jobs WHERE org_id = $1 AND done_at IS NULL
				AND payload->'digest' IS NOT NULL`, uuid.UUID(x.org)); got != "rate_limit:false after_mute:true" {
				t.Errorf("digest messages %q", got)
			}
		})
	})
}

// TestBurstKeepsOrder: the message after the mute still waits when its alert ends: a webhook hears it first and then the end, also when it waited
// for a send token; PagerDuty only the end.
func TestBurstKeepsOrder(t *testing.T) {
	for _, token := range []bool{false, true} {
		t.Run(map[bool]string{false: "waits for a slot", true: "waits for a token"}[token], func(t *testing.T) {
			bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
				x := newSilEnv(t, c, noWorkerEnv(interim, silTiming, ""))
				x.podIs(t, 1, "n1", "firing", 0)
				x.pass(t, 0, 1)
				_, stop := x.startWorker(t, nil)
				x.heard(t, "told", "trigger", first1)
				stop()
				x.silence(t, "s", podsScope, 10, 90)
				x.pass(t, 61, 92)
				if token {
					storetest.Exec(t, x.tdb.SuperURL, `UPDATE delivery_jobs SET due_at = now() + interval '40 seconds', last_error = 'waiting for a send token'
						WHERE org_id = $1 AND done_at IS NULL`, uuid.UUID(x.org))
				}
				x.podIs(t, 1, "n1", "resolved", 100)
				x.pass(t, 121)
				if n := x.n(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND done_at IS NULL AND after_mute AND integration_kind = 'webhook'", uuid.UUID(x.org)); n != 0 {
					t.Error("the message is still marked, with an unmarked one behind it")
				}
				at := time.Now()
				x.startWorker(t, nil)
				waitCond(t, "both messages", func() bool { return x.rc.Count() == 3 })
				if took := time.Since(at); took > 5*time.Second {
					t.Errorf("both arrive after %v", took)
				}
				x.dueNow()
				x.heard(t, "after the end", "trigger,resolve", first1, again1, over1)
			})
		})
	}
}

// TestBurstDigestOrder: the message after the mute waits in a digest, or in a digest's message, when its alert ends: the webhook hears that it
// fires and then that it ended, never the other way round. That digest isn't put behind others any more.
func TestBurstDigestOrder(t *testing.T) {
	for _, sending := range []bool{false, true} {
		t.Run(map[bool]string{false: "digest open", true: "digest on its way"}[sending], func(t *testing.T) {
			bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
				x := newSilEnv(t, c, noWorkerEnv(interim, silTiming, ""))
				cp := x.only(t, "webhook")
				x.bulk(t, 6)
				x.limit(t, cp, 4, 20)
				x.activate(t)
				x.silence(t, "all", `{"everything":true}`, 10, 90)
				x.pass(t, 61, 92)
				rule := uuid.MustParse(x.q(`SELECT m.payload->'alerts'->0->>'ruleId' FROM notify_digest_members m JOIN notify_digests d ON d.id = m.digest_id
					WHERE d.cause = 'after_mute' ORDER BY m.seq LIMIT 1`))
				if sending {
					x.pass(t, 115)
					if n := x.n(t, "SELECT count(*) FROM delivery_jobs WHERE done_at IS NULL AND after_mute AND digest_due_at IS NOT NULL"); n != 1 {
						t.Fatalf("%d digests are on their way, want 1", n)
					}
				}
				x.emitL(t, x.org, rule, 1, "resolved", x.at(118), map[string]string{"app": "x"})
				x.pass(t, 121)
				if n := x.n(t, `SELECT (SELECT count(*) FROM notify_digests WHERE cause = 'after_mute' AND state = 'open') + (SELECT count(*) FROM delivery_jobs WHERE done_at IS NULL AND after_mute
					AND payload->'digest' IS NOT NULL)`); n != 0 {
					t.Errorf("%d digests that tell the alert are still put behind others", n)
				}
				x.startWorker(t, nil)
				says := func() string {
					return x.q(`SELECT coalesce(string_agg(a->>'status', ' ' ORDER BY j.done_at, m.i), '') FROM delivery_jobs j, jsonb_array_elements(j.payload#>'{digest,members}') WITH ORDINALITY m(v, i),
						jsonb_array_elements(m.v->'alerts') a WHERE j.status = 'delivered' AND a->>'ruleId' = $1`, rule.String())
				}
				for s := 122; s < 200 && !strings.Contains(says(), "resolved"); s += 3 {
					x.passS(t, s)
					time.Sleep(300 * time.Millisecond)
				}
				waitCond(t, "the end of the alert", func() bool { return strings.Contains(says(), "resolved") })
				x.settle(t)
				if got := says(); got != "firing resolved" {
					t.Errorf("the webhook hears %q, want that it fires and then its end", got)
				}
				want := map[bool]int{false: 1, true: 2}[sending]
				if n := x.n(t, "SELECT count(*) FROM delivery_jobs WHERE status = 'delivered' AND payload->'digest' IS NOT NULL"); n != want {
					t.Errorf("%d digests, want %d: an open one takes the end too", n, want)
				}
			})
		})
	}
}

// TestBurstKeepsPage: the page of a new alert still waits when the silence on another alert of its group ends. For PagerDuty the later message replaces
// it, so that one isn't put behind the backlog.
func TestBurstKeepsPage(t *testing.T) {
	bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
		x := newSilEnv(t, c, noWorkerEnv(interim, silTiming, ""))
		x.podIs(t, 1, "n1", "firing", 0)
		x.pass(t, 0, 1)
		x.delivered(t)
		x.silence(t, "s", podScope(1), 10, 90)
		x.podIs(t, 2, "n2", "firing", 20)
		x.pass(t, 61, 92)
		if got := x.q(`SELECT string_agg((payload->>'reason') || ':' || after_mute, ' ' ORDER BY order_seq) FROM delivery_jobs WHERE org_id = $1 AND done_at IS NULL
			AND integration_kind = 'pagerduty'`, uuid.UUID(x.org)); got != "new_alerts:false unmuted:false" {
			t.Errorf("PagerDuty's messages are %s, want neither marked", got)
		}
	})
}

// TestBurstMoved: a told alert has gone to another group in the silence. At its end that group's message waits behind new alerts: as long as it does, singly
// or in a digest, the old group doesn't tell the end, which would arrive first.
func TestBurstMoved(t *testing.T) {
	for _, digest := range []bool{false, true} {
		for _, c := range storetest.Clusters(t) {
			t.Run(fmt.Sprintf("%s/in a digest %v", c.Name, digest), func(t *testing.T) {
				t.Parallel()
				x := newSilEnv(t, c, noWorkerEnv(false, silTiming, silTree(silTiming, byState, "")))
				x.podIs(t, 1, "n1", "firing", 0)
				x.pass(t, 0, 1)
				x.delivered(t)
				if digest {
					second := uuid.MustParse(x.q("SELECT id::text FROM contact_points WHERE uid = 'second'"))
					x.limit(t, second, 1, 300)
					x.activate(t)
					x.super.String("INSERT INTO notify_rate_buckets (org_id, bucket, sent_at, updated_at, fencing) VALUES ($1, 'a:i:' || $2::text || ':hook', ARRAY[$3::timestamptz], now(), 1) RETURNING 1",
						uuid.UUID(x.org), second, x.at(60))
				}
				x.silence(t, "s", podsScope, 10, 90)
				x.podIs(t, 1, "n1", "nodata", 20)
				x.pass(t, 20, 61, 92, 97, 121, 181)
				if got := x.messages(t, 1); digest && len(got) != 0 || !digest && !slices.Equal(got, []string{"second first[shop-1:nodata|]"}) {
					t.Fatalf("while the message waits the webhooks are told %q", got)
				}
				if digest {
					x.pass(t, 361)
				}
				x.delivered(t)
				x.pass(t, 392, 393)
				if got := x.messages(t, 1); len(got) != 2 || got[1] != "oncall "+over1 {
					t.Errorf("after it was sent the webhooks are told %q, want the end in the old group", got)
				}
			})
		}
	}
}

// TestBurstNoStall: 5,000 looks are due at once: as long as none is more than 5 minutes late the organisation's progress is stamped, so no
// dispatch_stalled is raised. (One that is stuck longer: TestLookHeldBackStamp.)
func TestBurstNoStall(t *testing.T) {
	const h, groups = 3600, 5000
	bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
		x := newSilEnv(t, c, noWorkerEnv(interim, longTiming, ""))
		x.bulk(t, groups)
		x.silence(t, "all", `{"everything":true}`, 10, 13*h)
		for x.n(t, "SELECT count(*) FROM notify_groups WHERE org_id = $1 AND look_at IS NOT NULL", uuid.UUID(x.org)) < groups {
			x.pass(t, 12*h+1)
		}
		x.markWriter()
		x.super.String("WITH u AS (UPDATE notify_groups SET look_at = $1 RETURNING 1) SELECT count(*)::text FROM u", x.at(13*h+1))
		x.d.o.Budget = defaultBudget
		for s := 13*h + 2; s < 13*h+290; s += 24 {
			x.super.String("UPDATE dispatch_state SET flush_progress_at = 'epoch' WHERE org_id = $1 RETURNING 1", uuid.UUID(x.org))
			clear(x.d.stampedAt)
			x.pass(t, s)
			if x.n(t, "SELECT count(*) FROM dispatch_state WHERE org_id = $1 AND flush_progress_at > 'epoch'", uuid.UUID(x.org)) != 1 {
				t.Fatalf("%d s after the end of the silence the stamp is held back", s-13*h)
			}
		}
		if n := x.unmuted(t); n == 0 || n > 12*maxLooks {
			t.Errorf("%d groups told again in 12 passes, want at most %d in each", n, maxLooks)
		}
	})
}

// TestBurstPolicySave: a policy that is saved while the groups of a burst are told again is switched to in the next passes, not after all of them; and every
// alert is told again all the same.
func TestBurstPolicySave(t *testing.T) {
	const h, groups = 3600, 300
	bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
		x := newSilEnv(t, c, noWorkerEnv(interim, longTiming, ""))
		x.bulk(t, groups)
		x.silence(t, "all", `{"everything":true}`, 10, 13*h)
		for x.n(t, "SELECT count(*) FROM notify_groups WHERE org_id = $1 AND look_at IS NOT NULL", uuid.UUID(x.org)) < groups {
			x.pass(t, 12*h+1)
		}
		x.pass(t, 13*h+2, 13*h+3)
		v := x.put(t, x.org, silTree(longTiming, otherRoute, ""))
		x.pass(t, 13*h+4, 13*h+5)
		if got := x.routedVersion(x.org); got != v {
			t.Fatalf("policy version %d after two passes, want %d", got, v)
		}
		if n := x.unmuted(t); n >= groups {
			t.Fatalf("all %d groups were told again before the switch: nothing is tested", n)
		}
		for i := range groups/maxLooks + 5 {
			x.pass(t, 13*h+6+i)
		}
		told := x.n(t, `SELECT count(DISTINCT m->>'k') FROM nflog n, jsonb_array_elements(n.firing) m WHERE n.org_id = $1 AND n.window_start >= $2`, uuid.UUID(x.org), x.at(13*h))
		if told != groups {
			t.Errorf("%d alerts were told again after the silence, want %d", told, groups)
		}
	})
}
