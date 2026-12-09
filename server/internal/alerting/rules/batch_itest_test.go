//go:build itest

package rules

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:rule-batch (#527 §3.1, §3.2, ALR-090): POST /alerting/rules/batch is all or none and keyed
// as a create is, with its keys in their own table, cross-checked against the create's.

const batchPath = rulesPath + "/batch"

// batchEnvelope is an AlertRuleBatch of specs.
func batchEnvelope(specs ...[]byte) []byte {
	parts := make([]string, len(specs))
	for i, s := range specs {
		parts[i] = `{"spec":` + string(s) + `}`
	}
	return []byte(`{"rules":[` + strings.Join(parts, ",") + `]}`)
}

// postBatch posts specs with key ("" sends none) and returns the answer.
func postBatch(t *testing.T, h http.Handler, key string, specs ...[]byte) resp {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, batchPath, bytes.NewReader(batchEnvelope(specs...)))
	if key != "" {
		req.Header.Set("Idempotency-Key", key)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	out := resp{status: rec.Code, header: rec.Header(), raw: rec.Body.Bytes()}
	if len(out.raw) > 0 {
		_ = json.Unmarshal(out.raw, &out.body)
	}
	return out
}

// batchUIDs are the uids of a batch answer's rules, in order.
func batchUIDs(r resp) []string {
	xs, _ := r.body["rules"].([]any)
	var out []string
	for _, x := range xs {
		m, _ := x.(map[string]any)
		s, _ := m["uid"].(string)
		out = append(out, s)
	}
	return out
}

func titled(t *testing.T, title string) []byte {
	t.Helper()
	return specMap(t, func(m map[string]any) { m["title"] = title })
}

func TestBatchCreateAllOrNone(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			noValue := specMap(t, func(m map[string]any) {
				m["condition"] = map[string]any{"type": "threshold", "ref": "C", "op": "above"}
			})
			before := e.counts(t)
			r := postBatch(t, h, "k-all-or-none", titled(t, "one"), titled(t, "two"), noValue)
			if r.status != http.StatusBadRequest || !slices.Equal(fieldsOf(r), []string{"/rules/2/spec/condition/value rule.condition.value.required"}) {
				t.Fatalf("invalid batch: %d %s", r.status, r.raw)
			}
			if after := e.counts(t); after != before {
				t.Fatalf("rows %v after a refused batch, want %v", after, before)
			}

			buid := e.boardAt(t, e.org, 2)
			l1 := linkedSpec(t, buid, "sha256:"+strings.Repeat("ab", 32))
			var m map[string]any
			if err := json.Unmarshal(l1, &m); err != nil {
				t.Fatal(err)
			}
			m["title"] = "second"
			l2, _ := json.Marshal(m)
			r = postBatch(t, h, "k-linked", l1, l2)
			if r.status != http.StatusCreated {
				t.Fatalf("linked batch: %d %s", r.status, r.raw)
			}
			uids := batchUIDs(r)
			if len(uids) != 2 || uids[0] == "" || uids[1] == "" || uids[0] == uids[1] {
				t.Fatalf("uids %v, want two", uids)
			}
			rules, _ := r.body["rules"].([]any)
			for i, want := range []string{"Checkout 5xx ratio", "second"} {
				rm, _ := rules[i].(map[string]any)
				if rm["title"] != want || rm["version"] != float64(1) {
					t.Fatalf("rule %d: %v %v, want %q v1", i, rm["title"], rm["version"], want)
				}
			}
			if n := storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM alert_rule_links"); n != 2 {
				t.Fatalf("%d link rows, want 2", n)
			}
			if n := e.createAudits(t); n != 2 {
				t.Fatalf("%d create audit events, want 2", n)
			}
			// Org B sees none of them.
			orgB := e.newOrg(t, "org-b")
			if rb := do(t, handler(e.svc, orgB), http.MethodGet, rulesPath, nil, ""); rb.status != http.StatusOK || len(rb.body["items"].([]any)) != 0 {
				t.Fatalf("org B list: %d %s", rb.status, rb.raw)
			}

			// An unknown tenant, found in the transaction, refuses the whole batch.
			nope := specMap(t, func(m map[string]any) { m["tenant"] = "nope" })
			before = e.counts(t)
			r = postBatch(t, h, "", titled(t, "fine"), nope)
			if r.status != http.StatusBadRequest || !slices.Equal(fieldsOf(r), []string{"/rules/1/spec/tenant rule.tenant.unknown"}) {
				t.Fatalf("unknown tenant: %d %s", r.status, r.raw)
			}
			if after := e.counts(t); after != before {
				t.Fatalf("rows %v after a refused batch, want %v", after, before)
			}
		})
	}
}

// A batch whose COMMIT is held: its retry with the same key waits, then replays the answer.
func TestBatchDelayedCommitThenRetry(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			var held atomic.Bool
			e.svc.beforeCommit = func(context.Context) {
				if held.CompareAndSwap(false, true) {
					time.Sleep(500 * time.Millisecond)
				}
			}
			h := handler(e.svc, e.org)
			a, b := titled(t, "a"), titled(t, "b")
			var first, retry resp
			var wg sync.WaitGroup
			wg.Add(2)
			go func() { defer wg.Done(); first = postBatch(t, h, "k-held", a, b) }()
			go func() {
				defer wg.Done()
				time.Sleep(100 * time.Millisecond)
				retry = postBatch(t, h, "k-held", a, b)
			}()
			wg.Wait()
			if first.status != http.StatusCreated || first.header.Get("Idempotent-Replayed") != "" {
				t.Fatalf("first: %d %v %s", first.status, first.header, first.raw)
			}
			if retry.status != http.StatusCreated || retry.header.Get("Idempotent-Replayed") != "true" || !bytes.Equal(retry.raw, first.raw) {
				t.Fatalf("retry: %d %v %s, want the first answer %s", retry.status, retry.header, retry.raw, first.raw)
			}
			if n := e.liveRules(t, uuid.UUID(e.org)); n != 2 {
				t.Fatalf("%d rules, want 2", n)
			}
		})
	}
}

// Another author's rule of the same title never answers this author's batch.
func TestBatchRetryWithConcurrentSameTitle(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		for _, arrived := range []bool{true, false} {
			name := c.Name + "/first-lost"
			if arrived {
				name = c.Name + "/committed"
			}
			t.Run(name, func(t *testing.T) {
				e := newEnv(t, c)
				h := handler(e.svc, e.org)
				spec := titled(t, "Shared title")
				other := uidOf(create(t, h, spec))
				var first resp
				if arrived {
					first = postBatch(t, h, "k-a", spec)
					if first.status != http.StatusCreated {
						t.Fatalf("first: %d %s", first.status, first.raw)
					}
				}
				r := postBatch(t, h, "k-a", spec)
				if r.status != http.StatusCreated || slices.Contains(batchUIDs(r), other) || len(batchUIDs(r)) != 1 {
					t.Fatalf("retry: %d %s, want 201 with A's own rule", r.status, r.raw)
				}
				if arrived && (r.header.Get("Idempotent-Replayed") != "true" || !bytes.Equal(r.raw, first.raw)) {
					t.Fatalf("retry %v %s, want the replay of %s", r.header, r.raw, first.raw)
				}
				if !arrived && r.header.Get("Idempotent-Replayed") != "" {
					t.Fatalf("a first arrival marked replayed")
				}
				if n := storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM alert_rules WHERE title = 'Shared title'"); n != 2 {
					t.Fatalf("%d rules of the title, want 2", n)
				}
			})
		}
	}
}

// denyRead refuses alert.rule.read on the rule uid; it allows everything else.
type denyRead struct {
	authz.Local
	uid string
}

func (d denyRead) RuleAllowed(ctx context.Context, rc *core.RequestCtx, p core.Permission, r core.RuleAuthzRef) (bool, error) {
	if p == core.PermRuleRead && r.UID == d.uid {
		return false, nil
	}
	return d.Local.RuleAllowed(ctx, rc, p, r)
}

func TestBatchKeyReuse(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			x, y := titled(t, "x"), titled(t, "y")
			reused := func(what string, r resp) {
				t.Helper()
				ebody, _ := r.body["error"].(map[string]any)
				hint, _ := ebody["hint"].(map[string]any)
				if r.status != http.StatusUnprocessableEntity || hint["reason"] != "idempotency_key_reused" || r.body["rules"] != nil {
					t.Fatalf("%s: %d %s, want 422 idempotency_key_reused", what, r.status, r.raw)
				}
			}
			first := postBatch(t, h, "k-1", x)
			if first.status != http.StatusCreated {
				t.Fatalf("first: %d %s", first.status, first.raw)
			}
			before := e.counts(t)
			reused("another batch", postBatch(t, h, "k-1", y))
			if after := e.counts(t); after != before {
				t.Fatalf("rows %v after a reused key, want %v", after, before)
			}
			// A key live on a single create refuses a batch, and the other way round.
			if r := createKeyed(t, h, x, "k-create"); r.status != http.StatusCreated {
				t.Fatalf("keyed create: %d %s", r.status, r.raw)
			}
			before = e.counts(t)
			reused("batch on a create key", postBatch(t, h, "k-create", x))
			reused("create on a batch key", createKeyed(t, h, x, "k-1"))
			if after := e.counts(t); after != before {
				t.Fatalf("rows %v after the refusals, want %v", after, before)
			}
			if n := storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM alert_rule_batch_idempotency WHERE idem_key = 'k-create'"); n != 0 {
				t.Fatalf("%d batch rows of the create's key, want 0", n)
			}
			// The same batch again, but one of its rules is unreadable: forbidden, nothing written.
			two := postBatch(t, h, "k-2", x, y)
			if two.status != http.StatusCreated {
				t.Fatalf("two: %d %s", two.status, two.raw)
			}
			before = e.counts(t)
			deny := NewWith(e.app, nil, Options{Authz: denyRead{uid: batchUIDs(two)[1]}})
			_, err := deny.CreateRules(itestCtx(t), e.rc(e.org), []json.RawMessage{x, y}, "k-2",
				func([]core.AlertRule) ([]byte, error) { return []byte("{}"), nil })
			if !errors.Is(err, core.ErrIdempotencyReplayForbidden) {
				t.Fatalf("unreadable replay: %v, want ErrIdempotencyReplayForbidden", err)
			}
			if after := e.counts(t); after != before {
				t.Fatalf("rows %v after a refused replay, want %v", after, before)
			}
		})
	}
}
