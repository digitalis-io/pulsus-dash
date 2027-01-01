//go:build itest

package retention

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// auditHarness has two organisations with an audit log of 40 months, an entry in every month.
type auditHarness struct {
	*harness
	a, b core.OrgID
}

func auditClusters(t *testing.T, f func(t *testing.T, h *auditHarness)) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			h := &auditHarness{harness: newHarness(t, c)}
			h.a, h.b = h.org(t, "org-a"), h.org(t, "org-b")
			for k := -40; k < 0; k++ {
				h.leaf(t, "audit_events_r13", monthStartAt(k))
			}
			for _, org := range []core.OrgID{h.a, h.b} {
				for k := -40; k < 0; k++ {
					h.entry(t, org, monthStartAt(k).AddDate(0, 0, 27))
				}
			}
			f(t, h)
		})
	}
}

func (h *auditHarness) entry(t *testing.T, org core.OrgID, at time.Time) {
	t.Helper()
	if err := h.app.Tx(itestCtx(t), org, func(ctx context.Context, tx *store.OrgTx) error {
		_, err := tx.AppendAudit(ctx, core.AuditEvent{ID: uuid.New(), At: at, Actor: core.LocalActor(), Action: "test", ResourceKind: "test", ResourceID: "x"})
		return err
	}); err != nil {
		t.Fatal(err)
	}
}

// months is how many of those entries the organisation sees; stored is how many of org-b are on the disk.
func (h *auditHarness) months(t *testing.T, org core.OrgID) int64 {
	t.Helper()
	var n int64
	if err := h.app.Tx(itestCtx(t), org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		n, err = tx.QueryIntForTest(ctx, "SELECT count(*) FROM audit_events WHERE action = 'test'")
		return err
	}); err != nil {
		t.Fatal(err)
	}
	return n
}

func (h *auditHarness) stored(t *testing.T) int64 {
	t.Helper()
	return storetest.QueryInt(t, h.db.SuperURL, "SELECT count(*) FROM audit_events WHERE action = 'test' AND org_id = $1", uuid.UUID(h.b))
}

// put sets the class with a confirmation.
func (h *auditHarness) put(t *testing.T, org core.OrgID, class int64) core.RetentionPolicy {
	t.Helper()
	p, changed, err := h.svc.Set(itestCtx(t), rc(org), core.RetentionAudit, class, true)
	if err != nil || !changed || p.Class != class || p.Converging {
		t.Fatalf("set %d: %+v, %v, %v", class, p, changed, err)
	}
	return p
}

func (h *auditHarness) maintain(t *testing.T) int {
	t.Helper()
	r, err := h.app.MaintainAuditPartitions(itestCtx(t), 3)
	if err != nil {
		t.Fatal(err)
	}
	return r.Dropped
}

// later lets the time for taking a shorter class back run out.
func (h *auditHarness) later(t *testing.T) {
	t.Helper()
	storetest.Exec(t, h.db.SuperURL, "UPDATE retention_policies SET back_until = now() - interval '1 second' WHERE domain = 'audit' AND back_until IS NOT NULL")
}

// chained fails unless the oldest entry on the disk follows on from the cut, or begins the log without one.
func (h *auditHarness) chained(t *testing.T) {
	t.Helper()
	for _, org := range []core.OrgID{h.a, h.b} {
		all := storetest.AuditEntries(t, h.db.SuperURL, org)
		cut := storetest.QueryString(t, h.db.SuperURL, "SELECT coalesce((SELECT encode(hash, 'hex') || ' ' || (at < $2)::text FROM audit_chain_cuts WHERE org_id = $1), '')", uuid.UUID(org), all[0].At)
		want := ""
		if all[0].Prev != nil {
			want = fmt.Sprintf("%x true", all[0].Prev)
		}
		if cut != want {
			t.Errorf("the cut is %q, want %q", cut, want)
		}
		for i := 1; i < len(all); i++ {
			if !slices.Equal(all[i].Prev, all[i-1].Hash) {
				t.Fatalf("the chain is broken at %v", all[i].At)
			}
		}
	}
}

// within is how many of the months' entries are in a class now.
func within(class int) int64 {
	n := int64(0)
	for k := -40; k < 0; k++ {
		if !monthStartAt(k).AddDate(0, 0, 27).Before(monthsAgo(class)) {
			n++
		}
	}
	return n
}

// itest:audit-retention (T11-008 to T11-010, T11-017): longer and shorter, what the person is told before, the time to take it back, and that a month goes only when no organisation
// keeps it. The chain goes on from the cut.
func TestAuditRetention(t *testing.T) {
	auditClusters(t, func(t *testing.T, h *auditHarness) {
		ctx := itestCtx(t)
		if got := h.months(t, h.a); got != within(13) {
			t.Fatalf("by default %d are seen, want %d", got, within(13))
		}
		// Longer before anything was dropped: what had expired stays hidden, and nothing that is kept from now on goes.
		p := h.put(t, h.a, 37)
		if p.BackUntil != nil || h.months(t, h.a) != within(13) {
			t.Errorf("13 to 37: %+v, %d are seen", p, h.months(t, h.a))
		}
		// As if that had been so for two years.
		storetest.Exec(t, h.db.SuperURL, "UPDATE retention_policies SET floor_min = NULL WHERE domain = 'audit'")
		if got := h.maintain(t); got != 3 || h.stored(t) != 37 { // months -40 to -38
			t.Errorf("37 months kept by one: %d dropped, %d left", got, h.stored(t))
		}
		h.chained(t)
		if a, b := h.months(t, h.a), h.months(t, h.b); a != within(37) || b != within(13) {
			t.Errorf("seen %d and %d, want %d and %d", a, b, within(37), within(13))
		}

		// Shorter: first what it would do, and nothing is done.
		_, changed, err := h.svc.Set(ctx, rc(h.a), core.RetentionAudit, 13, false)
		var ask *core.RetentionConfirmError
		if !errors.As(err, &ask) || changed || ask.Entries != within(37)-within(13) || ask.More || ask.Floor.Sub(monthsAgo(13)).Abs() > time.Minute {
			t.Fatalf("without a confirmation: %+v, %v", ask, err)
		}
		if got := h.audits(t, h.a, "retention_policy.update"); len(got) != 1 || h.months(t, h.a) != within(37) {
			t.Errorf("after only asking: %v, %d are seen", got, h.months(t, h.a))
		}
		before := time.Now()
		p = h.put(t, h.a, 13)
		if h.months(t, h.a) != within(13) || p.BackUntil == nil || p.BackUntil.Before(before.Add(core.AuditRetentionBack-time.Minute)) || p.BackUntil.After(time.Now().Add(core.AuditRetentionBack+time.Minute)) {
			t.Errorf("37 to 13: %+v, %d are seen", p, h.months(t, h.a))
		}
		// In the days after it nothing goes, and a longer class brings it back, in steps too.
		if got := h.maintain(t); got != 0 {
			t.Errorf("%d months dropped while it can be taken back", got)
		}
		if h.put(t, h.a, 25); h.months(t, h.a) != within(25) {
			t.Errorf("back to 25: %d are seen, want %d", h.months(t, h.a), within(25))
		}
		if p = h.put(t, h.a, 37); h.months(t, h.a) != within(37) || p.BackUntil != nil {
			t.Errorf("back to 37: %+v, %d are seen, want %d", p, h.months(t, h.a), within(37))
		}
		// Shortened twice, it is still the first that can be taken back.
		h.put(t, h.a, 25)
		h.put(t, h.a, 13)
		if got := h.maintain(t); got != 0 {
			t.Errorf("%d months dropped after two steps", got)
		}
		// Then the time is over: a longer class brings nothing back, and the months go.
		h.later(t)
		if p = h.put(t, h.a, 84); h.months(t, h.a) != within(13) {
			t.Errorf("too late, and %d are seen", h.months(t, h.a))
		}
		if got := h.maintain(t); got != 24 || h.months(t, h.a) != within(13) || h.months(t, h.b) != within(13) {
			t.Errorf("%d months dropped, want 24; %d and %d are seen", got, h.months(t, h.a), h.months(t, h.b))
		}
		h.chained(t)
		var last map[string]int64
		got := h.audits(t, h.a, "retention_policy.update")
		if err := json.Unmarshal([]byte(got[len(got)-1]), &last); err != nil || len(got) != 7 || last["from"] != 13 || last["to"] != 84 {
			t.Errorf("in the log: %v", got)
		}
		if _, changed, err := h.svc.Set(ctx, rc(h.a), core.RetentionAudit, 84, false); err != nil || changed {
			t.Errorf("the same class: %v, %v", changed, err)
		}
		if got := h.audits(t, h.a, "retention_policy.converge"); len(got) != 0 {
			t.Errorf("there is nothing to converge: %v", got)
		}
	})
}

// itest:audit-retention-rights (T11-008): if the function that drops can't read the policies, or the log for the cut, it drops nothing.
func TestAuditRetentionRights(t *testing.T) {
	auditClusters(t, func(t *testing.T, h *auditHarness) {
		for _, x := range [][2]string{{"retention_classes", "retention_policies"}, {"audit_maintain", "audit_events"}, {"audit_maintain", "audit_chain_cuts"}} {
			storetest.Exec(t, h.db.SuperURL, "ALTER POLICY "+x[0]+" ON "+x[1]+" RENAME TO away")
			if _, err := h.app.MaintainAuditPartitions(itestCtx(t), 3); err == nil || !strings.Contains(err.Error(), "audit_maintain_rights") || h.stored(t) != 40 {
				t.Errorf("without %v: %v, %d left", x, err, h.stored(t))
			}
			storetest.Exec(t, h.db.SuperURL, "ALTER POLICY away ON "+x[1]+" RENAME TO "+x[0])
		}
		// Nobody but that function gets round the floor by its setting.
		if err := h.app.Tx(itestCtx(t), h.b, func(ctx context.Context, tx *store.OrgTx) error {
			n, err := tx.QueryIntForTest(ctx, "SELECT count(*) FROM audit_events, (SELECT set_config('pulsus.audit_maintain', 'on', true)) x WHERE action = 'test'")
			if n != within(13) {
				t.Errorf("with the setting %d are seen", n)
			}
			return err
		}); err != nil {
			t.Fatal(err)
		}
		if got := h.maintain(t); got != 27 {
			t.Errorf("with its rights: %d dropped, want 27", got)
		}
		h.chained(t)
	})
}

// itest:audit-retention-old (T11-012): the release before binds by calling the same functions with a floor of its own, which Go works out otherwise at the end of a month than the
// database does. Neither that, nor the time zone of a session, makes anything go or show too early or late. A change and a drop at the same time wait for each other.
func TestAuditRetentionOldRelease(t *testing.T) {
	auditClusters(t, func(t *testing.T, h *auditHarness) {
		seen := func(org core.OrgID, floor string) string {
			return storetest.BoundQueryString(t, h.db.AppURL, org, "SELECT public.pulsus_bind_org($1::uuid, "+floor+")::text || (SELECT count(*) FROM audit_events WHERE action = 'test')", uuid.UUID(org).String())
		}
		h.put(t, h.a, 37)
		storetest.Exec(t, h.db.SuperURL, "UPDATE retention_policies SET floor_min = NULL WHERE domain = 'audit'")
		for _, floor := range []string{"now() - interval '13 months'", "now()", "now() - interval '80 months'"} {
			if got := seen(h.a, floor); got != fmt.Sprint(within(37)) {
				t.Errorf("37 months, bound with %s: %s are seen", floor, got)
			}
			if got := seen(h.b, floor); got != fmt.Sprint(within(13)) {
				t.Errorf("by default, bound with %s: %s are seen", floor, got)
			}
		}
		if got := storetest.QueryString(t, h.db.SuperURL, "SELECT array_to_string(proconfig, ';') FROM pg_proc WHERE proname = 'pulsus_audit_partitions_maintain'"); !strings.Contains(got, "TimeZone=UTC") {
			t.Errorf("the drop goes by the session's time zone: %s", got)
		}
		// A class that is taken back at the last moment: a drop that begins just after it waits for the change, and goes by it.
		h.put(t, h.a, 13)
		storetest.Exec(t, h.db.SuperURL, "UPDATE retention_policies SET back_until = now() + interval '500 milliseconds' WHERE domain = 'audit'")
		dropped, ctx := make(chan int, 1), itestCtx(t)
		if err := h.app.Tx(ctx, h.a, func(ctx context.Context, tx *store.OrgTx) error {
			if err := tx.LockAuditPartitions(ctx); err != nil {
				return err
			}
			if _, err := tx.SetAuditRetention(ctx, 37, uuid.Nil); err != nil {
				return err
			}
			time.Sleep(700 * time.Millisecond)
			go func() {
				r, err := h.app.MaintainAuditPartitions(itestCtx(t), 3)
				if err != nil {
					t.Error(err)
				}
				dropped <- r.Dropped
			}()
			time.Sleep(300 * time.Millisecond)
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		if got := <-dropped; got != 3 || h.months(t, h.a) != within(37) {
			t.Errorf("%d months dropped beside the change, want 3; %d are seen, want %d", got, h.months(t, h.a), within(37))
		}
	})
}
