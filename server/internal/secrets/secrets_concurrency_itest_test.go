//go:build itest

package secrets

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"sort"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// ownerActions returns the secret audit actions about one owner, in chain order.
func (h *harness) ownerActions(t *testing.T, org core.OrgID, owner uuid.UUID) []string {
	t.Helper()
	var out []string
	for _, r := range storetest.QueryRows(t, h.db.SuperURL, `SELECT action FROM audit_events WHERE org_id = $1
		AND action LIKE 'secret.%' AND diff->>'owner_id' = $2 ORDER BY at`, uuid.UUID(org), owner.String()) {
		out = append(out, r[0])
	}
	return out
}

// TestConcurrentFirstSet (T18-019): concurrent first writes in a fresh organisation create one DEK.
func TestConcurrentFirstSet(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			h := newHarness(t, c)
			org := h.newOrg(t)
			owners := make([]uuid.UUID, 8)
			for i := range owners {
				owners[i] = h.newOwner(t, org)
			}
			start := make(chan struct{})
			errs := make(chan error, len(owners))
			for i, o := range owners {
				go func() {
					<-start
					_, err := h.ownerTx(ictx(t), h.s, org, o, map[string]Input{"hook.url": setIn(t, fmt.Sprintf("first-set-value-%04d", i))}, nil, nil)
					errs <- err
				}()
			}
			close(start)
			for range owners {
				if err := <-errs; err != nil {
					t.Errorf("ApplyAll: %v", err)
				}
			}
			if n := storetest.QueryInt(t, h.db.SuperURL, "SELECT count(*) FROM data_keys WHERE org_id = $1", uuid.UUID(org)); n != 1 {
				t.Errorf("%d data keys, want 1 active", n)
			}
			for i, o := range owners {
				ref := storetest.QueryString(t, h.db.SuperURL, "SELECT refs->>'hook.url' FROM secret_test_owners WHERE id = $1", o)
				if got, err := h.reveal(ictx(t), h.s, org, uuid.MustParse(ref), hookOwner(o)); err != nil || got != fmt.Sprintf("first-set-value-%04d", i) {
					t.Errorf("owner %d: %v", i, err)
				}
			}
		})
	}
}

// TestConcurrentFirstWriteSameField (T18-020, T11-017): two first writes to one field serialise;
// the second replaces in place.
func TestConcurrentFirstWriteSameField(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			h := newHarness(t, c)
			const v1, v2 = "same-field-value-one", "same-field-value-two"
			o := h.newOwner(t, h.org)
			applied, release := make(chan struct{}), make(chan struct{})
			type res struct {
				refs map[string]uuid.UUID
				err  error
			}
			r1, r2 := make(chan res, 1), make(chan res, 1)
			go func() {
				refs, err := h.ownerTx(ictx(t), h.s, h.org, o, map[string]Input{"hook.url": setIn(t, v1)}, nil, func() {
					close(applied)
					<-release
				})
				r1 <- res{refs, err}
			}()
			select {
			case <-applied:
			case r := <-r1:
				t.Fatalf("tx1 ended before its commit hook: %v", r.err)
			}
			go func() {
				refs, err := h.ownerTx(ictx(t), h.s, h.org, o, map[string]Input{"hook.url": setIn(t, v2)}, nil, nil)
				r2 <- res{refs, err}
			}()
			select {
			case r := <-r2:
				t.Fatalf("tx2 returned before tx1 committed: %v", r.err)
			case <-time.After(300 * time.Millisecond):
			}
			close(release)
			a, b := <-r1, <-r2
			if a.err != nil || b.err != nil {
				t.Fatalf("tx1 %v, tx2 %v", a.err, b.err)
			}
			if a.refs["hook.url"] == uuid.Nil || a.refs["hook.url"] != b.refs["hook.url"] {
				t.Errorf("refs %v and %v, want one", a.refs, b.refs)
			}
			if got := h.ownerActions(t, h.org, o); !slices.Equal(got, []string{"secret.set", "secret.replace"}) {
				t.Errorf("audit %v, want [secret.set secret.replace]", got)
			}
			if n := storetest.QueryInt(t, h.db.SuperURL, "SELECT count(*) FROM secrets WHERE owner_id = $1", o); n != 1 {
				t.Errorf("%d rows, want 1", n)
			}
			if got, err := h.reveal(ictx(t), h.s, h.org, a.refs["hook.url"], hookOwner(o)); err != nil || got != v2 {
				t.Errorf("GetForUse: %v, want v2", err)
			}

			for round := range 20 {
				o := h.newOwner(t, h.org)
				start := make(chan struct{})
				errs := make(chan error, 2)
				for i := range 2 {
					go func() {
						<-start
						_, err := h.ownerTx(ictx(t), h.s, h.org, o, map[string]Input{"hook.url": setIn(t, fmt.Sprintf("barrier-value-%02d-%d", round, i))}, nil, nil)
						errs <- err
					}()
				}
				close(start)
				for range 2 {
					if err := <-errs; err != nil {
						t.Errorf("round %d: %v", round, err)
					}
				}
				got := h.ownerActions(t, h.org, o)
				sort.Strings(got)
				if !slices.Equal(got, []string{"secret.replace", "secret.set"}) {
					t.Errorf("round %d: audit %v, want one set and one replace", round, got)
				}
			}
		})
	}
}

// TestApplyAllLockOrder (T18-020): owner key, slot keys ascending, then the audit lock; ApplyAll
// after AppendAudit is refused.
func TestApplyAllLockOrder(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			h := newHarness(t, c)
			o := h.newOwner(t, h.org)
			h.apply(t, h.org, o, map[string]Input{"a": setIn(t, "lock-order-value-a1"), "b": setIn(t, "lock-order-value-b1")})
			row := OwnerRow{Table: "contact_points", ID: o}
			slot := func(f string) int64 { return slotKey(h.org, Owner{Table: row.Table, ID: o, Field: f}) }
			want := []string{fmt.Sprint("owner ", ownerKey(h.org, row)), fmt.Sprint("slot ", slot("a")), fmt.Sprint("slot ", slot("b")),
				fmt.Sprint("slot ", slot("c")), "audit 0"}
			var got []string
			var pid int64
			h.s.onLock = func(kind string, key int64) {
				got = append(got, fmt.Sprint(kind, " ", key))
				if kind != "audit" {
					return
				}
				held := storetest.QueryRows(t, h.db.SuperURL, `SELECT ((classid::bigint << 32) | objid::bigint)::text FROM pg_locks
					WHERE locktype = 'advisory' AND granted AND objsubid = 1 AND pid = $1 ORDER BY 1`, pid)
				var keys []int64
				for _, r := range held {
					var k int64
					_, _ = fmt.Sscan(r[0], &k)
					keys = append(keys, k)
				}
				for _, k := range []int64{ownerKey(h.org, row), slot("a"), slot("b"), slot("c")} {
					if !slices.Contains(keys, k) {
						t.Errorf("advisory lock %d not held by tx's pid at the audit step (held %v)", k, keys)
					}
				}
			}
			err := h.pool.Tx(ictx(t), h.org, func(ctx context.Context, tx *store.OrgTx) error {
				var err error
				if pid, err = tx.QueryIntForTest(ctx, "SELECT pg_backend_pid()"); err != nil {
					return err
				}
				if err := tx.ExecForTest(ctx, "SELECT 1 FROM secret_test_owners WHERE id = $1 FOR UPDATE", o); err != nil {
					return err
				}
				_, err = h.s.ApplyAll(ctx, tx, core.LocalActor(), row, map[string]Input{"c": setIn(t, "lock-order-value-c1"), "a": {}, "b": in(t, "null")})
				return err
			})
			if err != nil {
				t.Fatal(err)
			}
			if !slices.Equal(got, want) {
				t.Errorf("lock sequence %v, want %v", got, want)
			}
			h.s.onLock = nil

			rows := storetest.QueryInt(t, h.db.SuperURL, "SELECT count(*) FROM secrets")
			err = h.pool.Tx(ictx(t), h.org, func(ctx context.Context, tx *store.OrgTx) error {
				id, _ := core.NewID()
				if _, err := tx.AppendAudit(ctx, core.AuditEvent{ID: id, At: time.Now(), Actor: core.LocalActor(), Action: "contact_point.update"}); err != nil {
					return err
				}
				if !tx.AuditLocked() {
					t.Error("AuditLocked false after AppendAudit")
				}
				_, err := h.s.ApplyAll(ctx, tx, core.LocalActor(), row, map[string]Input{"d": setIn(t, "lock-order-value-d1")})
				if !errors.Is(err, ErrLockOrder) {
					t.Errorf("ApplyAll after AppendAudit: %v, want ErrLockOrder", err)
				}
				n, _ := tx.QueryIntForTest(ctx, "SELECT count(*) FROM secrets")
				if n != rows {
					t.Errorf("ApplyAll wrote %d rows before refusing", n-rows)
				}
				return errors.New("rollback")
			})
			if err == nil || err.Error() != "rollback" {
				t.Fatal(err)
			}
		})
	}
}

// TestConcurrentMultiFieldSubsets (T18-020, T11-017): crossing field subsets on one owner never
// deadlock or collide, and each transaction's audit events stay together.
func TestConcurrentMultiFieldSubsets(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			h := newHarness(t, c)
			o, o2 := h.newOwner(t, h.org), h.newOwner(t, h.org)
			fields := []string{"a", "b", "c", "d"}
			for round := range 30 {
				val := func(tx, f string) string { return fmt.Sprintf("r%02d-%s-%s-padded-value", round, tx, f) }
				state := map[string]string{}
				init := map[string]Input{}
				for _, f := range fields {
					state[f] = val("init", f)
					init[f] = setIn(t, state[f])
				}
				h.apply(t, h.org, o, init)
				type op struct {
					f   string
					set bool
				}
				txs := map[string][]op{
					"tx1": {{"a", true}, {"b", true}, {"c", false}},
					"tx2": {{"b", true}, {"d", true}},
					"tx3": {{"c", true}, {"a", false}},
				}
				inputs := func(name string) map[string]Input {
					m := map[string]Input{}
					for _, p := range txs[name] {
						switch {
						case p.set:
							m[p.f] = setIn(t, val(name, p.f))
						case name == "tx1":
							m[p.f] = in(t, "null")
						default:
							m[p.f] = Input{}
						}
					}
					return m
				}
				var mu sync.Mutex
				var order []string
				start := make(chan struct{})
				errs := make(chan error, 4)
				for _, name := range []string{"tx1", "tx2", "tx3"} {
					go func() {
						<-start
						_, err := h.ownerTx(ictx(t), h.s, h.org, o, inputs(name), func() {
							mu.Lock()
							order = append(order, name)
							mu.Unlock()
						}, nil)
						errs <- err
					}()
				}
				go func() {
					<-start
					_, err := h.ownerTx(ictx(t), h.s, h.org, o2, inputs("tx2"), nil, nil)
					errs <- err
				}()
				close(start)
				for range 4 {
					if err := <-errs; err != nil {
						t.Fatalf("round %d: %v (SQLSTATE %s)", round, err, store.SQLState(err))
					}
				}
				for _, name := range order {
					for _, p := range txs[name] {
						switch {
						case p.set:
							state[p.f] = val(name, p.f)
						case name == "tx1":
							delete(state, p.f)
						}
					}
				}
				var refs map[string]string
				if err := json.Unmarshal([]byte(storetest.QueryString(t, h.db.SuperURL, "SELECT refs::text FROM secret_test_owners WHERE id = $1", o)), &refs); err != nil {
					t.Fatal(err)
				}
				for _, f := range fields {
					want, ok := state[f]
					ref, has := refs[f]
					if ok != has {
						t.Fatalf("round %d field %s: ref present %v, want %v (order %v)", round, f, has, ok, order)
					}
					if !ok {
						if n := storetest.QueryInt(t, h.db.SuperURL, "SELECT count(*) FROM secrets WHERE owner_id = $1 AND field = $2", o, f); n != 0 {
							t.Errorf("round %d field %s: cleared but %d rows", round, f, n)
						}
						continue
					}
					got, err := h.reveal(ictx(t), h.s, h.org, uuid.MustParse(ref), Owner{Table: "contact_points", ID: o, Field: f})
					if err != nil || got != want {
						t.Errorf("round %d field %s: %v, want the value of the last committed writer (order %v)", round, f, err, order)
					}
				}
			}
			// Each transaction's audit events are contiguous in the chain.
			xids := storetest.QueryRows(t, h.db.SuperURL, "SELECT xmin::text FROM audit_events WHERE org_id = $1 AND action LIKE 'secret.%' ORDER BY at", uuid.UUID(h.org))
			seen := map[string]bool{}
			for i, r := range xids {
				if i > 0 && xids[i-1][0] == r[0] {
					continue
				}
				if seen[r[0]] {
					t.Fatalf("transaction %s's audit events are not contiguous", r[0])
				}
				seen[r[0]] = true
			}
		})
	}
}

// TestConcurrentKeepVsClear (T18-020): a kept ref is never deleted under the keeper.
func TestConcurrentKeepVsClear(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			h := newHarness(t, c)
			o := h.newOwner(t, h.org)
			for round := range 50 {
				h.apply(t, h.org, o, map[string]Input{"hook.url": setIn(t, fmt.Sprintf("keep-clear-value-%02d", round))})
				start := make(chan struct{})
				errs := make(chan error, 2)
				for _, input := range []Input{{}, in(t, "null")} {
					go func() {
						<-start
						_, err := h.ownerTx(ictx(t), h.s, h.org, o, map[string]Input{"hook.url": input}, nil, nil)
						errs <- err
					}()
				}
				close(start)
				for range 2 {
					if err := <-errs; err != nil {
						t.Fatalf("round %d: %v", round, err)
					}
				}
				ref := storetest.QueryString(t, h.db.SuperURL, "SELECT coalesce(refs->>'hook.url', '') FROM secret_test_owners WHERE id = $1", o)
				rows := storetest.QueryInt(t, h.db.SuperURL, "SELECT count(*) FROM secrets WHERE owner_id = $1", o)
				switch {
				case ref == "" && rows != 0:
					t.Errorf("round %d: no ref but %d rows", round, rows)
				case ref != "" && storetest.QueryInt(t, h.db.SuperURL, "SELECT count(*) FROM secrets WHERE id = $1::uuid", ref) != 1:
					t.Fatalf("round %d: the owner's ref has no row", round)
				}
			}
		})
	}
}
