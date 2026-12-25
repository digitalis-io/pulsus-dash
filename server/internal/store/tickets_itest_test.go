//go:build itest

package store

import (
	"bytes"
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestTicketRows (#757 §3.1, T11-014): a ticket is its organisation's alone; a stamp opens it again; what a
// send learnt clears, puts back or keeps the stamp it was sent under, and a late one leaves a newer stamp but
// stores its id; the prune takes the ended ones after 30 days and any after 400.
func TestTicketRows(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			a, b := newOrg(t, db, "org-a"), newOrg(t, db, "org-b")
			key, cp := bytes.Repeat([]byte{7}, 32), uuid.New()
			in := func(org core.OrgID, fn func(ctx context.Context, tx *OrgTx) error) {
				t.Helper()
				if err := d.Tx(itestCtx(t), org, fn); err != nil {
					t.Fatal(err)
				}
			}
			read := func(org core.OrgID) (out Ticket) {
				t.Helper()
				in(org, func(ctx context.Context, tx *OrgTx) (err error) { out, err = tx.TicketForMark(ctx, key); return err })
				return out
			}
			stamp := func(org core.OrgID) (at time.Time) {
				t.Helper()
				in(org, func(ctx context.Context, tx *OrgTx) (err error) {
					at, err = tx.StampTicket(ctx, key, cp, "jira")
					return err
				})
				return at
			}
			finish := func(org core.OrgID, was, stamp *time.Time, r TicketDone) {
				t.Helper()
				in(org, func(ctx context.Context, tx *OrgTx) error { return tx.FinishTicket(ctx, key, was, stamp, r) })
			}
			closed := func() string {
				return storetest.QueryString(t, db.SuperURL, "SELECT coalesce((SELECT (closed_at IS NOT NULL)::text FROM notify_tickets LIMIT 1), 'no row')")
			}
			if got := read(a); got.ID != "" || got.CreateAt != nil || time.Since(got.Now).Abs() > time.Minute {
				t.Errorf("without a row %+v, want nothing but the clock", got)
			}
			finish(a, nil, nil, TicketDone{Create: CreateSettled, Closed: true})
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM notify_tickets"); n != 0 {
				t.Errorf("a finish without a row made %d", n)
			}
			one := stamp(a)
			if got := read(a); got.CreateAt == nil || !got.CreateAt.Equal(one) || got.Now.Before(one) {
				t.Fatalf("after the stamp %+v, want it at %v", got, one)
			}
			if got := read(b); got.CreateAt != nil || got.ID != "" {
				t.Errorf("another organisation reads %+v", got)
			}
			finish(b, nil, &one, TicketDone{ID: "9", Key: "X-9", Create: CreateSettled})
			finish(a, nil, &one, TicketDone{Create: CreateUnknown})
			if got := read(a); got.CreateAt == nil || got.ID != "" {
				t.Errorf("after an unknown create %+v, want the stamp kept", got)
			}
			two := stamp(a)
			if !two.After(one) {
				t.Fatalf("the second stamp %v is not after %v", two, one)
			}
			finish(a, &one, &two, TicketDone{Create: CreateUnsearched})
			if got := read(a); got.CreateAt == nil || !got.CreateAt.Equal(one) {
				t.Errorf("after a failed search %+v, want the first stamp %v back", got, one)
			}
			three := stamp(a)
			// A late finish of the first stamp's send.
			finish(a, nil, &one, TicketDone{ID: "10", Key: "A-10", Create: CreateSettled, Closed: true})
			if got := read(a); got.CreateAt == nil || !got.CreateAt.Equal(three) || got.ID != "10" || got.Key != "A-10" || closed() != "false" {
				t.Errorf("after a late finish %+v (closed %s), want its id, the newer stamp and an open ticket", got, closed())
			}
			finish(a, &one, &three, TicketDone{ID: "11", Key: "A-11", Create: CreateSettled})
			if got := read(a); got.CreateAt != nil || got.ID != "11" || got.Key != "A-11" {
				t.Errorf("after the create %+v, want its id and no stamp", got)
			}
			finish(a, nil, nil, TicketDone{Create: CreateSettled, Closed: true})
			if got := read(a); got.ID != "11" || closed() != "true" {
				t.Errorf("after the end %+v, closed %s; want the id kept and closed", got, closed())
			}
			if stamp(a); closed() != "false" {
				t.Error("a stamp left the ticket closed")
			}

			storetest.Exec(t, db.SuperURL, "DELETE FROM notify_tickets")
			for _, org := range []core.OrgID{a, b} {
				for i, r := range [][2]string{{"'31 days'", "'31 days'"}, {"'29 days'", "'29 days'"}, {"NULL", "'399 days'"}, {"NULL", "'401 days'"}} {
					storetest.Exec(t, db.SuperURL, `INSERT INTO notify_tickets (org_id, ticket_key, contact_point_id, integration_uid, external_id, closed_at, updated_at)
						VALUES ($1, sha256(convert_to($2, 'UTF8')), gen_random_uuid(), 'jira', $2, now() - `+r[0]+`::interval, now() - `+r[1]+`::interval)`, uuid.UUID(org), string(rune('0'+i)))
				}
			}
			in(a, func(ctx context.Context, tx *OrgTx) error {
				if n, err := tx.PruneTickets(ctx); err != nil || n != 2 {
					t.Errorf("PruneTickets = %d, %v, want 2", n, err)
				}
				return nil
			})
			left := storetest.QueryString(t, db.SuperURL, `SELECT string_agg(o.slug || ' ' || n.external_id, ', ' ORDER BY o.slug, n.external_id)
				FROM notify_tickets n JOIN orgs o ON o.id = n.org_id`)
			if left != "org-a 1, org-a 2, org-b 0, org-b 1, org-b 2, org-b 3" {
				t.Errorf("left: %s", left)
			}
		})
	}
}
