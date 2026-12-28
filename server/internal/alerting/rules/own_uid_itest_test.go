//go:build itest

package rules

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// withUID is a create's body with a uid.
func withUID(uid string, spec []byte) []byte {
	return append(append([]byte(`{"uid":"`+uid+`","spec":`), spec...), '}')
}

// itest:own-uid-rule: a rule under the caller's uid; a second create of it; and the uid of a deleted rule, which brings that rule back as its
// next version, live or paused as asked.
func TestOwnUIDRule(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			post := func(query, uid, title string, headers ...string) resp {
				t.Helper()
				req := httptest.NewRequest(http.MethodPost, rulesPath+query, bytes.NewReader(withUID(uid, ruleSpec(t, title, "a", "up", "threshold", "SEV2", nil))))
				for i := 0; i < len(headers); i += 2 {
					req.Header.Set(headers[i], headers[i+1])
				}
				rec := httptest.NewRecorder()
				h.ServeHTTP(rec, req)
				out := resp{status: rec.Code, header: rec.Header(), raw: rec.Body.Bytes()}
				_ = json.Unmarshal(out.raw, &out.body)
				return out
			}
			row := func() string {
				return storetest.QueryString(t, e.db.SuperURL, `SELECT r.head_version || ' ' || r.etag || ' ' || r.paused || ' ' || (r.deleted_at IS NOT NULL) || ' ' || r.eval_epoch || ' ' || f.uid
					|| ' ' || (SELECT count(*) FROM rule_pause_spans s WHERE s.rule_id = r.id AND s.resumed_at IS NULL)
					FROM alert_rules r JOIN folders f ON f.id = r.folder_id WHERE r.uid = 'lag'`)
			}
			remove := func(etag string) {
				t.Helper()
				if r := do(t, h, http.MethodDelete, rulesPath+"/lag", nil, etag); r.status != http.StatusNoContent {
					t.Fatalf("delete: %d %s", r.status, r.raw)
				}
			}
			for uid, key := range map[string]string{"Lag": "rule.uid.invalid", "": "rule.uid.invalid", strings.Repeat("a", 41): "rule.uid.invalid", "export": "rule.uid.reserved"} {
				if r := post("", uid, "L"); r.status != http.StatusBadRequest || !slices.Equal(fieldsOf(r), []string{"/uid " + key}) {
					t.Errorf("uid %q: %d %s", uid, r.status, r.raw)
				}
			}
			r := post("", "lag", "Lag")
			if r.status != http.StatusCreated || uidOf(r) != "lag" || r.header.Get("Location") != rulesPath+"/lag" || row() != "1 1 false false 0 root 0" {
				t.Fatalf("create: %d %s; %s", r.status, r.raw, row())
			}
			for _, title := range []string{"Lag", "Other"} {
				if r := post("", "lag", title); r.status != http.StatusConflict || !strings.Contains(string(r.raw), `"hint":{"reason":"uid_taken","uid":"lag"}`) {
					t.Errorf("a second create: %d %s", r.status, r.raw)
				}
			}
			id := e.ruleID(t, "lag")

			remove(`"1"`)
			if r = post("", "lag", "Lag again"); r.status != http.StatusCreated || r.header.Get("ETag") != `"3"` || r.body["version"] != float64(2) || r.body["title"] != "Lag again" {
				t.Errorf("the uid of a deleted rule: %d %s", r.status, r.raw)
			}
			if got := row(); got != "2 3 false false 1 root 0" || e.ruleID(t, "lag") != id {
				t.Errorf("live again: %s, the same rule %v", got, e.ruleID(t, "lag") == id)
			}
			// A folder it was filed in doesn't stay with it.
			f, err := e.boards.CreateFolder(itestCtx(t), e.rc(e.org), "Kafka", core.RootFolder)
			if err != nil {
				t.Fatal(err)
			}
			storetest.Exec(t, e.db.SuperURL, "UPDATE alert_rules SET folder_id = (SELECT id FROM folders WHERE uid = $1)", f.UID)
			remove(`"3"`)
			if r = post("?paused=true", "lag", "Lag"); r.status != http.StatusCreated || r.body["paused"] != true || row() != "3 5 true false 2 root 1" {
				t.Errorf("paused again: %d %s; %s", r.status, r.raw, row())
			}
			if got := storetest.QueryString(t, e.db.SuperURL, "SELECT string_agg(action, ' ' ORDER BY at, id) FROM audit_events WHERE resource_id = 'lag'"); got != "alert_rule.create alert_rule.delete alert_rule.restore alert_rule.delete alert_rule.restore" {
				t.Errorf("audit: %s", got)
			}

			// An Idempotency-Key works for a rule that comes back too, and holds the uid.
			remove(`"5"`)
			key := []string{"Idempotency-Key", "k-1"}
			a, b := post("", "lag", "Keyed", key...), post("", "lag", "Keyed", key...)
			if a.status != http.StatusCreated || b.status != http.StatusCreated || b.header.Get("Idempotent-Replayed") != "true" || !bytes.Equal(a.raw, b.raw) {
				t.Errorf("keyed: %d %s, then %d %s", a.status, a.raw, b.status, b.raw)
			}
			if r := post("", "lag-2", "Keyed", key...); r.status != http.StatusUnprocessableEntity {
				t.Errorf("the key with another uid: %d %s", r.status, r.raw)
			}
		})
	}
}

// A uid of a rule that the caller may not read is taken, live or deleted, and they hear no more; of one they may read but not change, the
// deleted rule doesn't come back.
func TestOwnUIDRuleOutOfSight(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx, rc := itestCtx(t), e.rc(e.org)
			for _, uid := range []string{"live", "gone"} {
				if _, err := e.svc.CreateRuleKeyed(ctx, rc, ruleSpec(t, "B", "b", "up", "threshold", "SEV2", nil), "", nil, core.RuleCreateOptions{UID: uid}); err != nil {
					t.Fatal(err)
				}
			}
			if err := e.svc.DeleteRule(ctx, rc, "gone", 1); err != nil {
				t.Fatal(err)
			}
			before := e.importWrites(t)
			a := &testAuthz{t: t, superURL: e.db.SuperURL, readTeams: map[string]bool{"a": true}}
			svc := NewWith(e.app, nil, Options{Authz: a})
			create := func(uid string) error {
				_, err := svc.CreateRuleKeyed(ctx, rc, ruleSpec(t, "Mine", "a", "up", "threshold", "SEV2", nil), "", nil, core.RuleCreateOptions{UID: uid})
				return err
			}
			for _, uid := range []string{"live", "gone"} {
				var ue *core.UIDTakenError
				if err := create(uid); !errors.As(err, &ue) || ue.UID != "" {
					t.Errorf("%s: %v, want taken and no uid", uid, err)
				}
			}
			a.set(func(a *testAuthz) { a.readTeams = nil; a.noWrite = map[string]bool{"b": true} })
			var fe *core.ForbiddenError
			if err := create("gone"); !errors.As(err, &fe) {
				t.Errorf("a deleted rule of a team they can't write to: %v, want forbidden", err)
			}
			if after := e.importWrites(t); after != before {
				t.Errorf("the refusals wrote %s, want %s", after, before)
			}
		})
	}
}

// Of creates at once one gets the uid.
func TestOwnUIDRuleRace(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx, rc := itestCtx(t), e.rc(e.org)
			for round := range 4 {
				errs := make([]error, 4)
				var wg sync.WaitGroup
				for i := range errs {
					wg.Go(func() {
						_, errs[i] = e.svc.CreateRuleKeyed(ctx, rc, ruleSpec(t, "R", "a", "up", "threshold", "SEV2", nil), "", nil, core.RuleCreateOptions{UID: "x"})
					})
				}
				wg.Wait()
				made := 0
				for _, err := range errs {
					var ue *core.UIDTakenError
					switch {
					case err == nil:
						made++
					case !errors.As(err, &ue) || ue.UID != "x":
						t.Errorf("round %d: %v", round, err)
					}
				}
				if made != 1 {
					t.Fatalf("round %d: %d creates went through", round, made)
				}
				if err := e.svc.DeleteRule(ctx, rc, "x", int64(2*round+1)); err != nil {
					t.Fatal(err)
				}
			}
		})
	}
}

// The row of the deleted rule is in somebody else's hands: the create says to try again.
func TestOwnUIDRuleBusy(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx, rc := itestCtx(t), e.rc(e.org)
			h := handler(e.svc, e.org)
			spec := ruleSpec(t, "R", "a", "up", "threshold", "SEV2", nil)
			if _, err := e.svc.CreateRuleKeyed(ctx, rc, spec, "", nil, core.RuleCreateOptions{UID: "x"}); err != nil {
				t.Fatal(err)
			}
			if err := e.svc.DeleteRule(ctx, rc, "x", 1); err != nil {
				t.Fatal(err)
			}
			free := storetest.InTx(t, e.db.SuperURL, "UPDATE alert_rules SET title = title WHERE uid = 'x'")
			if r := do(t, h, http.MethodPost, rulesPath, withUID("x", spec), ""); r.status != http.StatusConflict || !strings.Contains(string(r.raw), `"reason":"uid_busy"`) || !strings.Contains(string(r.raw), "try again") {
				t.Errorf("while it is held: %d %s", r.status, r.raw)
			}
			free()
			if r := do(t, h, http.MethodPost, rulesPath, withUID("x", spec), ""); r.status != http.StatusCreated {
				t.Errorf("afterwards: %d %s", r.status, r.raw)
			}
		})
	}
}
