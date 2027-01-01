//go:build itest

package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"os/exec"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// policyMigration is the schema version that added notification policies (#575).
const policyMigration = 17

// oldLeader is a previous release serving (and leading the alerting) until stop.
type oldLeader struct {
	addr string
	stop func()
	out  *lockedBuffer
}

// startOldLeader starts the previous release with delivery on (a KEK, loopback egress), the
// admin listener off; extra are more settings of its environment. stop ends it and waits for its exit.
func startOldLeader(t *testing.T, bin string, db *storetest.TestDB, org, kek string, extra ...string) oldLeader {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	if err := ln.Close(); err != nil {
		t.Fatal(err)
	}
	cfg, env := dbConfig(t, db, seedYAML+"server:\n  listen: "+addr+"\n  admin_listen: \"\"\n"+"kek:\n  provider: file\n  key_ref: file:"+kek+"\n"+
		"egress:\n  allow_http: true\n  exceptions: [{org: "+org+", cidr: 127.0.0.0/8}]\n")
	ctx, cancel := context.WithCancel(context.Background())
	cmd := exec.CommandContext(ctx, bin, "serve", "--api-only", "--config", cfg) //nolint:gosec // the test's own build of the previous release
	cmd.Env = append(slices.DeleteFunc(env, func(v string) bool { return v == deliveryOff || v == adminOff }), extra...)
	var out lockedBuffer
	cmd.Stdout, cmd.Stderr = &out, &out
	if err := cmd.Start(); err != nil {
		cancel()
		t.Fatalf("start the previous release: %v", err)
	}
	done := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		close(done)
	}()
	stopped := false
	stop := func() {
		if stopped {
			return
		}
		stopped = true
		_ = cmd.Process.Signal(os.Interrupt)
		select {
		case <-done:
		case <-time.After(20 * time.Second):
			cancel()
			<-done
		}
		cancel()
	}
	t.Cleanup(stop)
	c := http.Client{Timeout: 2 * time.Second}
	deadline := time.Now().Add(30 * time.Second)
	for {
		resp, err := c.Get("http://" + addr + "/readyz")
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == 200 {
				return oldLeader{addr: addr, stop: stop, out: &out}
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("the previous release is not ready after 30 s; output %q", out.String())
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// policyEnv is a migrated database with the policy service in-process.
type policyEnv struct {
	db  *storetest.TestDB
	app *store.Db
	pol *policy.Service
	org core.OrgID
	kek string
	rc  *notifytest.Receiver
	dsp *storetest.Session // a superuser session marked as the dispatcher
}

func newPolicyEnv(t *testing.T, c storetest.Cluster) *policyEnv {
	t.Helper()
	db := storetest.NewDB(t, c)
	if _, err := store.Migrate(itestCtx(t), db.OwnerURL, store.MigrateOptions{Seed: staticSeed}); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	app, err := store.Open(itestCtx(t), db.AppURL, 4)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(app.Close)
	org := core.OrgID(uuid.MustParse(storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")))
	kek, _ := kekFile(t, t.TempDir(), "kek")
	conn := storetest.OpenSession(t, db.SuperURL)
	conn.String("SELECT set_config('pulsus.dispatcher', '2', false)")
	return &policyEnv{db: db, app: app, pol: policy.NewService(policy.Options{DB: app}), org: org, kek: kek, rc: notifytest.NewReceiver(t), dsp: conn}
}

// exec runs a statement as the dispatcher would (past the guard).
func (p *policyEnv) exec(t *testing.T, sql string, args ...any) {
	t.Helper()
	if _, err := p.dsp.Rows(sql, args...); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}

func (p *policyEnv) save(t *testing.T, tree string) {
	t.Helper()
	rc := &core.RequestCtx{Org: p.org, Actor: core.LocalActor(), Principal: core.LocalPrincipal, RequestID: "itest"}
	v, err := p.pol.Get(itestCtx(t), rc)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := p.pol.Save(itestCtx(t), rc, v.Version, []byte(tree)); err != nil {
		t.Fatalf("save: %v", err)
	}
}

// quietRule creates a rule through the API at addr whose errors and no-data keep it Normal (the
// datasource is unreachable), so the evaluator writes no transition of its own; it returns the
// rule's id.
func (p *policyEnv) quietRule(t *testing.T, addr, title string) uuid.UUID {
	t.Helper()
	body := []byte(`{"spec":{"title":"` + title + `","ownerTeam":"sre","kind":"threshold","queries":[{"ref":"A","lang":"promql","text":"up"}],
		"condition":{"type":"threshold","ref":"A","op":"above","value":0.5},"interval":"30s","for":"0","severity":"SEV2","noData":"ignore","error":"ok"}}`)
	code, _, b := doAt(t, addr, "POST", "/api/dash/v1/alerting/rules", body)
	if code != 201 {
		t.Fatalf("create rule = %d %s", code, b)
	}
	return uuid.MustParse(storetest.QueryString(t, p.db.SuperURL, "SELECT id::text FROM alert_rules WHERE title = $1", title))
}

// emitEvent writes a firing outbox event of rule's series lh, as the evaluator would.
func (p *policyEnv) emitEvent(t *testing.T, rule uuid.UUID, lh byte) {
	t.Helper()
	body, _ := json.Marshal(map[string]any{"v": 1, "rule": "r", "ruleId": rule.String(), "version": 1, "placeholder": false,
		"labels": map[string]string{"series": "s"}, "from": "pending", "to": "firing", "flags": []string{}, "data": "ok",
		"t": time.Now().UTC().Format("2006-01-02T15:04:05.000Z"), "value": 1, "severity": "SEV2", "notify": true})
	idem := make([]byte, 32)
	_, _ = rand.Read(idem)
	storetest.Exec(t, p.db.SuperURL, `INSERT INTO alert_events (org_id, rule_id, labels_hash, kind, idem_key, fencing, body, visible_at)
		VALUES ($1, $2, $3, 'transition', $4, 1, $5::jsonb, now())`, uuid.UUID(p.org), rule, []byte{0, 0, 0, 0, 0, 0, 0, lh}, idem, string(body))
}

// state is a digest of every dispatcher table of the organisation.
func (p *policyEnv) state(t *testing.T) string {
	t.Helper()
	return storetest.QueryString(t, p.db.SuperURL, `SELECT concat_ws('|',
		(SELECT string_agg(encode(group_hash, 'hex') || next_flush_at::text, ',' ORDER BY group_hash) FROM notify_groups WHERE org_id = $1),
		(SELECT string_agg(encode(alert_key, 'hex') || coalesce(ends_at::text, '-'), ',' ORDER BY alert_key, starts_at) FROM notify_alerts WHERE org_id = $1),
		(SELECT count(*)::text FROM nflog_lineages WHERE org_id = $1), (SELECT count(*)::text FROM nflog WHERE org_id = $1),
		(SELECT count(*)::text FROM alert_events WHERE org_id = $1 AND consumed_at IS NULL AND kind IN ('transition', 'flag')))`, uuid.UUID(p.org))
}

// startLeader starts this release with delivery on as the alerting leader.
func (p *policyEnv) startLeader(t *testing.T) *served {
	t.Helper()
	cfg, env := dbConfig(t, p.db, seedYAML+"kek:\n  provider: file\n  key_ref: file:"+p.kek+"\n"+
		"egress:\n  allow_http: true\n  exceptions: [{org: "+p.org.String()+", cidr: 127.0.0.0/8}]\n")
	s := startServe(t, cfg, append(env, deliveryOn))
	s.waitReady(t)
	return s
}

// TestDispatchGuardOldLeaderOldBinary (N2): the previous release leading the alerting (a) delivers for an
// organisation at version 0; (b) once a first version is saved (pending) its dispatcher changes
// nothing of that organisation (groups, deadlines, episodes, lineages, nflog, consumption); (c) a
// retained legacy group due for a repeat only under the new version's timings is left alone too.
// After the upgrade each firing is sent once and the legacy group repeats at the new version's
// repeat interval.
func TestDispatchGuardOldLeaderOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= policyMigration {
		t.Skip("the dispatch guard needs a previous release before migration 17")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			p := newPolicyEnv(t, c)
			old := startOldLeader(t, bin, p.db, p.org.String(), p.kek)
			cp := []byte(`{"uid":"cp-a","name":"cp-a","isDefault":true,"delivery":{"retries":2,"timeoutSeconds":5,"sendResolved":true},
				"integrations":[{"uid":"hook","kind":"webhook","settings":{"url":{"value":"` + p.rc.URL + `/a"}}}]}`)
			if code, _, b := doAt(t, old.addr, "POST", "/api/dash/v1/alerting/contact-points", cp); code != 201 {
				t.Fatalf("old create contact point = %d %s", code, b)
			}
			r1, r2 := p.quietRule(t, old.addr, "R1"), p.quietRule(t, old.addr, "R2")
			p.emitEvent(t, r1, 1)
			p.rc.Wait(t, 1, 60*time.Second) // (a) delivered at version 0
			p.save(t, `{"groupInterval":"10s","repeatInterval":"1m","routes":[]}`)
			p.emitEvent(t, r2, 1)
			// (c) The legacy group is due now; only the new version's repeat (1 m) would send.
			p.exec(t, "UPDATE notify_groups SET next_flush_at = now() WHERE org_id = $1", uuid.UUID(p.org))
			p.exec(t, "UPDATE nflog SET sent_at = sent_at - interval '2 minutes' WHERE org_id = $1", uuid.UUID(p.org))
			before := p.state(t)
			time.Sleep(15 * time.Second) // many passes of the previous release
			if after := p.state(t); after != before {
				t.Fatalf("the previous release changed the dispatcher's state:\n%s\n%s", before, after)
			}
			if n := p.rc.Count(); n != 1 {
				t.Fatalf("%d POSTs while the first version is pending, want 1", n)
			}
			old.stop()
			// After the switch the legacy group's next deadline comes (not before the boundary B
			// the upgraded leader assigns at its first pass): only the new version's repeat sends.
			p.exec(t, "UPDATE notify_groups SET next_flush_at = now() + interval '40 seconds' WHERE org_id = $1 AND rule_id = $2",
				uuid.UUID(p.org), r1)
			s := p.startLeader(t)
			defer s.stop(t)
			ps := p.rc.Wait(t, 3, 90*time.Second)
			time.Sleep(3 * time.Second)
			if n := p.rc.Count(); n != 3 {
				t.Fatalf("%d POSTs after the upgrade, want 3 (r2's first, r1's repeat)", n)
			}
			var got []string
			for _, x := range ps[1:] {
				var b map[string]any
				_ = json.Unmarshal(x.Body, &b)
				got = append(got, b["notificationReason"].(string))
			}
			slices.Sort(got)
			if strings.Join(got, ",") != "first,repeat" {
				t.Errorf("after the upgrade %v, want first and repeat", got)
			}
		})
	}
}

// TestOldReleaseDeleteInUseOldBinary (R3-4): the previous release's API cannot delete a contact point
// named by (a) a pending head, (b) the routed version, or (c) an open group: each DELETE is
// refused (PD409 from the trigger), the contact point stays live, and a firing routed to it is
// delivered after the upgrade.
func TestOldReleaseDeleteInUseOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= policyMigration {
		t.Skip("the in-use trigger needs a previous release before migration 17")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			p := newPolicyEnv(t, c)
			old := startOldLeader(t, bin, p.db, p.org.String(), p.kek)
			cp := []byte(`{"uid":"x","name":"x","delivery":{"retries":2,"timeoutSeconds":5,"sendResolved":true},
				"integrations":[{"uid":"hook","kind":"webhook","settings":{"url":{"value":"` + p.rc.URL + `/x"}}}]}`)
			code, h, b := doAt(t, old.addr, "POST", "/api/dash/v1/alerting/contact-points", cp)
			if code != 201 {
				t.Fatalf("old create contact point = %d %s", code, b)
			}
			etag := h.Get("ETag")
			refused := func(what string) {
				t.Helper()
				if code, _, b := doAt(t, old.addr, "DELETE", "/api/dash/v1/alerting/contact-points/x", nil, "If-Match", etag); code >= 200 && code < 300 {
					t.Fatalf("%s: the old DELETE = %d %s, want refused", what, code, b)
				}
				if n := storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM contact_points WHERE uid = 'x' AND deleted_at IS NULL"); n != 1 {
					t.Fatalf("%s: x is not live", what)
				}
			}
			p.save(t, `{"receiver":"x","routes":[]}`)
			refused("(a) pending head")
			p.exec(t, `INSERT INTO dispatch_state (org_id, enabled_at, policy_version) VALUES ($1, now(), 1)
				ON CONFLICT (org_id) DO UPDATE SET policy_version = 1`, uuid.UUID(p.org))
			p.save(t, `{"routes":[]}`)
			refused("(b) routed version")
			p.exec(t, "UPDATE dispatch_state SET policy_version = 2 WHERE org_id = $1", uuid.UUID(p.org))
			p.exec(t, `INSERT INTO notify_groups (org_id, group_hash, route_id, group_key, next_flush_at, created_at, fencing, receiver_ref, decided)
				VALUES ($1, sha256('g'::bytea), 'r', 'r1|x|{}', now() + interval '1 hour', now(), 0, 'x', true)`, uuid.UUID(p.org))
			refused("(c) open group")
			p.exec(t, "DELETE FROM notify_groups WHERE org_id = $1", uuid.UUID(p.org))
			p.save(t, `{"receiver":"x","groupWait":"1s","routes":[]}`)
			r := p.quietRule(t, old.addr, "R")
			old.stop()
			s := p.startLeader(t)
			defer s.stop(t)
			p.emitEvent(t, r, 1)
			ps := p.rc.Wait(t, 1, 60*time.Second)
			if ps[0].Path != "/x" {
				t.Errorf("delivered to %s, want x", ps[0].Path)
			}
		})
	}
}

// TestRetentionGuardOldBinary (review r1 #6): the previous release's retention run, at its start,
// finds only a settled pause span old enough to delete in an organisation with a saved policy:
// the guard refuses the delete (the run fails for that organisation) and the span is kept.
func TestRetentionGuardOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= policyMigration {
		t.Skip("the retention guard needs a previous release before migration 17")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			p := newPolicyEnv(t, c)
			old := startOldLeader(t, bin, p.db, p.org.String(), p.kek)
			r := p.quietRule(t, old.addr, "R")
			old.stop()
			p.save(t, `{"routes":[]}`)
			storetest.Exec(t, p.db.SuperURL, `INSERT INTO rule_pause_spans (org_id, rule_id, span_id, paused_at, resumed_at, settled_at)
				VALUES ($1, $2, gen_random_uuid(), now() - interval '2 days', now() - interval '2 days', now() - interval '2 days')`, uuid.UUID(p.org), r)
			old = startOldLeader(t, bin, p.db, p.org.String(), p.kek)
			deadline := time.Now().Add(60 * time.Second)
			for !strings.Contains(old.out.String(), "alerting_dispatch_prune_failed") && !strings.Contains(old.out.String(), "dispatch state pruned") {
				if time.Now().After(deadline) {
					t.Fatalf("the previous release's retention did not run; output %q", old.out.String())
				}
				time.Sleep(200 * time.Millisecond)
			}
			if !strings.Contains(old.out.String(), "alerting_dispatch_prune_failed") {
				t.Errorf("the previous release's retention did not fail on the routed organisation")
			}
			if n := storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM rule_pause_spans WHERE org_id = $1", uuid.UUID(p.org)); n != 1 {
				t.Errorf("%d pause spans after the previous release's retention, want 1 (kept)", n)
			}
		})
	}
}

// TestHeldPayloadOldBinary (review r7 and r8): a rollback after routing ran. This release saved and
// switched a policy and queued a routed job (A, held at the decision, listed firing with an empty
// ruleId and its rule in heldRuleId; B resolved); the documented rollback cleanup removes the
// organisation's routing state; then the previous release's worker, the only claimant, delivers
// the job once, A firing and B resolved, while A stays paused, and records it delivered. A second
// such job whose eligible rule B is paused before the send is held, not sent.
func TestHeldPayloadOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= policyMigration {
		t.Skip("the held payload needs a previous release before migration 17")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			p := newPolicyEnv(t, c)
			// This release first: the contact point, two rules, a saved and switched policy.
			cur := p.startLeader(t)
			cpBody := []byte(`{"uid":"cp-a","name":"cp-a","isDefault":true,"delivery":{"retries":2,"timeoutSeconds":5,"sendResolved":true},
				"integrations":[{"uid":"hook","kind":"webhook","settings":{"url":{"value":"` + p.rc.URL + `/a"}}}]}`)
			if code, _, b := doAt(t, cur.addr, "POST", "/api/dash/v1/alerting/contact-points", cpBody); code != 201 {
				t.Fatalf("create contact point = %d %s", code, b)
			}
			a, b := p.quietRule(t, cur.addr, "A"), p.quietRule(t, cur.addr, "B")
			p.save(t, `{"routes":[]}`)
			p.exec(t, `INSERT INTO dispatch_state (org_id, enabled_at, policy_version) VALUES ($1, now(), 1)
				ON CONFLICT (org_id) DO UPDATE SET policy_version = 1`, uuid.UUID(p.org))
			cur.stop(t)
			cp := uuid.MustParse(storetest.QueryString(t, p.db.SuperURL, "SELECT id::text FROM contact_points WHERE uid = 'cp-a'"))
			storetest.Exec(t, p.db.SuperURL, "UPDATE alert_rules SET paused = true WHERE id = $1", a)
			job := func() uuid.UUID {
				n := notifytest.Fixture(2)
				n.Reason, n.Status = "some_resolved", "firing"
				held := a
				n.Alerts[0].Status, n.Alerts[0].RuleID, n.Alerts[0].HeldRuleID = "firing", uuid.UUID{}, &held
				n.Alerts[1].Status, n.Alerts[1].RuleID = "resolved", b
				end := time.Now().UTC()
				n.Alerts[1].EndsAt = &end
				n.PauseCheckRules = &[]uuid.UUID{b}
				id, _ := notifytest.Enqueue(t, p.app, p.org, cp, notifytest.Job{Notification: n})
				return id
			}
			first := job() // queued before the previous release starts
			// The documented rollback cleanup (docs/server/database.md, rolling back migration 17).
			for _, q := range []string{"DELETE FROM notify_alerts WHERE org_id = $1", "DELETE FROM notify_groups WHERE org_id = $1",
				"DELETE FROM nflog WHERE org_id = $1", "DELETE FROM nflog_lineages WHERE org_id = $1",
				"DELETE FROM notification_policies WHERE org_id = $1", "UPDATE dispatch_state SET policy_version = 0 WHERE org_id = $1"} {
				p.exec(t, q, uuid.UUID(p.org))
			}
			old := startOldLeader(t, bin, p.db, p.org.String(), p.kek)
			ps := p.rc.Wait(t, 1, 60*time.Second)
			time.Sleep(2 * time.Second)
			if n := p.rc.Count(); n != 1 {
				t.Fatalf("%d POSTs, want the job exactly once", n)
			}
			var body struct {
				Status string `json:"status"`
				Alerts []struct {
					Status string `json:"status"`
				} `json:"alerts"`
			}
			if err := json.Unmarshal(ps[0].Body, &body); err != nil || body.Status != "firing" || len(body.Alerts) != 2 ||
				body.Alerts[0].Status != "firing" || body.Alerts[1].Status != "resolved" {
				t.Fatalf("delivered %s (%v), want A firing and B resolved", ps[0].Body, err)
			}
			deadline := time.Now().Add(30 * time.Second)
			for storetest.QueryString(t, p.db.SuperURL, "SELECT status FROM delivery_jobs WHERE id = $1", first) != "delivered" {
				if time.Now().After(deadline) {
					t.Fatalf("the job is %s, want delivered", storetest.QueryString(t, p.db.SuperURL, "SELECT status FROM delivery_jobs WHERE id = $1", first))
				}
				time.Sleep(100 * time.Millisecond)
			}
			if storetest.QueryString(t, p.db.SuperURL, "SELECT paused::text FROM alert_rules WHERE id = $1", a) != "true" {
				t.Fatal("A is no longer paused")
			}
			storetest.Exec(t, p.db.SuperURL, "UPDATE alert_rules SET paused = true WHERE id = $1", b)
			second := job()
			time.Sleep(5 * time.Second)
			if n := p.rc.Count(); n != 1 {
				t.Errorf("%d POSTs, want only the first job's (the second's rule B is paused)", n)
			}
			if st := storetest.QueryString(t, p.db.SuperURL, "SELECT status FROM delivery_jobs WHERE id = $1", second); st != "pending" {
				t.Errorf("the second job is %s, want pending (held)", st)
			}
			old.stop()
		})
	}
}
