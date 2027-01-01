//go:build itest

package storetest

import (
	"bytes"
	"encoding/hex"
	"net/netip"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// AuditEntry is a stored entry of the audit log, with its place in the chain.
type AuditEntry struct {
	core.AuditEvent
	Prev, Hash []byte
}

// AuditEntries is the organisation's audit log as it is stored, the oldest entry first, at any schema.
func AuditEntries(t testing.TB, dsn string, org core.OrgID) []AuditEntry {
	t.Helper()
	rows := QueryRows(t, dsn, `SELECT id::text, to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), actor_kind, coalesce(actor_id::text, ''),
		action, coalesce(resource_kind, ''), coalesce(resource_id, ''), coalesce(request_id, ''), coalesce(diff::text, ''), coalesce(host(ip), ''),
		coalesce(j->>'token_id', ''), coalesce(j->>'subject_id', ''), coalesce(j->>'subject_version', '0'), coalesce(encode(prev_hash, 'hex'), ''), encode(hash, 'hex')
		FROM audit_events e, to_jsonb(e) j WHERE org_id = $1 ORDER BY at, id`, uuid.UUID(org))
	check := func(err error) {
		if err != nil {
			t.Fatal(err)
		}
	}
	id := func(s string) uuid.UUID {
		if s == "" {
			return uuid.Nil
		}
		u, err := uuid.Parse(s)
		check(err)
		return u
	}
	out := make([]AuditEntry, 0, len(rows))
	for _, r := range rows {
		e := AuditEntry{AuditEvent: core.AuditEvent{ID: id(r[0]), Actor: core.Actor{Kind: core.ActorKind(r[2]), ID: id(r[3]), Token: id(r[10])},
			Action: r[4], ResourceKind: r[5], ResourceID: r[6], RequestID: r[7], Subject: id(r[11])}}
		var err error
		e.At, err = time.Parse("2006-01-02T15:04:05.000000Z", r[1])
		check(err)
		if r[8] != "" {
			e.Diff = []byte(r[8])
		}
		if r[9] != "" {
			e.Actor.Address, err = netip.ParseAddr(r[9])
			check(err)
		}
		e.Version, err = strconv.ParseInt(r[12], 10, 64)
		check(err)
		if r[13] != "" {
			e.Prev, err = hex.DecodeString(r[13])
			check(err)
		}
		e.Hash, err = hex.DecodeString(r[14])
		check(err)
		out = append(out, e)
	}
	return out
}

// BrokenAudit is how many of the organisation's entries don't follow on from the one before or don't have the hash of what they say; hash
// is store.AuditHash. Of the first 4 bytes, by which a release before has another form, only the next entry tells whether they are right.
func BrokenAudit(t testing.TB, dsn string, org core.OrgID, hash func([]byte, core.OrgID, core.AuditEvent) ([32]byte, error)) int {
	t.Helper()
	var prev []byte
	n := 0
	for _, e := range AuditEntries(t, dsn, org) {
		h, err := hash(e.Prev, org, e.AuditEvent)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(h[4:], e.Hash[4:]) || !bytes.Equal(e.Prev, prev) {
			n++
		}
		prev = e.Hash
	}
	return n
}

// unlistedActions is the actions in the database's audit log that core.AuditActions doesn't have, but those that begin with "test".
func unlistedActions(t testing.TB, dsn string) []string {
	t.Helper()
	if QueryString(t, dsn, "SELECT to_regclass('public.audit_events')::text") == "" {
		return nil
	}
	names := make([]string, 0, len(core.AuditActions))
	for _, a := range core.AuditActions {
		names = append(names, a.Name)
	}
	var out []string
	for _, r := range QueryRows(t, dsn, "SELECT DISTINCT action FROM audit_events WHERE action <> ALL ($1::text[]) AND action NOT LIKE 'test%' ORDER BY 1", names) {
		out = append(out, r[0])
	}
	return out
}
