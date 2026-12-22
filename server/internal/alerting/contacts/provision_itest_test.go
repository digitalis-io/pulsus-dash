//go:build itest

package contacts_test

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/contacts"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// takeLease takes the alerting lease for a new holder (superuser SQL) and returns its fence.
func (e *env) takeLease(t *testing.T) core.Fence {
	t.Helper()
	tok := storetest.QueryString(t, e.tdb.SuperURL, `UPDATE job_leases SET holder = $1, fencing = fencing + 1, acquired_at = now(), renewed_at = now(),
		expires_at = now() + interval '1 hour' WHERE job_key = $2 RETURNING fencing::text`, uuid.New(), core.JobAlertingLeader)
	holder := storetest.QueryString(t, e.tdb.SuperURL, "SELECT holder::text FROM job_leases WHERE job_key = $1", core.JobAlertingLeader)
	n, err := strconv.ParseInt(tok, 10, 64)
	if err != nil {
		t.Fatalf("lease: %q", tok)
	}
	return core.Fence{JobKey: core.JobAlertingLeader, Holder: uuid.MustParse(holder), Token: n}
}

// provision runs ProvisionHeartbeat in one fenced transaction of the bootstrap organisation.
func (e *env) provision(t *testing.T, f core.Fence, spec *contacts.HeartbeatSpec) (core.DeploymentHeartbeat, string, error) {
	t.Helper()
	var state core.DeploymentHeartbeat
	var reason string
	err := e.db.FencedTx(itestCtx(t), e.org, f, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		state, reason, err = e.svc.ProvisionHeartbeat(ctx, tx, spec)
		return err
	})
	return state, reason, err
}

// managedRow is the fixed-uid row as one text value (byte-identity checks).
func (e *env) managedRow(t *testing.T) string {
	t.Helper()
	return storetest.QueryString(t, e.tdb.SuperURL, "SELECT coalesce((SELECT row_to_json(c)::text FROM contact_points c WHERE uid = $1), '')", core.DeploymentHeartbeatUID)
}

// secretOf decrypts the managed point's secret field (integration.slot).
func (e *env) secretOf(t *testing.T, field string) string {
	t.Helper()
	var out string
	err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
		id := uuid.MustParse(storetest.QueryString(t, e.tdb.SuperURL, "SELECT id::text FROM contact_points WHERE uid = $1", core.DeploymentHeartbeatUID))
		ref := storetest.QueryString(t, e.tdb.SuperURL, "SELECT coalesce((SELECT id::text FROM secrets WHERE owner_id = $1 AND field = $2), '')", id, field)
		if ref == "" {
			return nil
		}
		p, err := e.sec.GetForUse(ctx, tx, uuid.MustParse(ref), secrets.Owner{Table: "contact_points", ID: id, Field: field})
		if err != nil {
			return err
		}
		return p.Use(func(b []byte) error { out = string(b); return nil })
	})
	if err != nil {
		t.Fatalf("secret %s: %v", field, err)
	}
	return out
}

// auditOf counts the audit events of the managed point with action, and of the system actor.
func (e *env) auditOf(t *testing.T, action string) (n, system int64) {
	t.Helper()
	n = e.count(t, "SELECT count(*) FROM audit_events WHERE action = $1 AND resource_id = $2", action, core.DeploymentHeartbeatUID)
	system = e.count(t, "SELECT count(*) FROM audit_events WHERE action = $1 AND resource_id = $2 AND actor_kind = 'system'", action, core.DeploymentHeartbeatUID)
	return n, system
}

const (
	hbURL   = "https://hb.example.test/ping/one"
	hbToken = "tok-one-123456"
)

// TestProvisionHeartbeat (T19 §4.6, #645 §3.8): the leader's provisioning step in its fenced
// transaction: (1) nothing configured provisions nothing; (2) a URL and token create the managed
// point (refs only, a system create audit); (3) the same again changes nothing; (4) a new token is
// an update; (5) the operator's DELETE stays deleted while unconfigured; (6) configured again it is
// restored (same id, new secrets, a restore audit); (7) unconfigured leaves a live point alone;
// (8) an unmanaged row with the uid, live or deleted, is never touched (conflict uid_taken); (9)
// another heartbeat point is conflict heartbeat_taken; (10) a stale fence writes nothing; (11) the
// API refuses a PUT of the managed point (409 contact_point_managed).
func TestProvisionHeartbeat(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			f := e.takeLease(t)
			// (1)
			if st, _, err := e.provision(t, f, nil); err != nil || st != core.DeploymentUnconfigured || e.managedRow(t) != "" {
				t.Fatalf("(1) nil spec: %v %v, row %q; want unconfigured and no point", st, err, e.managedRow(t))
			}
			// (2)
			spec := &contacts.HeartbeatSpec{URL: hbURL, Token: hbToken}
			if st, _, err := e.provision(t, f, spec); err != nil || st != core.DeploymentProvisioned {
				t.Fatalf("(2) %v %v, want provisioned", st, err)
			}
			row := e.managedRow(t)
			for _, want := range []string{`"name":"Deployment heartbeat"`, `"is_heartbeat":true`, `"managed_by":"provisioning:heartbeat"`,
				`"uid":"deployment-heartbeat"`, `"kind":"bearer"`, `"version":1`} {
				if !strings.Contains(strings.ReplaceAll(row, " ", ""), strings.ReplaceAll(want, " ", "")) {
					t.Errorf("(2) row %s lacks %s", row, want)
				}
			}
			for _, d := range e.dump(t) {
				if strings.Contains(string(d), hbToken) || strings.Contains(string(d), "ping/one") {
					t.Fatalf("(2) a secret value is stored or logged in the clear")
				}
			}
			if e.secretOf(t, core.DeploymentHeartbeatIntegration+".url") != hbURL || e.secretOf(t, core.DeploymentHeartbeatIntegration+".auth.token") != hbToken {
				t.Errorf("(2) the sealed URL or token differs")
			}
			if n, sys := e.auditOf(t, "contact_point.create"); n != 1 || sys != 1 {
				t.Errorf("(2) create audits %d (system %d), want 1 by the system", n, sys)
			}
			id := storetest.QueryString(t, e.tdb.SuperURL, "SELECT id::text FROM contact_points WHERE uid = $1", core.DeploymentHeartbeatUID)
			// (3)
			audits := len(e.audits(t))
			if st, _, err := e.provision(t, f, spec); err != nil || st != core.DeploymentProvisioned || e.managedRow(t) != row || len(e.audits(t)) != audits {
				t.Errorf("(3) again: %v %v; want provisioned, no version or audit change", st, err)
			}
			// (4)
			spec2 := &contacts.HeartbeatSpec{URL: hbURL, Token: "tok-two-654321"}
			if st, _, err := e.provision(t, f, spec2); err != nil || st != core.DeploymentProvisioned {
				t.Fatalf("(4) %v %v", st, err)
			}
			if v := storetest.QueryString(t, e.tdb.SuperURL, "SELECT version::text FROM contact_points WHERE uid = $1", core.DeploymentHeartbeatUID); v != "2" {
				t.Errorf("(4) version %s, want 2", v)
			}
			if n, _ := e.auditOf(t, "contact_point.update"); n != 1 || e.secretOf(t, core.DeploymentHeartbeatIntegration+".auth.token") != "tok-two-654321" {
				t.Errorf("(4) update audits %d or the token not replaced", n)
			}
			// (11) the API refuses a PUT of the managed point.
			put := e.do(t, http.MethodPut, cpRoute+"/"+core.DeploymentHeartbeatUID, fallbackBody(core.DeploymentHeartbeatUID, ""), "If-Match", `"2"`)
			if code, reason := errorOf(put); put.status != http.StatusConflict || code != "conflict" || reason != "contact_point_managed" {
				t.Errorf("(11) PUT of the managed point: %d %s, want 409 contact_point_managed", put.status, put.raw)
			}
			// (5)
			del := e.do(t, http.MethodDelete, cpRoute+"/"+core.DeploymentHeartbeatUID, "", "If-Match", `"2"`)
			if del.status != http.StatusNoContent {
				t.Fatalf("(5) DELETE: %d %s", del.status, del.raw)
			}
			if n, _ := e.auditOf(t, "contact_point.delete"); n != 1 || e.count(t, "SELECT count(*) FROM secrets WHERE owner_id = $1", uuid.MustParse(id)) != 0 {
				t.Errorf("(5) delete audits %d or secrets left", n)
			}
			if st, _, err := e.provision(t, f, nil); err != nil || st != core.DeploymentUnconfigured {
				t.Errorf("(5) nil spec after the DELETE: %v %v", st, err)
			}
			if d := storetest.QueryString(t, e.tdb.SuperURL, "SELECT (deleted_at IS NOT NULL)::text FROM contact_points WHERE uid = $1", core.DeploymentHeartbeatUID); d != "true" {
				t.Errorf("(5) the deleted point came back while unconfigured")
			}
			// (6)
			spec3 := &contacts.HeartbeatSpec{URL: hbURL, Token: "tok-three-777777"}
			if st, _, err := e.provision(t, f, spec3); err != nil || st != core.DeploymentProvisioned {
				t.Fatalf("(6) %v %v", st, err)
			}
			if got := storetest.QueryString(t, e.tdb.SuperURL, "SELECT id::text || (deleted_at IS NULL)::text || is_heartbeat::text FROM contact_points WHERE uid = $1",
				core.DeploymentHeartbeatUID); got != id+"truetrue" {
				t.Errorf("(6) restored row %s, want the same id live and flagged", got)
			}
			if n, sys := e.auditOf(t, "contact_point.restore"); n != 1 || sys != 1 || e.secretOf(t, core.DeploymentHeartbeatIntegration+".auth.token") != "tok-three-777777" {
				t.Errorf("(6) restore audits %d (system %d) or the new token missing", n, sys)
			}
			// (7)
			row = e.managedRow(t)
			if st, _, err := e.provision(t, f, nil); err != nil || st != core.DeploymentUnconfigured || e.managedRow(t) != row {
				t.Errorf("(7) nil spec with the point live: %v %v, row changed %v", st, err, e.managedRow(t) != row)
			}
			// (10)
			stale := f
			f2 := e.takeLease(t)
			if _, _, err := e.provision(t, stale, spec2); !errors.Is(err, core.ErrFenced) || e.managedRow(t) != row {
				t.Errorf("(10) stale fence: %v, row changed %v; want ErrFenced and no write", err, e.managedRow(t) != row)
			}
			_ = f2
		})
		t.Run(c.Name+"/taken", func(t *testing.T) {
			// (8) an unmanaged row with the fixed uid, live then deleted.
			e := newEnv(t, c, envOpts{})
			f := e.takeLease(t)
			if r := e.do(t, http.MethodPost, cpRoute, fallbackBody(core.DeploymentHeartbeatUID, "")); r.status != http.StatusCreated {
				t.Fatalf("(8) create the unmanaged row: %d %s", r.status, r.raw)
			}
			spec := &contacts.HeartbeatSpec{URL: hbURL}
			for _, phase := range []string{"live", "deleted"} {
				row := e.managedRow(t)
				st, reason, err := e.provision(t, f, spec)
				if err != nil || st != core.DeploymentConflict || reason != "uid_taken" || e.managedRow(t) != row {
					t.Errorf("(8) %s: %v %q %v, row changed %v; want conflict uid_taken, untouched", phase, st, reason, err, e.managedRow(t) != row)
				}
				if phase == "live" {
					if d := e.do(t, http.MethodDelete, cpRoute+"/"+core.DeploymentHeartbeatUID, "", "If-Match", `"1"`); d.status != http.StatusNoContent {
						t.Fatalf("(8) delete: %d %s", d.status, d.raw)
					}
				}
			}
		})
		t.Run(c.Name+"/heartbeat taken", func(t *testing.T) {
			// (9) a user's heartbeat point.
			e := newEnv(t, c, envOpts{})
			f := e.takeLease(t)
			if r := e.do(t, http.MethodPost, cpRoute, fallbackBody("mine", `,"isHeartbeat":true`)); r.status != http.StatusCreated {
				t.Fatalf("(9) create the user's heartbeat point: %d %s", r.status, r.raw)
			}
			st, reason, err := e.provision(t, f, &contacts.HeartbeatSpec{URL: hbURL})
			if err != nil || st != core.DeploymentConflict || reason != "heartbeat_taken" || e.managedRow(t) != "" {
				t.Errorf("(9) %v %q %v; want conflict heartbeat_taken and no point", st, reason, err)
			}
		})
	}
}

// TestProvisionHeartbeatAfterKEKLoss (#603): the managed point's values come from the configuration,
// so once recover has retired the lost KEK's data key the next pass seals them again by itself.
func TestProvisionHeartbeatAfterKEKLoss(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			f := e.takeLease(t)
			spec := &contacts.HeartbeatSpec{URL: hbURL, Token: hbToken}
			if _, _, err := e.provision(t, f, spec); err != nil {
				t.Fatal(err)
			}
			lost := e.ring.CurrentID()
			e.ring = newKeyring(t)
			e.sec = secrets.New(e.db, e.ring, e.logger)
			e.svc = contacts.New(e.svcDB, secrets.New(e.svcDB, e.ring, e.logger), e.logger, true, nil)
			if st, reason, err := e.provision(t, f, spec); st != core.DeploymentPending || reason != contacts.ReasonKEK || !errors.Is(err, secrets.ErrKEKUnavailable) {
				t.Fatalf("after the loss: %v %q %v, want pending (kek)", st, reason, err)
			}
			maint, err := store.Open(itestCtx(t), e.tdb.MaintURL, 2)
			if err != nil {
				t.Fatal(err)
			}
			defer maint.Close()
			if _, err := secrets.Recover(itestCtx(t), e.db, maint, e.ring, secrets.RecoverOptions{LostKEK: lost}, core.Actor{Kind: core.ActorSystem}); err != nil {
				t.Fatal(err)
			}
			if st, _, err := e.provision(t, f, spec); err != nil || st != core.DeploymentProvisioned {
				t.Fatalf("after recover: %v %v, want provisioned", st, err)
			}
			if got := e.secretOf(t, core.DeploymentHeartbeatIntegration+".url"); got != hbURL {
				t.Error("the URL was not sealed again")
			}
		})
	}
}
