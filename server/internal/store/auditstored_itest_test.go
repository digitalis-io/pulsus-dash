//go:build itest

package store

import (
	"bytes"
	"context"
	"fmt"
	"math/rand/v2"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// oddNumbers is JSON's numbers in spellings that jsonb doesn't keep, or that it might not.
var oddNumbers = []string{"1e-9", "1e-07", "1.50E-7", "1e3", "1E+21", "1.0e5", "0e5", "0.0e-3", "-0", "-0.0", "-0e-4", "1.50", "1.00", "100000000000000000000000000", "0.000000000000000000000000000001", "1e400", "1e-400", "12345678901234567890.12345678901234567890", "9007199254740993", "-2.5e-8"}

type oddJSON struct{ *rand.Rand }

func (r oddJSON) space() string { return []string{"", "", " ", "\n\t"}[r.IntN(4)] }

func (r oddJSON) text() string {
	parts := []string{"a", "B", "é", `\u00e9`, `\u2028`, "\u2029", `\/`, "/", `\"`, `\\`, `\n`, `\t`, "<&>", `\u003c`, "😀", `\ud83d\ude00`, " ", "'", "\u00a0", `\u007f`}
	var b strings.Builder
	for range r.IntN(6) {
		b.WriteString(parts[r.IntN(len(parts))])
	}
	return `"` + b.String() + `"`
}

func (r oddJSON) number() string {
	if r.IntN(2) == 0 {
		return oddNumbers[r.IntN(len(oddNumbers))]
	}
	s := []string{"", "-"}[r.IntN(2)] + []string{"0", fmt.Sprint(1 + r.IntN(99_999)), fmt.Sprint(1 + r.Int64N(1<<62))}[r.IntN(3)]
	if r.IntN(2) == 0 {
		s += "." + fmt.Sprintf("%0*d", 1+r.IntN(12), r.IntN(1000))
	}
	if r.IntN(2) == 0 {
		s += []string{"e", "E"}[r.IntN(2)] + []string{"", "+", "-"}[r.IntN(3)] + fmt.Sprintf("%0*d", 1+r.IntN(3), r.IntN(40))
	}
	return s
}

func (r oddJSON) value(depth int) string {
	kind := r.IntN(8)
	if depth == 0 {
		kind = r.IntN(6)
	}
	switch kind {
	case 0:
		return []string{"true", "false", "null"}[r.IntN(3)]
	case 1, 2:
		return r.text()
	case 3, 4, 5:
		return r.number()
	case 6:
		var items []string
		for range r.IntN(4) {
			items = append(items, r.space()+r.value(depth-1)+r.space())
		}
		return "[" + strings.Join(items, ",") + "]"
	}
	// Few keys, so that some come twice; of different lengths, as jsonb sorts by those.
	keys := []string{`"b"`, `"a"`, `"aa"`, `"\u0061"`, `""`, `"Z"`, `"é"`, r.text()}
	var items []string
	for range r.IntN(5) {
		items = append(items, r.space()+keys[r.IntN(len(keys))]+r.space()+":"+r.value(depth-1))
	}
	return "{" + strings.Join(items, ",") + "}"
}

// oddEvent has whatever the columns might store otherwise than it was given.
func (r oddJSON) event() core.AuditEvent {
	texts := []string{"", "x", "  spaces  ", "tab\there\n", "é", "e\u0301", strings.Repeat("long ", 3000), `{"a": 1}`, "\u2028<&>", "NULL"}
	text := func() string { return texts[r.IntN(len(texts))] }
	zones := []*time.Location{time.UTC, time.FixedZone("x", 5*3600+1800), time.FixedZone("y", -11*3600)}
	ev := core.AuditEvent{ID: uuid.New(), At: time.Now().Add(time.Duration(r.Int64N(int64(time.Second)))).In(zones[r.IntN(3)]), Action: "test" + text(), ResourceKind: text(), ResourceID: text(), RequestID: text(),
		Actor: core.Actor{Kind: core.ActorUser}}
	if r.IntN(3) > 0 {
		ev.Actor.ID, ev.Actor.Token = uuid.New(), uuid.New()
	}
	if r.IntN(3) > 0 {
		ev.Subject, ev.Version = uuid.New(), r.Int64()-r.Int64()
	}
	if s := []string{"", "192.0.2.7", "::ffff:192.0.2.7", "fe80::1%eth0", "2001:DB8:0:0::1", "::192.0.2.1", "::", "0.0.0.0"}[r.IntN(8)]; s != "" {
		ev.Actor.Address = netip.MustParseAddr(s)
	}
	if r.IntN(8) > 0 {
		ev.Diff = []byte(r.space() + r.value(4) + r.space())
	}
	return ev
}

// itest:audit-hash-stored (T11-017): the hash is that of what the database gives back, whatever was sent: numbers, keys that come twice, escapes, times, addresses.
func TestAuditHashStored(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d, org := openApp(t, db), bootstrapOrg(t, db)
			seed := uint64(time.Now().UnixNano()) //nolint:gosec // a seed
			t.Logf("seed %d", seed)
			r := oddJSON{rand.New(rand.NewPCG(seed, 1))} //nolint:gosec // a test
			sent := make(map[uuid.UUID]core.AuditEvent)
			add := func(ev core.AuditEvent) error {
				return d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					got, err := tx.AppendAudit(ctx, ev)
					if h, herr := AuditHash(nil, org, got); err == nil && herr == nil {
						stored := storedIn(ctx, t, tx, got.At)
						if s, err := AuditHash(nil, org, stored); err != nil || s != h {
							t.Errorf("the entry as it is given back isn't as it is stored: %+v, %+v", got, stored)
						}
					}
					return err
				})
			}
			for _, n := range oddNumbers {
				ev := core.AuditEvent{ID: uuid.New(), At: time.Now(), Actor: core.LocalActor(), Action: "test", Diff: []byte(`[{"op":"add","path":"/n","value":` + n + `}]`)}
				if sent[ev.ID] = ev; add(ev) != nil {
					t.Errorf("%s was refused", n)
				}
			}
			for range 600 {
				ev := r.event()
				if sent[ev.ID] = ev; add(ev) != nil {
					t.Errorf("refused: %s", ev.Diff)
				}
			}
			// What jsonb doesn't take at all is refused, and leaves nothing behind.
			for _, bad := range []string{`{"a":"\u0000"}`, `{"a":1e200000}`, `{"a":"\ud800"}`, `{"a":1`} {
				if err := add(core.AuditEvent{ID: uuid.New(), At: time.Now(), Actor: core.LocalActor(), Action: "test", Diff: []byte(bad)}); err == nil {
					t.Errorf("taken: %s", bad)
				}
			}
			var prev []byte
			n := 0
			log := storetest.AuditEntries(t, db.SuperURL, org)
			for _, e := range log {
				h, err := AuditHash(e.Prev, org, e.AuditEvent)
				if err != nil {
					t.Fatal(err)
				}
				if !bytes.Equal(h[:], e.Hash) || !bytes.Equal(prev, e.Prev) {
					if n++; n <= 20 {
						t.Errorf("sent %s\nstored %.300s\nhas another hash", sent[e.ID].Diff, e.Diff)
					}
				}
				prev = e.Hash
			}
			if len(log) != len(sent) {
				t.Errorf("%d entries, want %d", len(log), len(sent))
			}
		})
	}
}

func storedIn(ctx context.Context, t *testing.T, tx *OrgTx, at time.Time) core.AuditEvent {
	t.Helper()
	row, err := tx.AuditEntry(ctx, at)
	if err != nil {
		t.Error(err)
	}
	return row.AuditEvent
}

// itest:audit-hash-form (T11-017): a hash shows by itself that it is of the new form, the one of a release before that it isn't, and the log has since when there are new ones, whatever the release
// before writes beside it.
func TestAuditHashForm(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d, org := openApp(t, db), bootstrapOrg(t, db)
			since := func() string {
				return storetest.QueryString(t, db.SuperURL, "SELECT coalesce(to_jsonb(h)->>'new_since', 'never') FROM audit_chain_heads h")
			}
			add := func() {
				t.Helper()
				if err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					_, err := tx.AppendAudit(ctx, core.AuditEvent{ID: uuid.New(), At: time.Now(), Actor: core.LocalActor(), Action: "test"})
					return err
				}); err != nil {
					t.Fatal(err)
				}
			}
			appendAs56(t, db, org)
			if s := since(); s != "never" {
				t.Errorf("only old ones: new since %s", s)
			}
			add()
			first := since()
			appendAs56(t, db, org)
			add()
			var forms []string
			log := storetest.AuditEntries(t, db.SuperURL, org)
			for _, e := range log {
				forms = append(forms, fmt.Sprint(bytes.HasPrefix(e.Hash, log[1].Hash[:4])))
			}
			if fmt.Sprint(forms) != "[false true false true]" {
				t.Errorf("new ones: %v", forms)
			}
			if at, err := time.Parse(time.RFC3339, first); err != nil || !at.Equal(log[1].At) || since() != first {
				t.Errorf("new since %s, then %s, want %s", first, since(), log[1].At)
			}
			if n := storetest.BrokenAudit(t, db.SuperURL, org, AuditHash); n != 0 {
				t.Errorf("%d don't hold", n)
			}
		})
	}
}
