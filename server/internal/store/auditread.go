package store

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// Reading the audit log (ENT-018, T11 §4.7). An entry's time is its place: each is strictly after the one before in its organisation
// (AppendAudit), so a page goes on before the time of the last entry of the one before, and no entry is there twice or left out.

// AuditReadTimeout is the most that one read of the audit log takes; then IsTimeout.
const AuditReadTimeout = 5 * time.Second

// AuditRow is an entry of the audit log as it is read: Actor has no names, and HasDiff says that there is a diff. A page has the diff of those actions alone
// that core.AuditValues names, which have small ones.
type AuditRow struct {
	core.AuditEvent
	HasDiff bool
}

const auditColumns = `at, id, actor_kind, actor_id, token_id, host(ip), action, coalesce(resource_kind, ''), coalesce(resource_id, ''), coalesce(request_id, ''),
	subject_id, coalesce(subject_version, 0), diff IS NOT NULL`

// pageColumns are those of a page; $1 is the actions whose diff it has.
const pageColumns = auditColumns + `, CASE WHEN action = ANY ($1::text[]) THEN diff::text END AS diff`

// auditSQL puts the statement of a page together: every value is an argument, and the text is ours.
type auditSQL struct {
	args    []any
	where   []string
	columns string
}

// and adds a condition; each $ in it is the value.
func (q *auditSQL) and(cond string, value any) { q.where = append(q.where, q.with(cond, value)) }

// with is the condition with the value as an argument of the statement.
func (q *auditSQL) with(cond string, value any) string {
	q.args = append(q.args, value)
	return strings.ReplaceAll(cond, "$", "$"+strconv.Itoa(len(q.args)))
}

// newest is the newest limit entries that hold for the conditions and for more. Ordered by at alone, so that an index that ends in it is
// read from its end and no further than the page is long.
func (q *auditSQL) newest(limit string, more ...string) string {
	return "SELECT " + q.columns + " FROM audit_events WHERE " + strings.Join(append(q.where[:len(q.where):len(q.where)], more...), " AND ") +
		" ORDER BY at DESC LIMIT " + limit
}

// AuditEntries is a page of the audit log: the newest entries that f leaves, at most limit, the newest first, and whether there are more.
// Everybody who may ask gets the same: it doesn't go by who the transaction is for.
func (t *OrgTx) AuditEntries(ctx context.Context, f core.AuditFilter, limit int) ([]AuditRow, bool, error) {
	return t.auditEntries(ctx, f, uuid.Nil, limit, 0)
}

// AuditSubjectOf is the id of the thing that has the uid of r now, deleted or not and in whichever area, or uuid.Nil: there is none, or things of its kind have no id of their own in the log.
func (t *OrgTx) AuditSubjectOf(ctx context.Context, r core.AuditResource) (uuid.UUID, error) {
	if !core.AuditKindHasSubject(r.Kind) {
		return uuid.Nil, nil
	}
	var id pgtype.UUID
	err := t.asSystem(ctx, func() (err error) {
		id, err = t.q.AuditSubjectOf(ctx, dbgen.AuditSubjectOfParams{Kind: r.Kind, OrgID: pgUUID(t.org), Uid: r.ID})
		return err
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, nil
	}
	if err != nil {
		return uuid.Nil, fmt.Errorf("store: audit subject: %w", err)
	}
	return id.Bytes, nil
}

// AuditEntriesWhole is AuditEntries with the diff of every entry. thing is the id that f.Resource means, if AuditSubjectOf was asked before; uuid.Nil asks it now. The page ends sooner, but never empty, when its diffs take more than bytes as they are stored, which is compressed.
func (t *OrgTx) AuditEntriesWhole(ctx context.Context, f core.AuditFilter, thing uuid.UUID, limit, bytes int) ([]AuditRow, bool, error) {
	return t.auditEntries(ctx, f, thing, limit, bytes)
}

// auditEntries is a page, with every diff if bytes isn't 0.
func (t *OrgTx) auditEntries(ctx context.Context, f core.AuditFilter, thing uuid.UUID, limit, bytes int) ([]AuditRow, bool, error) {
	actions, some := f.Actions()
	if some && len(actions) == 0 {
		return nil, false, nil // such as the sign-ins of boards
	}
	if err := t.SetStatementTimeout(ctx, AuditReadTimeout); err != nil {
		return nil, false, err
	}
	q := &auditSQL{args: []any{slices.Collect(maps.Keys(core.AuditValues))}, columns: pageColumns}
	if bytes > 0 {
		q.args, q.columns = nil, auditColumns+", diff"
	}
	q.and("org_id = $", pgUUID(t.org))
	q.and("rclass = $", auditClass)
	for _, c := range []struct {
		cond string
		at   time.Time
	}{{"at >= $", f.From}, {"at < $", f.To}, {"at < $", f.Before}} {
		if !c.at.IsZero() {
			q.and(c.cond, c.at)
		}
	}
	for _, c := range []struct {
		cond string
		id   uuid.UUID
	}{{"actor_id = $", f.Actor}, {"token_id = $", f.Token}, {"subject_id = $", f.Subject}} {
		if c.id != uuid.Nil {
			q.and(c.cond, pgUUID(c.id))
		}
	}
	r, ofOne := f.Resource, f.Subject != uuid.Nil || f.Resource != nil
	if some && ofOne { // looked at row by row: one thing has few entries, but for a user, whose sign-ins are among them
		q.and("action = ANY ($::text[])", actions)
	}
	lim := q.with("$::int", limit32(limit)+1)
	var sql string
	switch {
	case r != nil && core.AuditKindHasSubject(r.Kind):
		if thing == uuid.Nil {
			var err error
			if thing, err = t.AuditSubjectOf(ctx, *r); err != nil || thing == uuid.Nil {
				return nil, false, err
			}
		}
		sql = q.ofThing(*r, thing, lim)
	case r != nil:
		sql = q.newest(lim, q.with("resource_kind = $", r.Kind), q.with("resource_id = $", r.ID))
	case some && !ofOne:
		// Each action by itself, or a rare one is looked for through all entries of the others. The range says nothing new, but the planner takes
		// it for narrow whatever it knows of the actions. By the equality alone it takes an index without the action, and reads all of it, as soon as the sample of a month has one action only.
		sql = "SELECT e.* FROM unnest(" + q.with("$::text[]", actions) + ") AS a (name) CROSS JOIN LATERAL (" +
			q.newest(lim, "action = a.name", "action >= a.name", "action <= a.name") + ") e ORDER BY e.at DESC LIMIT " + lim
	default:
		sql = q.newest(lim)
	}
	var found int // before the bytes cut it
	var past int64
	if bytes > 0 {
		// The size is known without reading the diff, and those of the entries behind the cut are never read.
		sql = "SELECT * FROM (SELECT e.*, count(*) OVER () AS found, coalesce(sum(pg_column_size(e.diff)) OVER (ORDER BY e.at DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0)::bigint AS past FROM (" +
			sql + ") e) p WHERE past < " + q.with("$::bigint", bytes) + " ORDER BY at DESC"
	}
	rows, err := t.tx.Query(ctx, sql, q.args...)
	if err != nil {
		return nil, false, fmt.Errorf("store: audit entries: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (AuditRow, error) {
		var diff []byte
		more := []any{&diff}
		if bytes > 0 {
			more = append(more, &found, &past)
		}
		row, err := auditRow(r, more...)
		row.Diff = diff
		return row, err
	})
	if err != nil {
		return nil, false, fmt.Errorf("store: audit entries: %w", err)
	}
	if more := len(out) > int(limit32(limit)); more {
		return out[:limit32(limit)], true, nil
	}
	return out, len(out) < found, nil
}

// ofThing is the entries of the thing that has the uid of r: those with its id, and of those that say no id, from before migration 57 or by
// an older server, the ones since it was made. Its id has that time. Of an entry *.uid.free without an id nobody can tell whose it is: it was written
// after the new thing's id was made, and is about the one before.
func (q *auditSQL) ofThing(r core.AuditResource, id uuid.UUID, lim string) string {
	with := q.newest(lim, q.with("subject_id = $", pgUUID(id)))
	made, ok := core.MadeAt(id)
	if !ok {
		return with
	}
	without := q.newest(lim, "subject_id IS NULL", q.with("resource_kind = $", r.Kind), q.with("resource_id = $", r.ID),
		q.with("action <> $", r.Kind+".uid.free"), q.with("at >= $", made))
	return "SELECT * FROM ((" + with + ") UNION ALL (" + without + ")) e ORDER BY at DESC LIMIT " + lim
}

// AuditEntry is the entry of a time with its diff, or core.ErrNotFound: there is none, or it is older than the log is kept.
func (t *OrgTx) AuditEntry(ctx context.Context, at time.Time) (AuditRow, error) {
	if err := t.SetStatementTimeout(ctx, AuditReadTimeout); err != nil {
		return AuditRow{}, err
	}
	var diff []byte
	out, err := auditRow(t.tx.QueryRow(ctx, "SELECT "+auditColumns+", diff::text FROM audit_events WHERE org_id = $1 AND rclass = $2 AND at = $3",
		pgUUID(t.org), auditClass, at), &diff)
	if err != nil {
		return AuditRow{}, notFound("audit entry", err)
	}
	out.Diff = diff
	return out, nil
}

// auditRow reads auditColumns, and what follows them into more.
func auditRow(r pgx.Row, more ...any) (AuditRow, error) {
	var e AuditRow
	var actor, token, subject pgtype.UUID
	var ip *string
	if err := r.Scan(append([]any{&e.At, &e.ID, &e.Actor.Kind, &actor, &token, &ip, &e.Action, &e.ResourceKind, &e.ResourceID, &e.RequestID, &subject, &e.Version, &e.HasDiff}, more...)...); err != nil {
		return AuditRow{}, err
	}
	e.At, e.Actor.ID, e.Actor.Token, e.Subject = e.At.UTC(), uuid.UUID(actor.Bytes), uuid.UUID(token.Bytes), uuid.UUID(subject.Bytes)
	if ip != nil {
		a, err := netip.ParseAddr(*ip)
		if err != nil {
			return AuditRow{}, err
		}
		e.Actor.Address = a
	}
	return e, nil
}

// AuditThing is what an entry is about as it is now: Kind is the entry's kind of resource.
type AuditThing struct {
	Kind, UID, Name string
	ID              uuid.UUID
	Deleted         bool
	Owner           uuid.UUID // whose Personal area it is in, uuid.Nil in Shared
}

// AuditThings are those of the ids, the uids and the numbers of incidents that an entry may name; see the statement. It is the same for everybody.
func (t *OrgTx) AuditThings(ctx context.Context, ids []uuid.UUID, uids []string, incidents []int64) ([]AuditThing, error) {
	var rows []dbgen.AuditThingsRow
	err := t.asSystem(ctx, func() (err error) {
		rows, err = t.q.AuditThings(ctx, dbgen.AuditThingsParams{OrgID: pgUUID(t.org), Ids: pgUUIDs(ids), Uids: uids, Incidents: incidents})
		return err
	})
	if err != nil {
		return nil, fmt.Errorf("store: audit things: %w", err)
	}
	out := make([]AuditThing, 0, len(rows))
	for _, r := range rows {
		out = append(out, AuditThing{Kind: r.Kind, UID: r.Uid, Name: r.Name, ID: uuid.UUID(r.ID.Bytes), Deleted: r.Deleted, Owner: uuid.UUID(r.OwnerID.Bytes)})
	}
	return out, nil
}

// BoardVersionKey is a version of a board.
type BoardVersionKey struct {
	Board   uuid.UUID
	Version int64
}

// AuditFacts is what the versions changed as it is stored (spec.DecodeChanges), also of those that were written in private.
func (t *OrgTx) AuditFacts(ctx context.Context, keys []BoardVersionKey) (map[BoardVersionKey][]byte, error) {
	p := dbgen.AuditFactsParams{OrgID: pgUUID(t.org)}
	for _, k := range keys {
		p.Ids, p.Versions = append(p.Ids, pgUUID(k.Board)), append(p.Versions, k.Version)
	}
	var rows []dbgen.AuditFactsRow
	err := t.asSystem(ctx, func() (err error) {
		rows, err = t.q.AuditFacts(ctx, p)
		return err
	})
	if err != nil {
		return nil, fmt.Errorf("store: audit facts: %w", err)
	}
	out := make(map[BoardVersionKey][]byte, len(rows))
	for _, r := range rows {
		out[BoardVersionKey{uuid.UUID(r.BoardID.Bytes), r.Version}] = r.Changes
	}
	return out, nil
}

// leaverBoardsMost is how many boards an entry names.
const leaverBoardsMost = 500

// LeaverBoard is a board that an entry of the audit log names.
type LeaverBoard struct {
	UID   string `json:"uid"`
	Title string `json:"title"`
}

// LeaverBoards is the boards of the user that this transaction has just shared into the folder, or deleted if that is "": at most 500, by title.
func (t *OrgTx) LeaverBoards(ctx context.Context, user uuid.UUID, folder string) ([]LeaverBoard, error) {
	path := ""
	if folder != "" {
		path = "/" + folder + "/"
	}
	out := []LeaverBoard{}
	err := t.asSystem(ctx, func() error {
		rows, err := t.q.LeaverBoards(ctx, dbgen.LeaverBoardsParams{OrgID: pgUUID(t.org), Path: path, Owner: pgUUID(user), Most: leaverBoardsMost})
		for _, r := range rows {
			out = append(out, LeaverBoard{r.Uid, r.Title})
		}
		return err
	})
	if err != nil {
		return nil, fmt.Errorf("store: a leaver's boards: %w", err)
	}
	return out, nil
}
