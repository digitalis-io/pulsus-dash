//go:build itest

package store

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// ExecForTest runs one statement in the fenced or organisation transaction (itests only: the
// leader's probe work writes its rows through it).
func (t *OrgTx) ExecForTest(ctx context.Context, sql string, args ...any) error {
	_, err := t.tx.Exec(ctx, sql, args...)
	return err
}

// SetLeaseHooks installs hooks the lease connection calls after the lease statement and before
// COMMIT (itests only; both nil in production). They run on the lease loop's goroutine.
func (c *LeaseConn) SetLeaseHooks(afterStatement, beforeCommit func()) {
	c.afterStatement, c.beforeCommit = afterStatement, beforeCommit
}

// OpenPausingForTest is Open with a hook: h runs before each statement whose sqlc name is name is
// sent, in FencedTx or a lease transaction that is after its BEGIN (itests only, #832: a process that
// is paused there).
func OpenPausingForTest(ctx context.Context, url string, maxConns int32, name string, h func()) (*Db, error) {
	open := func(adjust func(*pgxpool.Config) *pgxpool.Config) (*pgxpool.Pool, error) {
		cfg, err := pgxpool.ParseConfig(url)
		if err != nil {
			return nil, err
		}
		cfg.MaxConns = maxConns
		cfg.ConnConfig.Tracer = beforeStatement{prefix: "-- name: " + name + " :", h: h}
		return pgxpool.NewWithConfig(ctx, adjust(cfg))
	}
	pool, err := open(func(c *pgxpool.Config) *pgxpool.Config { return c })
	if err != nil {
		return nil, err
	}
	lease, err := open(leasePoolConfig)
	if err != nil {
		pool.Close()
		return nil, err
	}
	return &Db{pool: pool, lease: lease}, nil
}

type beforeStatement struct {
	prefix string
	h      func()
}

func (b beforeStatement) TraceQueryStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	if strings.HasPrefix(data.SQL, b.prefix) {
		b.h()
		if h, ok := ctx.Value(pausedKey{}).(func()); ok {
			return context.WithValue(ctx, afterKey{}, h)
		}
	}
	return ctx
}

func (b beforeStatement) TraceQueryEnd(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryEndData) {
	if h, ok := ctx.Value(afterKey{}).(func()); ok {
		h()
	}
}

// afterKey is the context's hook that runs when the paused statement has ended.
type afterKey struct{}

// PauseAfterForTest makes h run right after the statement that OpenPausingForTest names, in calls with
// the returned context.
func PauseAfterForTest(ctx context.Context, h func()) context.Context {
	return context.WithValue(ctx, pausedKey{}, h)
}

type pausedKey struct{}

// EchoOverlayParamsForTest sends the parameters of RuleInstanceCounts, RuleWindowRows,
// RuleBoundaryRows and RuleLiveInstances, encoded as those send them, to four statements that do no
// work (itests only, #827: what the connection alone takes for messages of that size). Each has as
// many columns as its original: a column adds 2 bytes to the message, and a port that delays
// messages does so from an exact size on.
func (t *OrgTx) EchoOverlayParamsForTest(ctx context.Context, rules []uuid.UUID, from, to time.Time, window, boundary int) error {
	org, ids := pgUUID(t.org), pgUUIDs(rules)
	for _, q := range []struct {
		sql  string
		args []any
	}{
		{"SELECT 1, 1, 1, 1, 1, 1 WHERE $1::uuid IS NULL AND $2::uuid[] IS NULL", []any{org, ids}},
		{"SELECT 1, 1, 1, 1, 1, 1, 1 WHERE $1::uuid[] IS NULL AND $2::uuid IS NULL AND $3::timestamptz IS NULL AND $4::timestamptz IS NULL AND $5::int IS NULL",
			[]any{ids, org, ts(from), ts(to), limit32(window)}},
		{"SELECT 1, 1, 1, 1, 1, 1, 1 WHERE $1::uuid[] IS NULL AND $2::uuid IS NULL AND $3::timestamptz IS NULL AND $4::int IS NULL",
			[]any{ids, org, ts(to), limit32(boundary)}},
		{"SELECT 1, 1, 1, 1, 1, 1 WHERE $1::uuid IS NULL AND $2::uuid[] IS NULL", []any{org, ids}},
	} {
		if err := t.ExecForTest(ctx, q.sql, q.args...); err != nil {
			return err
		}
	}
	return nil
}

// QueryIntForTest runs one single-integer query in the transaction (itests only: the secret
// store's lock-order test reads pg_backend_pid through it).
func (t *OrgTx) QueryIntForTest(ctx context.Context, sql string, args ...any) (int64, error) {
	var n int64
	err := t.tx.QueryRow(ctx, sql, args...).Scan(&n)
	return n, err
}

// ContactPointListPayloadsForTest runs the generated list query and returns each row's
// integrations payload as Postgres sent it, before any decoding (itests only, #600).
func (t *OrgTx) ContactPointListPayloadsForTest(ctx context.Context) ([]string, error) {
	rows, err := t.q.ListContactPoints(ctx, pgUUID(t.org))
	if err != nil {
		return nil, err
	}
	out := make([]string, 0, len(rows))
	for _, r := range rows {
		out = append(out, r.Integrations)
	}
	return out, nil
}

// QueryInt64sForTest runs a query whose every column is an integer and returns its rows (itests
// only, #645: an older release's claim statement).
func (t *OrgTx) QueryInt64sForTest(ctx context.Context, sql string, args ...any) ([][]int64, error) {
	rows, err := t.tx.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out [][]int64
	for rows.Next() {
		vals, err := rows.Values()
		if err != nil {
			return nil, err
		}
		r := make([]int64, len(vals))
		for i, v := range vals {
			n, _ := v.(int64)
			r[i] = n
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// QueryStringsForTest runs a query in the transaction and returns its first column as text, the
// other columns ignored (itests only, #633: a schema-21 claim's job ids).
func (t *OrgTx) QueryStringsForTest(ctx context.Context, sql string, args ...any) ([]string, error) {
	rows, err := t.tx.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		vals, err := rows.Values()
		if err != nil {
			return nil, err
		}
		if len(vals) == 0 {
			continue
		}
		v := vals[0]
		switch x := v.(type) {
		case [16]byte:
			out = append(out, uuidText(x))
		default:
			out = append(out, fmtAny(v))
		}
	}
	return out, rows.Err()
}

// SetBucketHook installs a hook RateBuckets calls between its insert of the missing rows and its
// locking read (itests only, #633: a prune in between); nil removes it.
func SetBucketHook(h func()) { bucketHook.Store(&h) }

func uuidText(b [16]byte) string { return uuid.UUID(b).String() }

func fmtAny(v any) string { return fmt.Sprint(v) }

// BindDefaultsForTest makes every later transaction of d bind the default classes' settings
// instead of calling pulsus_bind_org (itests only: a database migrated to a schema before
// migration 25 and written through this release's store).
func (d *Db) BindDefaultsForTest() { d.bindDefaults = true }

// BindDefaultsForTest is o with the seed bound as BindDefaultsForTest binds (itests only: a
// migration to a schema before migration 25).
func (o MigrateOptions) BindDefaultsForTest() MigrateOptions {
	o.bindDefaults = true
	return o
}

// StateAtWindowSQL is the state-at window scan's statement (itests only: its plan is measured).
const StateAtWindowSQL = stateAtWindowSQL

// SetInRecoveryForTest makes the pool look connected to a standby (itests only, #603).
func (d *Db) SetInRecoveryForTest(v bool) { d.recovery = func() bool { return v } }

// SetInRecoveryFuncForTest is SetInRecoveryForTest with an answer per question.
func (d *Db) SetInRecoveryFuncForTest(f func() bool) { d.recovery = f }

// SetBindHook sets a hook that every binding of a transaction calls, on its goroutine, with who it is for; nil removes it.
func SetBindHook(h func(viewer *string)) {
	if h == nil {
		bindHook.Store(nil)
		return
	}
	bindHook.Store(&h)
}
