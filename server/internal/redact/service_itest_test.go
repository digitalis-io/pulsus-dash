//go:build itest

package redact_test

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:redaction-policy-store (plan #604 §5).

func itestCtx(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	t.Cleanup(cancel)
	return ctx
}

type env struct {
	db  *storetest.TestDB
	app *store.Db
	svc *redact.Service
	org core.OrgID
}

func newEnv(t *testing.T, c storetest.Cluster) *env {
	t.Helper()
	db := storetest.NewDB(t, c)
	seed := func() (core.BootstrapSeed, error) {
		return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
			Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
	}
	if _, err := store.Migrate(itestCtx(t), db.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	d, err := store.Open(itestCtx(t), db.AppURL, 8)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(d.Close)
	st, err := d.InstallState(itestCtx(t))
	if err != nil {
		t.Fatal(err)
	}
	return &env{db: db, app: d, svc: redact.NewService(d, nil), org: st.BootstrapOrg}
}

func (e *env) rc() *core.RequestCtx {
	return &core.RequestCtx{Org: e.org, Actor: core.LocalActor(), RequestID: "itest-redaction", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
}

// auditEvent is one stored audit row of the organisation, in chain order.
type auditEvent struct {
	ev         core.AuditEvent
	prev, hash []byte
}

func (e *env) audit(t *testing.T) []auditEvent {
	t.Helper()
	rows := storetest.QueryRows(t, e.db.SuperURL, `SELECT id::text, to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
		actor_kind, coalesce(actor_id::text, 'NULL'), action, resource_kind, resource_id, coalesce(request_id, 'NULL'),
		coalesce(diff::text, 'NULL'), coalesce(encode(prev_hash, 'hex'), 'NULL'), encode(hash, 'hex')
		FROM audit_events WHERE org_id = $1 AND resource_kind = 'redaction_policy' ORDER BY at, id`, uuid.UUID(e.org))
	out := make([]auditEvent, 0, len(rows))
	for _, r := range rows {
		at, err := time.Parse("2006-01-02T15:04:05.000000Z", r[1])
		if err != nil {
			t.Fatal(err)
		}
		ev := core.AuditEvent{ID: uuid.MustParse(r[0]), At: at, Actor: core.Actor{Kind: core.ActorKind(r[2])}, Action: r[4],
			ResourceKind: r[5], ResourceID: r[6]}
		if r[3] != "NULL" {
			ev.Actor.ID = uuid.MustParse(r[3])
		}
		if r[7] != "NULL" {
			ev.RequestID = r[7]
		}
		if r[8] != "NULL" {
			ev.Diff = []byte(r[8])
		}
		a := auditEvent{ev: ev}
		if r[9] != "NULL" {
			a.prev, _ = hex.DecodeString(r[9])
		}
		a.hash, _ = hex.DecodeString(r[10])
		out = append(out, a)
	}
	return out
}

const (
	docV1 = `{"schemaVersion":1,"protectedKeys":["customer_id"],"rules":[{"name":"customer-ref","match":"value","pattern":"CUST-[0-9]{6}"}]}`
	docV2 = `{"schemaVersion":1,"detectors":{"ip":true},"protectedKeys":["tenant_ref"],` +
		`"rules":[{"name":"customer-ref","match":"value","pattern":"CUST-[0-9]{8}"},{"name":"internal-hdr","match":"key","pattern":"^x-internal-"}]}`
)

// TestRedactionSaveAudit (T11-017): a create and an update each append one audited event with
// the §3.7 diff; an unchanged document writes nothing; a stale If-Match is a conflict; the chain
// verifies.
func TestRedactionSaveAudit(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			ctx := itestCtx(t)
			v, err := e.svc.Get(ctx, e.rc())
			if err != nil || v.Version != 0 || !reflect.DeepEqual(v.Doc, redact.DefaultDoc()) || v.UpdatedAt != nil {
				t.Fatalf("Get without a row = %+v, %v; want version 0 and the default document", v, err)
			}
			r1, err := e.svc.Save(ctx, e.rc(), 0, []byte(docV1))
			if err != nil || !r1.Changed || r1.View.Version != 1 || r1.View.UpdatedBy == nil || *r1.View.UpdatedBy != core.LocalActor() {
				t.Fatalf("save 1 = %+v, %v; want v1 by the local principal", r1, err)
			}
			r2, err := e.svc.Save(ctx, e.rc(), 1, []byte(docV1))
			if err != nil || r2.Changed || r2.View.Version != 1 {
				t.Fatalf("save 2 (same) = %+v, %v; want unchanged v1", r2, err)
			}
			if n := len(e.audit(t)); n != 1 {
				t.Fatalf("%d audit events after an unchanged save, want 1", n)
			}
			r3, err := e.svc.Save(ctx, e.rc(), 1, []byte(docV2))
			if err != nil || !r3.Changed || r3.View.Version != 2 {
				t.Fatalf("save 3 = %+v, %v; want v2", r3, err)
			}
			_, err = e.svc.Save(ctx, e.rc(), 1, []byte(docV1))
			var ce *redact.ConflictError
			if !errors.As(err, &ce) || ce.Current.Version != 2 {
				t.Fatalf("save at stale 1 = %v; want a ConflictError with current version 2", err)
			}
			_, err = e.svc.Save(ctx, e.rc(), 2, []byte(`{"schemaVersion":1,"rules":[{"name":"a","match":"value","pattern":"a*"}]}`))
			var ve *redact.ValidationError
			if !errors.As(err, &ve) {
				t.Errorf("invalid document: %v, want a ValidationError", err)
			}
			evs := e.audit(t)
			if len(evs) != 2 || evs[0].ev.Action != "redaction_policy.create" || evs[1].ev.Action != "redaction_policy.update" {
				t.Fatalf("audit %+v, want create then update", evs)
			}
			for i, a := range evs {
				if a.ev.ResourceID != e.org.String() || a.ev.Actor != core.LocalActor() || a.ev.RequestID != "itest-redaction" {
					t.Errorf("event %d = %+v", i, a.ev)
				}
				var prev []byte
				if i > 0 {
					prev = evs[i-1].hash
				}
				h, err := store.AuditHash(prev, e.org, a.ev)
				if err != nil {
					t.Fatal(err)
				}
				if hex.EncodeToString(h[:]) != hex.EncodeToString(a.hash) {
					t.Errorf("event %d hash %x, recomputed %x", i, a.hash, h)
				}
			}
			var diff map[string]any
			if err := json.Unmarshal(evs[1].ev.Diff, &diff); err != nil {
				t.Fatal(err)
			}
			want := map[string]any{"from": 1.0, "to": 2.0,
				"protectedKeys": map[string]any{"added": []any{"tenant_ref"}, "removed": []any{"customer_id"}},
				"rules":         map[string]any{"added": []any{"internal-hdr"}, "removed": []any{}, "changed": []any{"customer-ref"}, "reordered": []any{}},
				"detectors":     map[string]any{"ip": []any{false, true}}}
			if !reflect.DeepEqual(diff, want) {
				t.Errorf("update diff %s, want %v", evs[1].ev.Diff, want)
			}
			if err := json.Unmarshal(evs[0].ev.Diff, &diff); err != nil || diff["from"] != 0.0 || diff["to"] != 1.0 {
				t.Errorf("create diff %s, want from 0 to 1", evs[0].ev.Diff)
			}
			// The test route's saved policy is v2; a draft is used instead when given.
			out, err := e.svc.Test(ctx, e.rc(), nil, []redact.KV{{Key: "note", Value: "CUST-12345678"}, {Key: "", Value: "10.0.0.1"}})
			if err != nil || len(out) != 2 || out[0].Value != "[redacted-customer-ref]" || out[1].Value != "[redacted-ip]" {
				t.Errorf("Test(saved) = %+v, %v", out, err)
			}
			out, err = e.svc.Test(ctx, e.rc(), []byte(docV1), []redact.KV{{Key: "", Value: "10.0.0.1"}})
			if err != nil || len(out) != 1 || out[0].Value != "10.0.0.1" {
				t.Errorf("Test(draft) = %+v, %v", out, err)
			}
		})
	}
}

// TestRedactionSaveConcurrent (T11-005): two first saves race; one creates v1, the other
// conflicts, and one audit event is written.
func TestRedactionSaveConcurrent(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			var wg sync.WaitGroup
			errs := make([]error, 2)
			res := make([]redact.SaveResult, 2)
			for i := range 2 {
				wg.Add(1)
				go func() {
					defer wg.Done()
					res[i], errs[i] = e.svc.Save(itestCtx(t), e.rc(), 0, []byte(docV1))
				}()
			}
			wg.Wait()
			ok, conflicts := 0, 0
			for i := range 2 {
				var ce *redact.ConflictError
				switch {
				case errs[i] == nil && res[i].View.Version == 1:
					ok++
				case errors.As(errs[i], &ce) && ce.Current.Version == 1:
					conflicts++
				default:
					t.Errorf("save %d = %+v, %v", i, res[i], errs[i])
				}
			}
			if ok != 1 || conflicts != 1 {
				t.Errorf("%d saved, %d conflicts; want 1 and 1", ok, conflicts)
			}
			if n := len(e.audit(t)); n != 1 {
				t.Errorf("%d audit events, want 1", n)
			}
		})
	}
}

// policyFor loads org's policy as a render would, in an organisation-bound transaction.
func (e *env) policyFor(t *testing.T, l redact.Loader) (redact.Policy, error) {
	t.Helper()
	var p redact.Policy
	var perr error
	err := e.app.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
		p, perr = l.PolicyFor(ctx, e.org, tx)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return p, perr
}

// TestRedactionRepairUnusable (review r1 #2): a PUT of the document GET shows for an unusable
// stored row is a change, not a no-op: the version moves, an audit event is written, and
// rendering works again.
func TestRedactionRepairUnusable(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			ctx := itestCtx(t)
			if _, err := e.svc.Save(ctx, e.rc(), 0, []byte(docV1)); err != nil {
				t.Fatal(err)
			}
			storetest.Exec(t, e.db.SuperURL, `UPDATE redaction_policies SET doc = doc || '{"extra":1}', version = 2 WHERE org_id = $1`, uuid.UUID(e.org))
			l, err := redact.NewLoader(redact.LoaderOptions{})
			if err != nil {
				t.Fatal(err)
			}
			if _, err := e.policyFor(t, l); !errors.Is(err, redact.ErrPolicy) {
				t.Fatalf("PolicyFor of the unusable row = %v, want ErrPolicy", err)
			}
			v, err := e.svc.Get(ctx, e.rc())
			if err != nil || v.Version != 2 {
				t.Fatalf("Get = %+v, %v", v, err)
			}
			shown, _ := json.Marshal(v.Doc)
			res, err := e.svc.Save(ctx, e.rc(), 2, shown)
			if err != nil || !res.Changed || res.View.Version != 3 {
				t.Fatalf("repair = %+v, %v; want a change to v3", res, err)
			}
			if evs := e.audit(t); len(evs) != 2 || evs[1].ev.Action != "redaction_policy.update" {
				t.Errorf("audit %+v, want create then the repair's update", evs)
			}
			p, err := e.policyFor(t, l)
			if err != nil {
				t.Fatalf("PolicyFor after the repair: %v", err)
			}
			if out, _ := p.Apply("customer_id", "C-1"); out != "[redacted]" {
				t.Errorf("repaired policy masks customer_id as %q", out)
			}
		})
	}
}

// sizedDoc is a valid document whose canonical form is exactly n bytes: the key length is
// lowered until the last rule's pattern can fill the rest.
func sizedDoc(t *testing.T, n int) []byte {
	t.Helper()
	for keyLen := 122; keyLen > 0; keyLen-- {
		d := redact.DefaultDoc()
		for i := range 256 {
			d.ProtectedKeys = append(d.ProtectedKeys, fmt.Sprintf("k%03d_%s", i, strings.Repeat("x", keyLen)))
		}
		for i := range 63 {
			d.Rules = append(d.Rules, redact.Rule{Name: fmt.Sprintf("r%d", i), Match: "value", Pattern: strings.Repeat("q", 500)})
		}
		fill := n - len(d.Canonical()) - len(`,{"name":"fill","match":"value","pattern":""}`)
		if fill >= 1 && fill <= 512 {
			d.Rules = append(d.Rules, redact.Rule{Name: "fill", Match: "value", Pattern: strings.Repeat("z", fill)})
			return d.Canonical()
		}
	}
	t.Fatal("no fixture fits")
	return nil
}

// TestRedactionSaveSizes (review r1 #6): a document at the limit is stored although jsonb's text
// of it is longer; one whose canonical form is over the limit is refused as too large, not by
// the database.
func TestRedactionSaveSizes(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			ctx := itestCtx(t)
			at := sizedDoc(t, redact.MaxDocBytes)
			if len(at) != redact.MaxDocBytes {
				t.Fatalf("fixture %d bytes", len(at))
			}
			if _, err := e.svc.Save(ctx, e.rc(), 0, at); err != nil {
				t.Fatalf("save at the limit: %v", err)
			}
			if n := storetest.QueryInt(t, e.db.SuperURL, "SELECT octet_length(doc::text) FROM redaction_policies WHERE org_id = $1", uuid.UUID(e.org)); n <= redact.MaxDocBytes {
				t.Errorf("jsonb text %d bytes; the fixture must exceed the request limit when stored", n)
			}
			// The policy saved at the limit loads and applies (review r2 R1-6) ...
			l, err := redact.NewLoader(redact.LoaderOptions{})
			if err != nil {
				t.Fatal(err)
			}
			p, err := e.policyFor(t, l)
			if err != nil {
				t.Fatalf("PolicyFor of the boundary policy: %v", err)
			}
			if out, _ := p.Apply("k000_"+strings.Repeat("x", 1), "v"); out != "v" {
				t.Errorf("unprotected key masked: %q", out)
			}
			// ... the saved-policy test route runs it ...
			kv, err := e.svc.Test(ctx, e.rc(), nil, []redact.KV{{Key: "", Value: "zzz q " + strings.Repeat("q", 500)}})
			if err != nil || len(kv) != 1 || !strings.Contains(kv[0].Value, "[redacted-r0]") {
				t.Errorf("saved /test = %+v, %v", kv, err)
			}
			// ... and an identical PUT is a no-op.
			if res, err := e.svc.Save(ctx, e.rc(), 1, at); err != nil || res.Changed || res.View.Version != 1 {
				t.Errorf("identical PUT = %+v, %v; want unchanged v1", res, err)
			}
			var d redact.Doc
			if err := json.Unmarshal(at, &d); err != nil {
				t.Fatal(err)
			}
			// The request leaves the default detectors out (38 bytes the canonical form adds) and
			// lengthens one key to 128 (by 1 to 38): under the limit as sent, over it as stored.
			keys := append(d.ProtectedKeys[:255:255], "k255_"+strings.Repeat("y", 123))
			if grow := 128 - len(d.ProtectedKeys[255]); grow < 1 || grow > 38 {
				t.Fatalf("fixture key %d bytes: the request must grow by 1 to 38", len(d.ProtectedKeys[255]))
			}
			raw, _ := json.Marshal(struct {
				SchemaVersion int64         `json:"schemaVersion"`
				Keys          []string      `json:"protectedKeys"`
				Rules         []redact.Rule `json:"rules"`
			}{1, keys, d.Rules})
			_, err = e.svc.Save(ctx, e.rc(), 1, raw)
			var ve *redact.ValidationError
			if len(raw) > redact.MaxDocBytes || !errors.As(err, &ve) || !ve.TooLarge() {
				t.Errorf("request of %d bytes: %v, want redaction.size.exceeded from validation", len(raw), err)
			}
		})
	}
}

// TestRedactionRepairKeepsDefaults (review r2 New 1): the repair view of an unusable row that
// omits the detectors shows their defaults, so a PUT of it keeps phone masking on.
func TestRedactionRepairKeepsDefaults(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			ctx := itestCtx(t)
			storetest.Exec(t, e.db.SuperURL, `INSERT INTO redaction_policies (org_id, version, schema_version, doc, updated_at, updated_by_kind)
				VALUES ($1, 1, 1, '{"schemaVersion":1,"extra":1,"protectedKeys":["customer_id"]}', now(), 'local')`, uuid.UUID(e.org))
			v, err := e.svc.Get(ctx, e.rc())
			if err != nil || !v.Doc.Detectors.Phone || v.Doc.Detectors.IP {
				t.Fatalf("Get = %+v, %v; want the default detectors", v, err)
			}
			shown, _ := json.Marshal(v.Doc)
			if res, err := e.svc.Save(ctx, e.rc(), 1, shown); err != nil || !res.Changed || res.View.Version != 2 {
				t.Fatalf("repair = %+v, %v", res, err)
			}
			l, err := redact.NewLoader(redact.LoaderOptions{})
			if err != nil {
				t.Fatal(err)
			}
			p, err := e.policyFor(t, l)
			if err != nil {
				t.Fatal(err)
			}
			if out, _ := p.Apply("", "call +44 20 7946 0958"); out != "call [redacted-phone]" {
				t.Errorf("after the repair %q, want the phone masked", out)
			}
			if out, _ := p.Apply("customer_id", "C-1"); out != "[redacted]" {
				t.Errorf("customer_id → %q", out)
			}
			// A pattern with a NUL is refused by validation, not by the database.
			_, err = e.svc.Save(ctx, e.rc(), 2, []byte(`{"schemaVersion":1,"rules":[{"name":"a","match":"value","pattern":"x\u0000"}]}`))
			var ve *redact.ValidationError
			if !errors.As(err, &ve) || len(ve.Fields) != 1 || ve.Fields[0].Pointer != "/rules/0/pattern" {
				t.Errorf("NUL pattern: %v, want a field error at /rules/0/pattern", err)
			}
		})
	}
}

// TestRedactionRepairExactNames (review r3 New 2): the repair view of a row with a case-variant
// alias reads the exact name only, so a GET → PUT keeps customer_id masked.
func TestRedactionRepairExactNames(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			ctx := itestCtx(t)
			storetest.Exec(t, e.db.SuperURL, `INSERT INTO redaction_policies (org_id, version, schema_version, doc, updated_at, updated_by_kind)
				VALUES ($1, 1, 1, '{"schemaVersion":1,"protectedKeys":["customer_id"],"protectedkeys":[]}', now(), 'local')`, uuid.UUID(e.org))
			v, err := e.svc.Get(ctx, e.rc())
			if err != nil || len(v.Doc.ProtectedKeys) != 1 || v.Doc.ProtectedKeys[0] != "customer_id" {
				t.Fatalf("Get = %+v, %v; want customer_id protected", v, err)
			}
			shown, _ := json.Marshal(v.Doc)
			if res, err := e.svc.Save(ctx, e.rc(), 1, shown); err != nil || !res.Changed || res.View.Version != 2 {
				t.Fatalf("repair = %+v, %v", res, err)
			}
			l, err := redact.NewLoader(redact.LoaderOptions{})
			if err != nil {
				t.Fatal(err)
			}
			p, err := e.policyFor(t, l)
			if err != nil {
				t.Fatal(err)
			}
			if out, _ := p.Apply("customer_id", "C-1"); out != "[redacted]" {
				t.Errorf("after the repair customer_id → %q, want [redacted]", out)
			}
		})
	}
}

// TestRedactionRepairPhoneNull (review r4 New 2): a stored "phone": null is no setting, so a
// GET → PUT repair keeps phone masking on; a stored explicit false stays off.
func TestRedactionRepairPhoneNull(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			ctx := itestCtx(t)
			l, err := redact.NewLoader(redact.LoaderOptions{})
			if err != nil {
				t.Fatal(err)
			}
			repair := func(stored string, version int64) redact.Policy {
				t.Helper()
				storetest.Exec(t, e.db.SuperURL, `INSERT INTO redaction_policies (org_id, version, schema_version, doc, updated_at, updated_by_kind)
					VALUES ($1, $2, 1, $3::jsonb, now(), 'local')
					ON CONFLICT (org_id) DO UPDATE SET doc = EXCLUDED.doc, version = EXCLUDED.version`, uuid.UUID(e.org), version, stored)
				v, err := e.svc.Get(ctx, e.rc())
				if err != nil || v.Version != version {
					t.Fatalf("Get = %+v, %v", v, err)
				}
				shown, _ := json.Marshal(v.Doc)
				if res, err := e.svc.Save(ctx, e.rc(), version, shown); err != nil || !res.Changed {
					t.Fatalf("repair = %+v, %v", res, err)
				}
				p, err := e.policyFor(t, l)
				if err != nil {
					t.Fatal(err)
				}
				return p
			}
			p := repair(`{"schemaVersion":1,"detectors":{"phone":null},"protectedKeys":["customer_id"]}`, 1)
			if out, _ := p.Apply("", "call +44 20 7946 0958"); out != "call [redacted-phone]" {
				t.Errorf("after repairing phone:null %q, want the phone masked", out)
			}
			p = repair(`{"schemaVersion":1,"detectors":{"phone":false},"extra":1}`, 5)
			if out, _ := p.Apply("", "call +44 20 7946 0958"); out != "call +44 20 7946 0958" {
				t.Errorf("after repairing phone:false %q, want it kept off", out)
			}
		})
	}
}
