//go:build itest

package contacts_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/contacts"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The delete of a contact point that only older policy versions name (#771): allowed when none of
// them can still send, refused with the reason otherwise.

// ovEnv is the used-by env with the contact points x, y and z and a server whose delivery is off.
type ovEnv struct {
	*usedEnv
	off *httptest.Server
}

func newOVEnv(t *testing.T, c storetest.Cluster) *ovEnv {
	t.Helper()
	u := newUsedEnv(t, c)
	for _, uid := range []string{"x", "y", "z"} {
		u.create(t, newCP(uid, 5, map[string]any{"url": value("https://hook.example.test/" + uid)}))
	}
	return &ovEnv{usedEnv: u, off: u.server(t, contacts.New(u.svcDB, secrets.New(u.svcDB, u.ring, u.logger), u.logger, false, nil))}
}

// save saves one version per receiver uid ("" the default contact point).
func (o *ovEnv) save(t *testing.T, receivers ...string) {
	t.Helper()
	rc := &core.RequestCtx{Org: o.org, Actor: core.LocalActor(), RequestID: "itest"}
	for _, to := range receivers {
		v, err := o.pol.Get(itestCtx(t), rc)
		if err != nil {
			t.Fatal(err)
		}
		tree := `{"receiver":"` + to + `","routes":[]}`
		if to == "" {
			tree = `{"groupWait":"1s","routes":[]}`
		}
		if _, err := o.pol.Save(itestCtx(t), rc, v.Version, []byte(tree)); err != nil {
			t.Fatal(err)
		}
	}
}

// exec runs a dispatcher's write.
func (o *ovEnv) exec(t *testing.T, sql string, args ...any) {
	t.Helper()
	s := storetest.OpenSession(t, o.tdb.SuperURL)
	s.String("SELECT set_config('pulsus.dispatcher', '3', false)")
	s.String(sql+" RETURNING 'ok'", args...)
}

// routed has the dispatcher go by version v, last under the leader of term 6.
func (o *ovEnv) routed(t *testing.T, v int) {
	t.Helper()
	o.exec(t, `INSERT INTO dispatch_state (org_id, enabled_at, policy_version, flush_stamp_capable, flush_progress_token, flush_progress_at)
		VALUES ($1, now(), $2, true, 6, now())`, uuid.UUID(o.org), v)
}

// leader puts a live leader of term tok in place.
func (o *ovEnv) leader(t *testing.T, tok int64) core.Fence {
	t.Helper()
	f := core.Fence{JobKey: core.JobAlertingLeader, Holder: uuid.New(), Token: tok}
	o.exec(t, "UPDATE job_leases SET holder = $1, fencing = $2, acquired_at = now(), renewed_at = now(), expires_at = now() + interval '1 hour' WHERE job_key = $3",
		f.Holder, tok, f.JobKey)
	return f
}

const insertEvent = `INSERT INTO alert_events (org_id, rule_id, labels_hash, kind, idem_key, fencing, body, visible_at)
	VALUES ($1, $2, $3, $4, sha256(convert_to($5, 'UTF8')), 1, $6::jsonb, now())`

func (o *ovEnv) event(t *testing.T, kind, body string) {
	t.Helper()
	var rule, hash any
	if kind != "heartbeat" {
		rule, hash = uuid.New(), []byte{0, 0, 0, 0, 0, 0, 0, 1}
	}
	storetest.Exec(t, o.tdb.SuperURL, insertEvent, uuid.UUID(o.org), rule, hash, kind, uuid.NewString(), body)
}

func (o *ovEnv) group(t *testing.T, ref string) {
	t.Helper()
	o.exec(t, `INSERT INTO notify_groups (org_id, group_hash, route_id, group_key, next_flush_at, created_at, fencing, receiver_ref, decided)
		VALUES ($1, sha256('g'::bytea), 'r', $2, now() + interval '1 hour', now(), 0, $3, true)`, uuid.UUID(o.org), "r1|"+ref+"|{}", ref)
}

// version is the policy version in use ("none" without a dispatcher's state).
func (o *ovEnv) version(t *testing.T) string {
	t.Helper()
	return storetest.QueryString(t, o.tdb.SuperURL, "SELECT coalesce((SELECT policy_version::text FROM dispatch_state WHERE org_id = $1), 'none')", uuid.UUID(o.org))
}

// del deletes uid through srv, as the app does: it reads what uses it and confirms that.
func (o *ovEnv) del(t *testing.T, srv *httptest.Server, uid string) (resp, bool) {
	t.Helper()
	ub := o.usedBy(t, srv, uid)
	path := cpRoute + "/" + uid
	if len(ub.Routes) > 0 {
		path += "?confirm=" + ub.Digest
	}
	return o.call(t, srv, http.MethodDelete, path, "", "If-Match", o.call(t, srv, http.MethodGet, cpRoute+"/"+uid, "").header.Get("ETag")), ub.Deletable
}

// refusal is a 409's versions, whether sending is off, and its message.
func refusal(t *testing.T, r resp) (versions string, off bool, message string) {
	t.Helper()
	var b struct {
		Error struct {
			Message string `json:"message"`
			Hint    struct {
				Reason     string `json:"reason"`
				SendingOff bool   `json:"sendingOff"`
				Refs       struct {
					Versions []int64 `json:"versions"`
				} `json:"refs"`
			} `json:"hint"`
		} `json:"error"`
	}
	if err := json.Unmarshal(r.raw, &b); err != nil || r.status != http.StatusConflict || b.Error.Hint.Reason != "contact_point_in_use" {
		t.Fatalf("delete = %d %s, want 409 contact_point_in_use", r.status, r.raw)
	}
	return fmt.Sprint(b.Error.Hint.Refs.Versions), b.Error.Hint.SendingOff, b.Error.Message
}

const firing = `{"v":1,"to":"firing","t":"2026-12-23T00:00:00.000Z"}`

// TestDeleteOldVersion (#771): when no older version can still send, x goes; else the refusal names
// the version that holds it and says what to do.
func TestDeleteOldVersion(t *testing.T) {
	cases := []struct {
		name  string
		setup func(t *testing.T, o *ovEnv)
		on    bool   // the server's own setting
		held  string // the versions of the refusal; "" the delete goes through
		says  string // part of its message
		after string // the version in use afterwards
	}{
		{name: "never on", after: "none", setup: func(t *testing.T, o *ovEnv) { o.save(t, "x", "y") }},
		{name: "never on, an event waits", after: "none", setup: func(t *testing.T, o *ovEnv) {
			o.save(t, "x", "y")
			o.event(t, "transition", firing)
		}},
		{name: "off, nothing waits", after: "2", setup: func(t *testing.T, o *ovEnv) {
			o.save(t, "x", "y")
			o.routed(t, 1)
		}},
		{name: "off, a leader without delivery", after: "2", setup: func(t *testing.T, o *ovEnv) {
			o.save(t, "x", "y")
			o.routed(t, 1)
			o.leader(t, 7)
		}},
		{name: "off, only heartbeats and an acknowledgement wait", after: "2", setup: func(t *testing.T, o *ovEnv) {
			o.save(t, "x", "y")
			o.routed(t, 1)
			o.event(t, "heartbeat", `{"v":1,"t":"2026-12-23T00:00:00Z"}`)
			o.event(t, "flag", `{"v":1,"to":"firing","actor":{"kind":"user"},"t":"2026-12-23T00:00:00.000Z"}`)
		}},
		{name: "off, an event waits", held: "[1]", says: "turn sending on", after: "1", setup: func(t *testing.T, o *ovEnv) {
			o.save(t, "x", "y")
			o.routed(t, 1)
			o.event(t, "transition", firing)
		}},
		{name: "off, a notification of another contact point is open", held: "[1]", says: "turn sending on", after: "1", setup: func(t *testing.T, o *ovEnv) {
			o.save(t, "x", "y")
			o.routed(t, 1)
			o.group(t, "y")
		}},
		{name: "off, an event waits for a version without it", after: "1", setup: func(t *testing.T, o *ovEnv) {
			o.save(t, "y", "x", "z")
			o.routed(t, 1)
			o.event(t, "transition", firing)
		}},
		{name: "off, in the middle of a switch to it", held: "[2]", says: "turn sending on", after: "1", setup: func(t *testing.T, o *ovEnv) {
			o.save(t, "y", "x", "z")
			o.routed(t, 1)
			o.exec(t, "UPDATE dispatch_state SET cut_target = 2, cut_b = now(), cut_eb = 0 WHERE org_id = $1", uuid.UUID(o.org))
		}},
		{name: "on", on: true, held: "[2]", says: "once version 3 is in use", after: "1", setup: func(t *testing.T, o *ovEnv) {
			o.save(t, "y", "x", "z")
			o.routed(t, 1)
			o.leader(t, 6)
		}},
		{name: "the newest version names it", held: "[2]", says: "elsewhere first", after: "1", setup: func(t *testing.T, o *ovEnv) {
			o.save(t, "y", "x")
			o.routed(t, 1)
		}},
	}
	for _, c := range storetest.Clusters(t) {
		for _, tc := range cases {
			t.Run(c.Name+"/"+tc.name, func(t *testing.T) {
				t.Parallel()
				o := newOVEnv(t, c)
				tc.setup(t, o)
				srv := o.off
				if tc.on {
					srv = o.srv
				}
				r, deletable := o.del(t, srv, "x")
				if deletable != (tc.held == "") {
					t.Errorf("used-by says deletable %v, want %v", deletable, tc.held == "")
				}
				if tc.held == "" {
					if r.status != http.StatusNoContent {
						t.Errorf("delete = %d %s, want 204", r.status, r.raw)
					}
				} else if v, off, msg := refusal(t, r); v != tc.held || off == tc.on || !strings.Contains(msg, tc.says) {
					t.Errorf("refused for %s, sending off %v: %q; want %s, %v, …%s…", v, off, msg, tc.held, !tc.on, tc.says)
				}
				if v := o.version(t); v != tc.after {
					t.Errorf("version %s in use afterwards, want %s", v, tc.after)
				}
			})
		}
	}
}

// TestDeleteOldDefault (#771): the version in use sends to x as the default contact point, the newest
// one does not. The delete moves on to the newest first, so no later event goes by a default that is
// gone.
func TestDeleteOldDefault(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			o := newOVEnv(t, c)
			o.save(t, "", "y")
			o.routed(t, 1)
			storetest.Exec(t, o.tdb.SuperURL, "UPDATE contact_points SET is_default = true WHERE uid = 'x'")
			if r, _ := o.del(t, o.off, "x"); r.status != http.StatusNoContent {
				t.Fatalf("delete = %d %s, want 204", r.status, r.raw)
			}
			if v := o.version(t); v != "2" {
				t.Errorf("version %s in use, want 2", v)
			}
		})
	}
}

// TestDeleteWhileWritten (#771): a leader's transaction is open while the delete runs. It writes an
// event; or it is the first of a dispatcher that was just turned on, which may have taken version 1
// as its aim. The delete overlooks neither.
func TestDeleteWhileWritten(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		for _, first := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/first start %v", c.Name, first), func(t *testing.T) {
				o := newOVEnv(t, c)
				o.save(t, "x", "y")
				if !first {
					o.routed(t, 1)
				}
				f := o.leader(t, 7)
				wrote, release, done := make(chan struct{}), make(chan struct{}), make(chan error, 1)
				ctx := itestCtx(t)
				go func() {
					done <- o.db.FencedTx(ctx, o.org, f, func(ctx context.Context, tx *store.OrgTx) error {
						defer close(wrote)
						if err := tx.MarkDispatcher(ctx); err != nil {
							return err
						}
						if first {
							if err := tx.CreateDispatchState(ctx, time.Now()); err != nil {
								return err
							}
							if err := tx.StampFlushTerm(ctx, f.Token); err != nil {
								return err
							}
						} else if err := tx.ExecForTest(ctx, insertEvent, uuid.UUID(o.org), uuid.New(), []byte{0, 0, 0, 0, 0, 0, 0, 1}, "transition", "e", firing); err != nil {
							return err
						}
						wrote <- struct{}{}
						<-release
						return nil
					})
				}()
				<-wrote
				deleted := make(chan resp, 1)
				go func() {
					r, _ := o.del(t, o.srv, "x")
					if r.status == http.StatusPreconditionRequired {
						// Nothing used it when it was read, and now version 1 does: the user sees that and
						// tries again.
						r, _ = o.del(t, o.srv, "x")
					}
					deleted <- r
				}()
				time.Sleep(200 * time.Millisecond) // it waits for the open transaction, or gives up: both refuse
				close(release)
				if v, _, _ := refusal(t, <-deleted); v != "[1]" {
					t.Errorf("refused for %s, want [1]", v)
				}
				if err := <-done; err != nil {
					t.Errorf("the leader's transaction: %v", err)
				}
			})
		}
	}
}
