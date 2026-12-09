//go:build itest

package feed

import (
	"bytes"
	"context"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The subscription lifecycle against a snapshot in flight (#640 code review r1 #1–#3). Each test
// pauses the first snapshot after its first page (one row a page and a frame, so a row is held
// unsent), changes the subscription or its rules, then releases the snapshot.

// snapPause blocks the first snapshotPage call until released.
type snapPause struct {
	once    sync.Once
	reached chan struct{}
	release chan struct{}
}

func newSnapPause() *snapPause {
	return &snapPause{reached: make(chan struct{}), release: make(chan struct{})}
}

func (p *snapPause) hook(string, int) {
	first := false
	p.once.Do(func() { first = true })
	if !first {
		return
	}
	close(p.reached)
	<-p.release
}

// pausedReplica is a hub whose snapshots read one row a page into one-row frames, its first
// snapshot paused after the first page.
func (e *fenv) pausedReplica(t *testing.T) (*replica, *snapPause) {
	t.Helper()
	p := newSnapPause()
	r := e.replica(t, func(h *Hub) {
		h.lim.snapshotPage, h.lim.frame = 1, 1
		h.hooks.snapshotPage = p.hook
	})
	t.Cleanup(func() {
		select {
		case <-p.release:
		default:
			close(p.release)
		}
	})
	return r, p
}

func waitReached(t *testing.T, p *snapPause) {
	t.Helper()
	select {
	case <-p.reached:
	case <-time.After(10 * time.Second):
		t.Fatal("the snapshot did not reach its first page")
	}
}

// ruleOf is the uid of the rule with the lower id (its rows come first in a snapshot).
func lowerFirst(a, b uuid.UUID, ua, ub string) (string, string) {
	if bytes.Compare(a[:], b[:]) < 0 {
		return ua, ub
	}
	return ub, ua
}

// TestUnsubscribeDuringSnapshot (review r1 #1): a subscription unsubscribed while its snapshot is
// paused sends nothing more; its id, reused at once for another rule, gets only the new
// subscription's frames.
func TestUnsubscribeDuringSnapshot(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			a, ua := e.createRule(t, spec("unsub-a", "SEV2"))
			b, ub := e.createRule(t, spec("unsub-b", "SEV2"))
			for n := uint64(1); n <= 3; n++ {
				e.insert(t, a, n, "firing")
			}
			e.insert(t, b, 9, "firing")
			rep, p := e.pausedReplica(t)
			cl := e.client(t, rep)
			cl.subscribe("u", []string{ua}, nil)
			waitReached(t, p)
			cl.send(`{"type":"alerts.unsubscribe","id":"u"}`)
			cl.subscribe("u", []string{ub}, nil)
			close(p.release)
			got := cl.quiet(1500 * time.Millisecond)
			last := 0
			for _, m := range got {
				for _, r := range append(m.Rows, m.Upsert...) {
					if r["rule"] == ua {
						t.Errorf("a row of the ended subscription's rule after the unsubscribe: %s", m.raw)
					}
				}
				if m.Type == "alerts.snapshot" && m.Last {
					last++
				}
			}
			var rows []map[string]any
			for _, m := range got {
				rows = append(rows, m.Rows...)
			}
			if last != 1 || len(rows) != 1 || rows[0]["rule"] != ub {
				t.Errorf("after reusing the id: %s; want one complete snapshot of rule b's one row", summary(got))
			}
		})
	}
}

// TestRuleRemovedDuringSnapshot (review r1 #2): a rule deleted while a snapshot holds one of its
// rows unsent: after alerts.ruleRemoved no row of that rule arrives, and the subscription ends
// with a snapshot of the other rule only.
func TestRuleRemovedDuringSnapshot(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			a, ua := e.createRule(t, spec("removed-a", "SEV2"))
			b, ub := e.createRule(t, spec("removed-b", "SEV2"))
			for n := uint64(1); n <= 3; n++ {
				e.insert(t, a, n, "firing")
				e.insert(t, b, 10+n, "firing")
			}
			first, other := lowerFirst(a, b, ua, ub)
			rep, p := e.pausedReplica(t)
			cl := e.client(t, rep)
			cl.subscribe("r", []string{ua, ub}, nil)
			waitReached(t, p) // a row of the first rule is held unsent
			etag, _ := strconv.ParseInt(e.super.String("SELECT etag::text FROM alert_rules WHERE uid = $1", first), 10, 64)
			if err := e.rules.DeleteRule(itestCtx(t), e.rc(), first, etag); err != nil {
				t.Fatal(err)
			}
			removed := false
			go func() {
				time.Sleep(500 * time.Millisecond)
				close(p.release)
			}()
			got := cl.until(15*time.Second, "alerts.ruleRemoved", func(m msg) bool { return m.Type == "alerts.ruleRemoved" && m.Rule == first })
			got = append(got, cl.quiet(2*time.Second)...)
			final := map[string]bool{}
			for _, m := range got {
				if m.Type == "alerts.ruleRemoved" {
					removed = true
					continue
				}
				for _, r := range append(m.Rows, m.Upsert...) {
					if removed && r["rule"] == first {
						t.Errorf("a row of the removed rule after alerts.ruleRemoved: %s", m.raw)
					}
					if removed {
						final[r["rule"].(string)+"/"+r["instance"].(string)] = true
					}
				}
			}
			n := 0
			for k := range final {
				if len(k) > len(other) && k[:len(other)] == other {
					n++
				}
			}
			if !removed || n != 3 {
				t.Errorf("messages %s; want ruleRemoved, then the other rule's 3 rows", summary(got))
			}
		})
	}
}

// TestDuplicateSubscription (review r1 #3): a second subscribe with an id in use ends the first
// subscription (its paused snapshot sends nothing more) and answers alerts.error with that id and
// duplicate_subscription; a later subscribe with the id works.
func TestDuplicateSubscription(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			id, uid := e.createRule(t, spec("dup", "SEV2"))
			for n := uint64(1); n <= 3; n++ {
				e.insert(t, id, n, "firing")
			}
			rep, p := e.pausedReplica(t)
			cl := e.client(t, rep)
			cl.subscribe("d", []string{uid}, nil)
			waitReached(t, p)
			cl.subscribe("d", []string{uid}, nil)
			close(p.release)
			got := cl.quiet(1500 * time.Millisecond)
			errs := 0
			for _, m := range got {
				switch {
				case m.Type == "alerts.error" && m.ID == "d" && m.Code == "duplicate_subscription":
					errs++
				case m.ID == "d" && errs > 0:
					t.Errorf("a frame of the ended subscription after its error: %s", m.raw)
				}
			}
			if errs != 1 {
				t.Fatalf("messages %s; want one alerts.error duplicate_subscription for d", summary(got))
			}
			cl.subscribe("d", []string{uid}, nil)
			_, _, rows := cl.snapshot("d", 10*time.Second)
			if len(rows) != 3 {
				t.Errorf("a new subscription with the id: %d rows, want 3", len(rows))
			}
		})
	}
}

// TestInvalidSubscribeWithActiveID (review r2 #1): a subscribe with the id of an active
// subscription and an invalid filter (a bad uid, or 51 uids) ends the active subscription before
// its alerts.error: no frame of that id follows, and the id can be subscribed again.
func TestInvalidSubscribeWithActiveID(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			id, uid := e.createRule(t, spec("active-id", "SEV2"))
			e.insert(t, id, 1, "firing")
			rep := e.replica(t, nil)
			many := make([]string, 51)
			for i := range many {
				many[i] = uid
			}
			for k, bad := range [][]string{{"BAD_UID!"}, many} {
				cl := e.client(t, rep)
				cl.subscribe("v", []string{uid}, nil)
				cl.snapshot("v", 10*time.Second)
				cl.quiet(300 * time.Millisecond)
				cl.subscribe("v", bad, nil)
				e.setState(t, id, 1, []string{"error", "nodata"}[k])
				got := cl.quiet(1500 * time.Millisecond)
				errs := 0
				for _, m := range got {
					switch {
					case m.Type == "alerts.error" && m.ID == "v":
						errs++
					case m.ID == "v" && errs > 0:
						t.Errorf("case %d: a frame of the ended subscription after its error: %s", k, m.raw)
					}
				}
				if errs != 1 {
					t.Errorf("case %d: messages %s; want one alerts.error for v and nothing more of it", k, summary(got))
				}
				cl.subscribe("v", []string{uid}, nil)
				if _, _, rows := cl.snapshot("v", 10*time.Second); len(rows) != 1 {
					t.Errorf("case %d: the id subscribed again: %d rows, want 1", k, len(rows))
				}
				cl.s.Close()
			}
		})
	}
}

// TestEndingErrorBeforeReuse (review r2 #2): a subscription ended by a failed read is paused
// between its end and its alerts.error while the client subscribes with the same id again; the
// error is queued before any frame of the new subscription.
func TestEndingErrorBeforeReuse(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			id, uid := e.createRule(t, spec("ending", "SEV2"))
			e.insert(t, id, 1, "firing")
			setPolicy := func(doc string) {
				storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO redaction_policies (org_id, version, schema_version, doc, updated_at, updated_by_kind)
					SELECT bootstrap_org_id, 1, 1, $1::jsonb, now(), 'local' FROM install_state
					ON CONFLICT (org_id) DO UPDATE SET version = redaction_policies.version + 1, doc = EXCLUDED.doc, updated_at = now()`, doc)
			}
			paused := make(chan struct{})
			release := make(chan struct{})
			var once sync.Once
			rep := e.replica(t, func(h *Hub) {
				h.hooks.endingError = func(string) {
					once.Do(func() {
						close(paused)
						<-release
					})
				}
			})
			cl := e.client(t, rep)
			cl.subscribe("r", []string{uid}, nil)
			cl.snapshot("r", 10*time.Second)
			cl.quiet(300 * time.Millisecond)
			setPolicy(`{"schemaVersion":99}`)
			e.setState(t, id, 1, "error")
			select {
			case <-paused:
			case <-time.After(10 * time.Second):
				t.Fatal("the subscription did not end")
			}
			setPolicy(`{"schemaVersion":1,"detectors":{"phone":true,"ip":false},"protectedKeys":[],"rules":[]}`)
			done := make(chan struct{})
			go func() {
				defer close(done)
				_ = cl.s.Handle(context.Background(), []byte(`{"type":"alerts.subscribe","id":"r","filter":{"ruleUids":["`+uid+`"]}}`))
			}()
			time.Sleep(500 * time.Millisecond) // the new subscribe runs as far as it can
			close(release)
			<-done
			got := cl.until(10*time.Second, "the new snapshot", func(m msg) bool { return m.Type == "alerts.snapshot" && m.ID == "r" && m.Last })
			errAt, firstNew := -1, -1
			for i, m := range got {
				if m.Type == "alerts.error" && m.ID == "r" && errAt < 0 {
					errAt = i
				}
				if m.Type == "alerts.snapshot" && m.ID == "r" && firstNew < 0 {
					firstNew = i
				}
			}
			if errAt < 0 || firstNew < errAt {
				t.Errorf("messages %s; want the old subscription's error before the new snapshot", summary(got))
			}
		})
	}
}

// TestEndingRaceWithUnsubscribe (review r3 #1): a read failure's ending call is paused before it
// takes the session's registration lock while the client unsubscribes and subscribes with the
// same id. The new subscription is never ended by the old error: either the old error is dropped
// (the unsubscribe ended the subscription first) or it is queued before the new subscription's
// first frame; no error with the id follows a frame of the new subscription.
func TestEndingRaceWithUnsubscribe(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			id, uid := e.createRule(t, spec("ending-race", "SEV2"))
			e.insert(t, id, 1, "firing")
			setPolicy := func(doc string) {
				storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO redaction_policies (org_id, version, schema_version, doc, updated_at, updated_by_kind)
					SELECT bootstrap_org_id, 1, 1, $1::jsonb, now(), 'local' FROM install_state
					ON CONFLICT (org_id) DO UPDATE SET version = redaction_policies.version + 1, doc = EXCLUDED.doc, updated_at = now()`, doc)
			}
			paused := make(chan struct{})
			release := make(chan struct{})
			var once sync.Once
			rep := e.replica(t, func(h *Hub) {
				h.hooks.beforeEnding = func(string) {
					once.Do(func() {
						close(paused)
						<-release
					})
				}
			})
			cl := e.client(t, rep)
			cl.subscribe("r", []string{uid}, nil)
			cl.snapshot("r", 10*time.Second)
			cl.quiet(300 * time.Millisecond)
			setPolicy(`{"schemaVersion":99}`)
			e.setState(t, id, 1, "error")
			select {
			case <-paused:
			case <-time.After(10 * time.Second):
				t.Fatal("the subscription's ending did not start")
			}
			setPolicy(`{"schemaVersion":1,"detectors":{"phone":true,"ip":false},"protectedKeys":[],"rules":[]}`)
			cl.send(`{"type":"alerts.unsubscribe","id":"r"}`)
			cl.subscribe("r", []string{uid}, nil)
			_, _, rows := cl.snapshot("r", 10*time.Second)
			close(release)
			got := cl.quiet(1500 * time.Millisecond)
			for _, m := range got {
				if m.Type == "alerts.error" && m.ID == "r" {
					t.Errorf("the old subscription's error after the new subscription's snapshot: %s", m.raw)
				}
			}
			if len(rows) != 1 {
				t.Errorf("the new subscription's snapshot: %d rows, want 1", len(rows))
			}
		})
	}
}
