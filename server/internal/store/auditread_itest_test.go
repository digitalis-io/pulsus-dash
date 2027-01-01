//go:build itest

package store

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"net/netip"
	"os"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// auditEntries reads a page of the log in a transaction of its own.
func auditEntries(t *testing.T, d *Db, org core.OrgID, f core.AuditFilter, limit int) (rows []AuditRow, more bool) {
	t.Helper()
	err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) (err error) {
		rows, more, err = tx.AuditEntries(ctx, f, limit)
		return err
	})
	if err != nil {
		t.Fatalf("%+v: %v", f, err)
	}
	return rows, more
}

// allAuditEntries reads page after page.
func allAuditEntries(t *testing.T, d *Db, org core.OrgID, f core.AuditFilter, limit int) []AuditRow {
	t.Helper()
	var out []AuditRow
	for {
		rows, more := auditEntries(t, d, org, f, limit)
		out = append(out, rows...)
		if !more {
			return out
		}
		if len(rows) != limit {
			t.Fatalf("%+v: a page of %d with more behind it, want %d", f, len(rows), limit)
		}
		f.Before = rows[len(rows)-1].At
	}
}

// seedAudit writes n entries by 5 people with 12 actions, one each minute up to now; every 1,000th by action is rare. Their hashes are made up.
func seedAudit(t *testing.T, db *storetest.TestDB, org core.OrgID, n int, every string) {
	t.Helper()
	for from := 0; from < n; from += 200_000 { // a statement has a minute
		storetest.Exec(t, db.SuperURL, `INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, actor_id, token_id, action, resource_kind, resource_id, subject_id, diff, hash)
		SELECT $1, 13, now() - g * $3::interval, gen_random_uuid(), 'user', md5('person ' || g % 5)::uuid, CASE WHEN g % 50 = 0 THEN md5('token')::uuid END,
			CASE WHEN g % 50000 = 49999 THEN 'sign_in.off' ELSE a.name END, split_part(a.name, '.', 1), 'r-' || g % 997,
			CASE WHEN a.name LIKE 'board.%' THEN md5('board ' || g % 997)::uuid END, '[{"op": "add", "path": "/title", "value": "A title"}]', sha256(int4send(g))
		FROM generate_series($4::int + 1, least($2::int, $4::int + 200000)) g, LATERAL (SELECT ('{board.update,board.create,board.delete,silence.create,silence.end,silence.extend,user.create,user.update,alert_rule.update,alert_rule.pause,token.create,annotation.create}'::text[])[g / 7 % 12 + 1]) a (name)`,
			uuid.UUID(org), n, every, from)
	}
}

// itest:audit-filter (ENT-018): what Sam did with silences, of 10,000 entries of 5 people: exactly that, the newest first.
func TestAuditFilterPersonAndKind(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d, org := openApp(t, db), bootstrapOrg(t, db)
			for k := -2; k < 0; k++ {
				storetest.CreateLeaf(t, db.OwnerURL, k)
			}
			seedAudit(t, db, org, 10_000, "5 minutes")
			sam := uuid.MustParse(storetest.QueryString(t, db.SuperURL, "SELECT md5('person 3')"))
			var want []string
			for _, r := range storetest.QueryRows(t, db.SuperURL, "SELECT id::text FROM audit_events WHERE actor_id = $1 AND action LIKE 'silence.%' ORDER BY at DESC", sam) {
				want = append(want, r[0])
			}
			var got []string
			for _, r := range allAuditEntries(t, d, org, core.AuditFilter{Actor: sam, Kinds: []string{"silence"}}, 50) {
				got = append(got, r.ID.String())
				if r.Diff == nil || !r.HasDiff {
					t.Fatalf("no diff of an action that has values: %+v", r)
				}
			}
			if len(want) < 400 || !slices.Equal(got, want) {
				t.Errorf("%d entries, want %d", len(got), len(want))
			}
		})
	}
}

// auditThing is what has a uid in TestAuditFiltersAgainstModel, and whether the filter by it finds the thing.
type auditThing struct {
	kind, uid string
	id        uuid.UUID
	found     bool
}

// itest:audit-filter-model (ENT-018): 300 random filters and sizes of a page over the logs of two organisations give what the same filter
// gives in Go, each entry once; among them things whose uid passed on, with entries that say no id, and things in a Personal area.
func TestAuditFiltersAgainstModel(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			for k := -3; k < 0; k++ {
				storetest.CreateLeaf(t, db.OwnerURL, k)
			}
			r := rand.New(rand.NewPCG(992, 1)) //nolint:gosec // the same each time
			span := 60 * 24 * time.Hour
			start := time.Now().Add(-span).UTC().Truncate(time.Microsecond)
			people, tokens := []uuid.UUID{uuid.New(), uuid.New(), uuid.New()}, []uuid.UUID{uuid.Nil, uuid.Nil, uuid.New(), uuid.New()}
			// v7 is an id made at a time, as core.NewID makes it.
			v7 := func(at time.Time) uuid.UUID {
				id := uuid.Must(uuid.NewV7())
				for i, ms := 5, at.UnixMilli(); i >= 0; i, ms = i-1, ms>>8 {
					id[i] = byte(ms)
				}
				return id
			}
			orgs := []core.OrgID{bootstrapOrg(t, db), newOrg(t, db, "other")}
			made := start.Add(span / 2) // the second thing of a uid
			things := map[core.OrgID][]auditThing{}
			for _, org := range orgs {
				storetest.Exec(t, db.SuperURL, "INSERT INTO folders (org_id, id, uid, title, path) VALUES ($1, gen_random_uuid(), 'root', 'General', '/') ON CONFLICT DO NOTHING", uuid.UUID(org))
				mine := uuid.New()
				storetest.Exec(t, db.SuperURL, "INSERT INTO folders (org_id, id, uid, title, path, owner_id) VALUES ($1, gen_random_uuid(), 'mine', 'Personal', '/mine/', $2)", uuid.UUID(org), mine)
				for _, of := range [][2]string{
					{"board", "INSERT INTO boards (org_id, id, uid, folder_id, title, head_version, etag, deleted_at) SELECT $1, $2, $3, id, 'B', 1, 1, CASE WHEN $4 = 'gone' THEN now() END FROM folders WHERE org_id = $1 AND uid = CASE WHEN $4 = 'own' THEN 'mine' ELSE 'root' END"},
					{"folder", "INSERT INTO folders (org_id, id, uid, title, path, parent_id, deleted_at) SELECT $1, $2, $3, $3, path || $3 || '/', id, CASE WHEN $4 = 'gone' THEN now() END FROM folders WHERE org_id = $1 AND uid = CASE WHEN $4 = 'own' THEN 'mine' ELSE 'root' END"},
					{"contact_point", `INSERT INTO contact_points (org_id, id, uid, name, integrations, delivery, version, created_at, updated_at, deleted_at)
						SELECT $1, $2, $3, $3, '[]', '{}', 1, now(), now(), CASE WHEN $4 = 'gone' THEN now() END`},
					{"saved_query", `INSERT INTO saved_queries (org_id, id, uid, title, lang, spec, etag, created_by_kind, updated_by_kind, owner_id)
						SELECT $1, $2, $3, $3, 'promql', '{}', 1, 'local', 'local', CASE WHEN $4 = 'own' THEN gen_random_uuid() END`},
				} {
					kind, insert := of[0], of[1]
					for _, state := range []string{"live", "gone", "own", "never"} {
						uid := kind[:1] + "-" + state
						th := auditThing{kind, uid, v7(made), state != "never" && (state != "own" || kind == "contact_point")}
						if state != "never" {
							storetest.Exec(t, db.SuperURL, insert, uuid.UUID(org), th.id, uid, state)
						}
						things[org] = append(things[org], th)
					}
				}
				things[org] = append(things[org], auditThing{"alert_rule", "a-rule", uuid.Nil, true}, auditThing{"silence", "a-silence", uuid.Nil, true})
				// What was written: by both things of a uid, some of it without an id, as before migration 57.
				older := map[string]uuid.UUID{}
				prev, log := start, storetest.OpenSession(t, db.SuperURL)
				for range 1200 {
					prev = prev.Add(time.Duration(1+r.Int64N(int64(span/1200))) * time.Nanosecond).Truncate(time.Microsecond).Add(time.Microsecond)
					th := things[org][r.IntN(len(things[org]))]
					of := slices.DeleteFunc(slices.Clone(core.AuditActions), func(a core.AuditAction) bool { return a.Resource != th.kind })
					action, id, version := of[r.IntN(len(of))].Name, any(nil), any(nil)
					by, kind := any(people[r.IntN(3)]), "user"
					if r.IntN(6) == 0 {
						by, kind = nil, "system"
					}
					if th.kind == "silence" && r.IntN(4) == 0 {
						action = "test.unlisted"
					}
					if th.id != uuid.Nil && r.IntN(3) > 0 {
						is := th.id
						if prev.Before(made) || action == th.kind+".uid.free" {
							if older[th.uid] == uuid.Nil {
								older[th.uid] = v7(start)
							}
							is = older[th.uid]
						}
						id = is
						if th.kind == "board" {
							version = 1 + r.IntN(9)
						}
					}
					if _, err := log.Rows(`INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, actor_id, token_id, action, resource_kind, resource_id, subject_id, subject_version, ip, request_id, diff, hash)
						VALUES ($1, 13, $2, $3, $13, $4, $5, $6, $7, $8, $9, $10, $11, 'r', $12, sha256('x')) RETURNING action`, uuid.UUID(org), prev, uuid.New(), by, nullUUID(tokens[r.IntN(4)]), action, th.kind, th.uid, id, version,
						[]any{nil, "192.0.2.7", "2001:db8::1"}[r.IntN(3)], []any{nil, `{"a": 1}`}[r.IntN(2)], kind); err != nil {
						t.Fatal(err)
					}
				}
			}
			logs := map[core.OrgID][]storetest.AuditEntry{}
			for _, org := range orgs {
				logs[org] = storetest.AuditEntries(t, db.SuperURL, org)
				slices.Reverse(logs[org])
			}
			some := func() bool { return r.IntN(4) == 0 }
			nonEmpty := 0
			for i := range 300 {
				org := orgs[r.IntN(2)]
				log := logs[org]
				var f core.AuditFilter
				if some() {
					f.Actor = people[r.IntN(3)]
				}
				if some() {
					f.Token = tokens[2+r.IntN(2)]
				}
				if some() {
					f.Changes = []core.AuditChange{core.AuditUpdate, core.AuditDelete, core.AuditAlert}[:1+r.IntN(3)]
				}
				if r.IntN(20) == 0 {
					f.Changes = allChanges
				}
				if some() {
					f.Kinds = []string{"folder", "board", "silence", "nothing"}[r.IntN(4):]
				}
				at := func() time.Time { return start.Add(time.Duration(r.Int64N(int64(span)))) }
				if some() {
					f.From = at()
				}
				if some() {
					f.To = at()
				}
				if some() {
					f.Before = log[r.IntN(len(log))].At
				}
				th := things[org][r.IntN(len(things[org]))]
				if r.IntN(3) == 0 {
					f.Resource = &core.AuditResource{Kind: th.kind, ID: th.uid}
				}
				if r.IntN(5) == 0 {
					f.Subject = th.id
				}
				var want []AuditRow
				for _, e := range log {
					if modelHolds(f, e.AuditEvent, th) {
						w := AuditRow{e.AuditEvent, e.Diff != nil}
						if core.AuditValues[e.Action] == nil {
							w.Diff = nil
						}
						want = append(want, w)
					}
				}
				limit := 1 + r.IntN(60)
				if i%3 == 0 {
					limit = 200
				}
				if got := allAuditEntries(t, d, org, f, limit); len(got) != len(want) || len(want) > 0 && !reflect.DeepEqual(got, want) {
					t.Fatalf("filter %d, %+v, resource %+v, by %d: %d entries, want %d", i, f, f.Resource, limit, len(got), len(want))
				}
				if len(want) > 0 {
					nonEmpty++
				}
			}
			if nonEmpty < 120 {
				t.Errorf("only %d filters find something", nonEmpty)
			}
			if got := allAuditEntries(t, d, orgs[0], core.AuditFilter{Resource: &core.AuditResource{Kind: "board", ID: "b-own"}}, 50); got != nil {
				t.Errorf("a board in Personal: %d entries", len(got))
			}
		})
	}
}

var allChanges = []core.AuditChange{core.AuditCreate, core.AuditUpdate, core.AuditDelete, core.AuditRestore, core.AuditAlert, core.AuditAccess, core.AuditSystem}

// modelHolds is the filter of AuditEntries in Go; th is the thing that f.Resource names.
func modelHolds(f core.AuditFilter, e core.AuditEvent, th auditThing) bool {
	var a core.AuditAction // an action that isn't in the list is found without these filters, or with every kind of change
	if i := slices.IndexFunc(core.AuditActions, func(a core.AuditAction) bool { return a.Name == e.Action }); i >= 0 {
		a = core.AuditActions[i]
	}
	switch {
	case f.Actor != uuid.Nil && e.Actor.ID != f.Actor, f.Token != uuid.Nil && e.Actor.Token != f.Token, f.Subject != uuid.Nil && e.Subject != f.Subject,
		(len(f.Changes) > 0 && len(f.Changes) < 7 || len(f.Changes) == 7 && len(f.Kinds) > 0) && !slices.Contains(f.Changes, a.Change), len(f.Kinds) > 0 && !slices.Contains(f.Kinds, a.Resource),
		e.At.Before(f.From), !f.To.IsZero() && !e.At.Before(f.To), !f.Before.IsZero() && !e.At.Before(f.Before):
		return false
	case f.Resource == nil:
		return true
	case e.ResourceKind != th.kind || e.ResourceID != th.uid || !th.found:
		return false
	case th.id == uuid.Nil || e.Subject == th.id:
		return true
	}
	return e.Subject == uuid.Nil && e.Action != th.kind+".uid.free" && e.At.UnixMilli() >= int64(th.id[0])<<40|int64(th.id[1])<<32|int64(th.id[2])<<24|int64(th.id[3])<<16|int64(th.id[4])<<8|int64(th.id[5])
}

// itest:audit-entry: one entry by its time, with everything it has; not one of another organisation, nor one that the log doesn't keep any more.
func TestAuditEntry(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d, org, other := openApp(t, db), bootstrapOrg(t, db), newOrg(t, db, "other")
			entry := func(org core.OrgID, at time.Time) (e AuditRow, err error) {
				return e, d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) (err error) { e, err = tx.AuditEntry(ctx, at); return err })
			}
			ev := core.AuditEvent{ID: uuid.New(), At: time.Now(), Actor: core.Actor{Kind: core.ActorServiceAccount, ID: uuid.New(), Token: uuid.New(), Address: netip.MustParseAddr("2001:db8::1")},
				Action: "board.update", ResourceKind: "board", ResourceID: "b", RequestID: "r", Subject: uuid.New(), Version: 3, Diff: []byte(`{"a": 1.0}`)}
			if err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) (err error) { ev, err = tx.AppendAudit(ctx, ev); return err }); err != nil {
				t.Fatal(err)
			}
			if got, err := entry(org, ev.At); err != nil || !reflect.DeepEqual(got, AuditRow{ev, true}) {
				t.Errorf("got %+v, %v\nwant %+v", got, err, ev)
			}
			storetest.CreateLeaf(t, db.OwnerURL, -14)
			old := monthStart(-14).Add(time.Hour)
			insertAuditRow(t, db, org, old)
			for what, err := range map[string]error{"another organisation": second(entry(other, ev.At)), "another time": second(entry(org, ev.At.Add(time.Microsecond))), "too old": second(entry(org, old))} {
				if !errors.Is(err, core.ErrNotFound) {
					t.Errorf("%s: %v", what, err)
				}
			}
			// A read that waits ends after its time.
			commit := storetest.InTx(t, db.SuperURL, "LOCK TABLE audit_events IN ACCESS EXCLUSIVE MODE")
			defer commit()
			begin := time.Now()
			err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				_, _, err := tx.AuditEntries(ctx, core.AuditFilter{}, 50)
				return err
			})
			if took := time.Since(begin); !IsTimeout(err) || took > AuditReadTimeout+2*time.Second {
				t.Errorf("a read that can't go on: %v after %v", err, took)
			}
		})
	}
}

func second[T any](_ T, err error) error { return err }

// itest:audit-page-cost and bench:pg-audit-filter (ENT-018, T11 §4.7): a page of 50 reads at most 1,500 blocks of 200,000 entries in 13 months, by every
// kind of filter, also of a rare action and far back, and takes at most 50 ms, with 84 months too: there an action is looked for in each of them. DASH_AUDIT_ROWS sets another number of entries.
func TestAuditPageCost(t *testing.T) {
	n := 200_000
	if v := os.Getenv("DASH_AUDIT_ROWS"); v != "" {
		var err error
		if n, err = strconv.Atoi(v); err != nil {
			t.Fatal(err)
		}
	}
	for _, c := range storetest.Clusters(t) {
		for _, x := range []struct {
			months int
			one    bool // all entries have the same action, which is then all that the planner knows
		}{{13, false}, {84, false}, {13, true}} {
			months := x.months
			t.Run(fmt.Sprintf("%s/%d months, one action %v", c.Name, months, x.one), func(t *testing.T) {
				db := migrated(t, c)
				d, org := openApp(t, db), bootstrapOrg(t, db)
				for k := 1 - months; k < 0; k++ {
					storetest.CreateLeaf(t, db.OwnerURL, k)
				}
				seedAudit(t, db, org, n, fmt.Sprintf("%d seconds", (months*30-31)*86400/n))
				if x.one {
					storetest.Exec(t, db.SuperURL, "UPDATE audit_events SET action = 'board.update', token_id = CASE WHEN actor_id = md5('person 1')::uuid THEN md5('token')::uuid END")
				}
				storetest.Exec(t, db.SuperURL, "VACUUM ANALYZE audit_events")
				id := func(of string) uuid.UUID {
					return uuid.MustParse(storetest.QueryString(t, db.SuperURL, "SELECT md5($1)", of))
				}
				half := time.Now().AddDate(0, -months/2, 0)
				for _, q := range []struct {
					what string
					f    core.AuditFilter
				}{
					{"everything", core.AuditFilter{}},
					{"everything, far back", core.AuditFilter{Before: half}},
					{"a day", core.AuditFilter{From: half, To: half.AddDate(0, 0, 1)}},
					{"changes", core.AuditFilter{Changes: []core.AuditChange{core.AuditUpdate}}},
					{"all actions", core.AuditFilter{Changes: allChanges}},
					{"a rare action", core.AuditFilter{Kinds: []string{"organisation"}}},
					{"an action that isn't there", core.AuditFilter{Kinds: []string{"secret"}}},
					{"a person", core.AuditFilter{Actor: id("person 1")}},
					{"nobody", core.AuditFilter{Actor: uuid.New()}},
					{"a person and a kind", core.AuditFilter{Actor: id("person 1"), Kinds: []string{"silence"}}},
					{"a token and a rare action", core.AuditFilter{Token: id("token"), Kinds: []string{"organisation"}}},
					{"a person and a rare action", core.AuditFilter{Actor: id("person 1"), Kinds: []string{"organisation"}}},
					{"a token", core.AuditFilter{Token: id("token")}},
					{"a token and a kind", core.AuditFilter{Token: id("token"), Kinds: []string{"board"}}},
					{"a subject", core.AuditFilter{Subject: id("board 1")}},
					{"a resource", core.AuditFilter{Resource: &core.AuditResource{Kind: "silence", ID: "r-1"}}},
				} {
					var took []time.Duration
					var blocks int64
					found := 0
					for range 7 {
						err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
							if _, err := tx.tx.Exec(ctx, "SELECT set_config('pulsus.floor.audit', $1, true)", time.Now().AddDate(0, -months, 0).UTC().Format(time.RFC3339)); err != nil {
								return err
							}
							fetched := func() (n int64, err error) {
								err = tx.tx.QueryRow(ctx, `SELECT coalesce(sum(pg_stat_get_xact_blocks_fetched(c.oid)), 0)::bigint FROM pg_class c WHERE c.relname LIKE 'audit_events_r13_%' AND c.relkind IN ('r', 'i')`).Scan(&n)
								return n, err
							}
							was, err := fetched()
							if err != nil {
								return err
							}
							begin := time.Now()
							rows, _, err := tx.AuditEntries(ctx, q.f, 50)
							if err != nil {
								return err
							}
							this := time.Since(begin)
							now, err := fetched()
							if err != nil {
								return err
							}
							blocks, found = now-was, len(rows)
							// The forwarded port of a test container holds back an answer of some 8,000 bytes for 200 ms, whatever was asked: a page of
							// another size doesn't have those.
							begin = time.Now()
							_, _, err = tx.AuditEntries(ctx, q.f, 40)
							took = append(took, min(this, time.Since(begin)))
							return err
						})
						if err != nil {
							t.Fatalf("%s: %v", q.what, err)
						}
					}
					if empty := q.what == "nobody" || q.what == "an action that isn't there" || strings.HasSuffix(q.what, " and a rare action"); !x.one && (found == 0) != empty {
						t.Errorf("%s: %d entries", q.what, found)
					}
					slices.SortFunc(took, cmp.Compare[time.Duration])
					mid := took[len(took)/2]
					t.Logf("%-28s %3d entries %6d blocks %8v, slowest %v", q.what, found, blocks, mid.Round(time.Millisecond/10), took[len(took)-1].Round(time.Millisecond/10))
					if months == 13 && blocks > 1500 {
						t.Errorf("%s: %d blocks, want 1,500 at most", q.what, blocks)
					}
					if mid > 50*time.Millisecond {
						t.Errorf("%s: %v, want 50 ms at most", q.what, mid)
					}
				}
			})
		}
	}
}
