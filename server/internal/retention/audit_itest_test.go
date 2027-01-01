//go:build itest

package retention

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
	"net/url"
	"os"
	"os/exec"
	"reflect"
	"regexp"
	"slices"
	"strconv"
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

// put sets the class, and confirms it when it is asked to.
func (h *auditHarness) put(t *testing.T, org core.OrgID, class int64) core.RetentionPolicy {
	t.Helper()
	p, changed, err := h.svc.Set(itestCtx(t), rc(org), core.RetentionAudit, class, "")
	var ask *core.RetentionConfirmError
	if errors.As(err, &ask) {
		p, changed, err = h.svc.Set(itestCtx(t), rc(org), core.RetentionAudit, class, ask.Confirm)
	}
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
	h.row(t, "back_until = now() - interval '1 second'")
}

// row changes the policies of the audit log as if it had come so by itself, and not by a change of the class.
func (h *auditHarness) row(t *testing.T, set string) {
	t.Helper()
	storetest.Exec(t, h.db.SuperURL, "WITH x AS MATERIALIZED (SELECT set_config('session_replication_role', 'replica', true)) UPDATE retention_policies SET "+set+" FROM x WHERE domain = 'audit'")
}

// pass lets so many days pass for the policy of org: all its times are as long ago as they would be then.
func (h *auditHarness) pass(t *testing.T, days int) {
	t.Helper()
	h.row(t, fmt.Sprintf("floor_min = floor_min - interval '%[1]d days', back_until = back_until - interval '%[1]d days', back_floor = back_floor - interval '%[1]d days'", days))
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
		h.row(t, "floor_min = NULL")
		if got := h.maintain(t); got != 3 || h.stored(t) != 37 { // months -40 to -38
			t.Errorf("37 months kept by one: %d dropped, %d left", got, h.stored(t))
		}
		h.chained(t)
		if a, b := h.months(t, h.a), h.months(t, h.b); a != within(37) || b != within(13) {
			t.Errorf("seen %d and %d, want %d and %d", a, b, within(37), within(13))
		}

		// Shorter: first what it would do, and nothing is done.
		_, changed, err := h.svc.Set(ctx, rc(h.a), core.RetentionAudit, 13, "")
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
		if _, changed, err := h.svc.Set(ctx, rc(h.a), core.RetentionAudit, 84, ""); err != nil || changed {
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
		h.row(t, "floor_min = NULL")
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
		h.row(t, "back_until = now() + interval '500 milliseconds'")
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

// itest:audit-retention-back (T11-009): what was seen before a shorter class is there again for 7 days, whatever was chosen in between, and nobody is told otherwise.
func TestAuditRetentionBack(t *testing.T) {
	auditClusters(t, func(t *testing.T, h *auditHarness) {
		get := func() core.RetentionPolicy {
			all, err := h.svc.Get(itestCtx(t), rc(h.a))
			if err != nil {
				t.Fatal(err)
			}
			return all[len(all)-1]
		}
		// 37 months chosen almost a year ago: entries are seen from a little before what 25 months would show.
		h.put(t, h.a, 37)
		h.row(t, "floor_min = (now() AT TIME ZONE 'UTC' - interval '25 months 3 days') AT TIME ZONE 'UTC'")
		at := time.Now().UTC().AddDate(0, -25, -1)
		h.leaf(t, "audit_events_r13", time.Date(at.Year(), at.Month(), 1, 0, 0, 0, 0, time.UTC))
		storetest.Exec(t, h.db.SuperURL, `INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, action, hash) VALUES ($1, 13, (now() AT TIME ZONE 'UTC' - interval '25 months 1 day') AT TIME ZONE 'UTC', gen_random_uuid(), 'local', 'test', sha256('x'))`, uuid.UUID(h.a))
		all := h.months(t, h.a)
		h.put(t, h.a, 13)
		if p := h.put(t, h.a, 25); p.BackUntil == nil {
			t.Error("from 13 to 25: some are hidden still, and it isn't said")
		}
		if got := h.maintain(t); h.put(t, h.a, 37).BackUntil != nil || h.months(t, h.a) != all {
			t.Errorf("37 to 13 to 25 to 37: %d are seen, want %d; %d months went", h.months(t, h.a), all, got)
		}
		// All is back, and stays so; what has aged since isn't worth a word.
		h.pass(t, 2)
		if p := get(); p.BackUntil != nil {
			t.Errorf("all is back, and it says: until %v", p.BackUntil)
		}
		// Who repeats a request is told the same.
		h.put(t, h.a, 13)
		p, changed, err := h.svc.Set(itestCtx(t), rc(h.a), core.RetentionAudit, 13, "")
		if err != nil || changed || p.BackUntil == nil || !p.BackUntil.Equal(*get().BackUntil) {
			t.Errorf("the same once more: %+v, %v, %v", p, changed, err)
		}
	})
}

// Any changes, with any time between them: as long as a shorter class can be taken back, one as long as before shows all that was seen then, and until then it is on the disk.
func TestAuditRetentionBackModel(t *testing.T) {
	type promise struct {
		floor time.Time
		class int64
		days  int
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			h := &auditHarness{harness: newHarness(t, c)}
			h.a = h.org(t, "org-a")
			classes := []int64{13, 25, 37, 61, 84}
			for seed := range uint64(60) {
				r := rand.New(rand.NewPCG(seed, 992)) //nolint:gosec // a test
				storetest.Exec(t, h.db.SuperURL, "DELETE FROM retention_policies")
				class, floor, promises, did := int64(13), time.Now().UTC().AddDate(0, -13, 0), []promise(nil), []string(nil)
				for range 12 {
					days := []int{0, 0, 0, 0, r.IntN(9), 365 + r.IntN(12), 1096 + r.IntN(12)}[r.IntN(7)]
					next := classes[r.IntN(len(classes))]
					if next == class {
						continue
					}
					h.pass(t, days)
					kept := promises[:0]
					for _, p := range promises {
						if p.days -= days; p.days > 0 {
							kept = append(kept, promise{p.floor.AddDate(0, 0, -days), p.class, p.days})
						}
					}
					promises = kept
					if next < class {
						seen := storetest.QueryString(t, h.db.SuperURL, "SELECT coalesce((SELECT to_char(pulsus_retention_floor('audit', rclass, floor_min) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') FROM retention_policies WHERE domain = 'audit'), '')")
						if f, err := time.Parse(time.RFC3339, seen); err == nil {
							floor = f
						}
						promises = append(promises, promise{floor, class, 7})
					}
					class = h.put(t, h.a, next).Class
					did = append(did, fmt.Sprintf("+%dd %d", days, next))
					for _, p := range promises {
						// Seen again with as long a class, but for what would be too old for it by now; and on the disk with any.
						is := storetest.QueryString(t, h.db.SuperURL, `SELECT (($2::bigint < $3::bigint OR floor_min IS NULL OR floor_min <= x.seen)
							AND least(pulsus_retention_floor('audit', rclass, floor_min), CASE WHEN back_until > now() THEN back_floor END) <= x.seen)::text
							FROM retention_policies, (SELECT greatest($1::timestamptz, pulsus_retention_floor('audit', $3::bigint, NULL)) + interval '1 minute' AS seen) x
							WHERE domain = 'audit'`, p.floor, class, p.class)
						if is != "true" {
							t.Fatalf("seed %d, %v: what was seen from %v on with %d months is lost, %d days before the end", seed, did, p.floor, p.class, p.days)
						}
					}
				}
			}
		})
	}
}

// itest:audit-retention-by-hand (T11-009): whoever changes the row itself, as the application's role, can't shorten the 7 days.
func TestAuditRetentionByHand(t *testing.T) {
	auditClusters(t, func(t *testing.T, h *auditHarness) {
		h.put(t, h.a, 37)
		h.row(t, "floor_min = NULL")
		by := func(sql string) error {
			return h.app.Tx(itestCtx(t), h.a, func(ctx context.Context, tx *store.OrgTx) error {
				return tx.ExecForTest(ctx, sql)
			})
		}
		for _, set := range []string{"rclass = 13, back_until = NULL, back_floor = NULL", "back_until = now() - interval '1 day'", "floor_min = now(), back_floor = now()"} {
			if err := by("UPDATE retention_policies SET " + set + " WHERE domain = 'audit'"); err != nil {
				t.Fatal(err)
			}
		}
		if err := by("UPDATE retention_policies SET domain = 'alert_history' WHERE domain = 'audit'"); err == nil {
			t.Error("the policy of the audit log became one of the alert history")
		}
		if got := h.maintain(t); got != 3 {
			t.Errorf("%d months went, want the 3 that are too old for 37 months", got)
		}
		if h.put(t, h.a, 37); h.months(t, h.a) != within(37) {
			t.Errorf("%d are seen again, want %d", h.months(t, h.a), within(37))
		}
		// A first row can't show what is hidden by default either, nor hide more.
		if err := h.app.Tx(itestCtx(t), h.b, func(ctx context.Context, tx *store.OrgTx) error {
			return tx.ExecForTest(ctx, "INSERT INTO retention_policies (org_id, domain, rclass, changed_at, floor_min) VALUES (pulsus_org(), 'audit', 84, now(), '-infinity')")
		}); err != nil || h.months(t, h.b) != within(13) {
			t.Errorf("a row by hand: %v, %d are seen", err, h.months(t, h.b))
		}
	})
}

// itest:audit-retention-confirm (T11-009): a confirmation is of what the person was shown. If the class isn't the same any more, or it is long ago, they are asked again.
func TestAuditRetentionConfirm(t *testing.T) {
	auditClusters(t, func(t *testing.T, h *auditHarness) {
		ask := func(confirm string) string {
			_, changed, err := h.svc.Set(itestCtx(t), rc(h.a), core.RetentionAudit, 13, confirm)
			var e *core.RetentionConfirmError
			if changed || !errors.As(err, &e) || e.Confirm == "" {
				t.Fatalf("with %q: %v, %v", confirm, changed, err)
			}
			return e.Confirm
		}
		h.put(t, h.a, 37)
		first := ask("")
		h.put(t, h.a, 84)
		from, at, _ := strings.Cut(ask(first), "@")
		ms, err := strconv.ParseInt(at, 10, 64)
		if err != nil || from != "84" {
			t.Fatal(from, at, err)
		}
		for _, bad := range []string{"true", "84", "84@", "@" + at, "84@x", fmt.Sprintf("84@%d", ms-25*3_600_000), fmt.Sprintf("84@%d", ms+25*3_600_000)} {
			ask(bad)
		}
		if _, changed, err := h.svc.Set(itestCtx(t), rc(h.a), core.RetentionAudit, 13, fmt.Sprintf("84@%d", ms-23*3_600_000)); err != nil || !changed {
			t.Errorf("confirmed within a day: %v, %v", changed, err)
		}
		// One asks for 25 months while there are 37, another sets 13 meanwhile: what the first one confirms would now be a longer time.
		h.put(t, h.b, 37)
		var e *core.RetentionConfirmError
		if _, _, err := h.svc.Set(itestCtx(t), rc(h.b), core.RetentionAudit, 25, ""); !errors.As(err, &e) {
			t.Fatal(err)
		}
		h.put(t, h.b, 13)
		for _, confirm := range []string{e.Confirm, "x"} {
			var now *core.RetentionChangedError
			if _, changed, err := h.svc.Set(itestCtx(t), rc(h.b), core.RetentionAudit, 25, confirm); changed || !errors.As(err, &now) || now.Class != 13 || h.months(t, h.b) != within(13) {
				t.Errorf("confirmed with %q for another class: %v, %v, %d are seen", confirm, changed, err, h.months(t, h.b))
			}
		}
		if _, changed, err := h.svc.Set(itestCtx(t), rc(h.b), core.RetentionAudit, 25, ""); err != nil || !changed {
			t.Errorf("a longer one without a confirmation: %v, %v", changed, err)
		}
	})
}

// itest:audit-retention-clock (T11-008): when the database's clock jumps, or nothing ran for days, no month goes until it has run steadily for a day. New months are made all the same.
func TestAuditRetentionClock(t *testing.T) {
	auditClusters(t, func(t *testing.T, h *auditHarness) {
		ran := func(last, since string) store.PartitionReport {
			storetest.Exec(t, h.db.SuperURL, "UPDATE install_state SET audit_run_at = now() + $1::interval, audit_run_since = now() + $2::interval", last, since)
			r, err := h.app.MaintainAuditPartitions(itestCtx(t), 3)
			if err != nil {
				t.Fatal(err)
			}
			return r
		}
		for _, x := range [][2]string{{"-3 days", "-90 days"}, {"-5 years", "-6 years"}, {"1 year", "1 year"}, {"-1 hour", "-23 hours"}} {
			if r := ran(x[0], x[1]); r.Dropped != 0 || r.Held != 27 || r.Horizon != 3 || h.stored(t) != 40 {
				t.Errorf("last run %s, steady since %s: %+v, %d left", x[0], x[1], r, h.stored(t))
			}
		}
		if r, err := h.app.MaintainAuditPartitions(itestCtx(t), 3); err != nil || r.Dropped != 0 || r.Held != 27 {
			t.Errorf("at once after it: %+v, %v", r, err)
		}
		if r := ran("-1 day", "-1 day"); r.Dropped != 27 || r.Held != 0 {
			t.Errorf("a steady day later: %+v", r)
		}
		h.chained(t)
	})
}

// pgDump is the command that dumps a database of the cluster: the one in the container that DASH_ITEST_PG_CONTAINERS names for it (name=container, by podman), else that of this machine. Without either the
// test is skipped.
func pgDump(t *testing.T, cluster string) func(dsn string) []string {
	t.Helper()
	for _, part := range strings.Split(os.Getenv("DASH_ITEST_PG_CONTAINERS"), ",") {
		if name, container, ok := strings.Cut(part, "="); ok && name == cluster {
			return func(dsn string) []string {
				u, err := url.Parse(dsn)
				if err != nil {
					t.Fatal("the cluster's URL doesn't parse")
				}
				return []string{"podman", "exec", container, "pg_dump", "-U", u.User.Username(), "-d", strings.TrimPrefix(u.Path, "/")}
			}
		}
	}
	dump, err := exec.LookPath("pg_dump")
	if err != nil {
		t.Skip("needs pg_dump, of version 16 or later, or DASH_ITEST_PG_CONTAINERS")
	}
	return func(dsn string) []string { return []string{dump, "-d", dsn} }
}

// itest:audit-retention-restore (T11-009): a dump of the data alone, written into a schema that is there, keeps what the policies had: the trigger is for a choice, not for a restore.
func TestAuditRetentionRestore(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			dump := pgDump(t, c.Name)
			from, to := &auditHarness{harness: newHarness(t, c)}, newHarness(t, c)
			from.a, from.b = from.org(t, "org-a"), from.org(t, "org-b")
			from.put(t, from.a, 84)
			from.row(t, "floor_min = now() - interval '60 months'")
			from.put(t, from.b, 37)
			from.put(t, from.b, 13)
			const rows = "SELECT to_jsonb(p)::text FROM retention_policies p ORDER BY org_id"
			cmd := append(dump(from.db.SuperURL), "--data-only", "--inserts", "-t", "public.retention_policies")
			out, err := exec.CommandContext(itestCtx(t), cmd[0], cmd[1:]...).Output() //nolint:gosec // a test
			if err != nil {
				t.Fatal(err)
			}
			for _, org := range []core.OrgID{from.a, from.b} {
				storetest.Exec(t, to.db.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, $2, 'x')", uuid.UUID(org), org.String())
			}
			// What begins with a backslash is for psql alone.
			storetest.Exec(t, to.db.SuperURL, regexp.MustCompile(`(?m)^\\.*$`).ReplaceAllString(string(out), ""))
			want, got := storetest.QueryRows(t, from.db.SuperURL, rows), storetest.QueryRows(t, to.db.SuperURL, rows)
			if len(want) != 2 || !reflect.DeepEqual(got, want) {
				t.Errorf("restored %v, want %v", got, want)
			}
		})
	}
}
