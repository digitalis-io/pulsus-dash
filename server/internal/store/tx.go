package store

import (
	"context"
	"errors"
	"fmt"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// ErrNoOrg is returned by Tx for the zero organisation; no connection is taken.
var ErrNoOrg = errors.New("store: transaction without an organisation")

// OrgTx is a transaction bound to one organisation: every tenant row it can see or write belongs
// to that organisation (T11-003).
type OrgTx struct {
	tx  pgx.Tx
	q   *dbgen.Queries
	org core.OrgID
	// auditLocked is set by AppendAudit: the transaction holds the organisation's audit lock.
	auditLocked bool
	// linkLocked is set by LockLinkBoards: the transaction holds its boards' link locks (#579).
	linkLocked bool
	// recovery is the pool's test hook (Db.recovery); nil in production.
	recovery func() bool
}

func pgUUID(u [16]byte) pgtype.UUID { return pgtype.UUID{Bytes: u, Valid: true} }

// rollbackLimit bounds every rollback: past it pgx closes the connection and the pool drops it,
// so a transaction on a stalled connection ends within this bound.
const rollbackLimit = 5 * time.Second

// cleanupLimit bounds a deferred rollback (#737 code review r3 #2): a stalled rollback never holds
// its caller longer, the fenced leader path included.
const cleanupLimit = 2 * time.Second

// cleanupCtx is the context of a deferred rollback: not cancelled with ctx (the rollback runs even
// after it ended), under its own deadline of cleanupLimit.
func cleanupCtx(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(ctx), cleanupLimit)
}

// rollback rolls tx back under cleanupCtx.
func rollback(ctx context.Context, tx pgx.Tx) {
	rctx, cancel := cleanupCtx(ctx)
	defer cancel()
	_ = tx.Rollback(rctx)
}

// ErrCommitDeclined is returned by TxWith when BeforeCommit declined the commit: the transaction
// was rolled back.
var ErrCommitDeclined = errors.New("store: commit declined")

// TxOptions are TxWith's options. CommitCtx, when set, makes the context of COMMIT instead of the
// transaction's ctx; it is called when COMMIT is issued, after BeforeCommit, so a commit's budget
// starts then and the work's deadline never cancels an issued commit. BeforeCommit, when set,
// runs after fn succeeded and before COMMIT is issued; false rolls back with ErrCommitDeclined.
// Snapshot runs the transaction READ ONLY at REPEATABLE READ: every statement sees one snapshot.
// RollbackLimit, when set, bounds the rollback instead of 5 s; a rollback past it leaves the
// connection closed or still in its transaction, so the pool destroys it rather than reuse it and
// Postgres aborts the transaction (#706: a time-bounded caller's cleanup).
type TxOptions struct {
	CommitCtx     func() (context.Context, context.CancelFunc)
	BeforeCommit  func() bool
	Snapshot      bool
	RollbackLimit time.Duration
}

// Tx is the only way to obtain a transaction (T11-003). It begins a READ COMMITTED transaction,
// binds the organisation, its retention classes and floors transaction-locally (so a pooled connection carries no organisation after
// commit or rollback), runs fn, and commits; an error or panic in fn rolls back, and a panic is
// re-raised. Cancelling ctx cancels the statement in flight. A rollback runs past cancellation,
// bounded at 5 s.
func (d *Db) Tx(ctx context.Context, org core.OrgID, fn func(ctx context.Context, tx *OrgTx) error) error {
	return d.TxWith(ctx, org, TxOptions{}, fn)
}

// TxWith is Tx with options (#600's test send): the commit's own context and a last check
// before COMMIT is issued.
func (d *Db) TxWith(ctx context.Context, org core.OrgID, o TxOptions, fn func(ctx context.Context, tx *OrgTx) error) error {
	if org.IsZero() {
		return ErrNoOrg
	}
	return scrub(d.tx(ctx, org, o, fn, d.binder()), d.password)
}

func (d *Db) tx(ctx context.Context, org core.OrgID, o TxOptions, fn func(ctx context.Context, tx *OrgTx) error,
	bind func(context.Context, pgx.Tx, core.OrgID) error) error {
	opts := pgx.TxOptions{IsoLevel: pgx.ReadCommitted}
	if o.Snapshot {
		opts = pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}
	}
	tx, err := d.pool.BeginTx(ctx, opts)
	if err != nil {
		return fmt.Errorf("store: begin: %w", err)
	}
	committed := false
	defer func() {
		if committed {
			return
		}
		// Roll back even when ctx is already cancelled, within rollbackLimit (or o.RollbackLimit).
		limit := rollbackLimit
		if o.RollbackLimit > 0 {
			limit = o.RollbackLimit
		}
		rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), limit)
		defer cancel()
		_ = tx.Rollback(rctx)
	}()
	if err := bind(ctx, tx, org); err != nil {
		return err
	}
	if err := fn(ctx, &OrgTx{tx: tx, q: dbgen.New(tx), org: org, recovery: d.recovery}); err != nil {
		return err
	}
	if o.BeforeCommit != nil && !o.BeforeCommit() {
		return ErrCommitDeclined
	}
	cctx := ctx
	if o.CommitCtx != nil {
		var cancel context.CancelFunc
		cctx, cancel = o.CommitCtx()
		defer cancel()
	}
	if err := tx.Commit(cctx); err != nil {
		return fmt.Errorf("store: commit: %w", err)
	}
	committed = true
	return nil
}

// bindHook is the itests' hook in bindOrg, with who the transaction is for.
var bindHook atomic.Pointer[func(viewer *string)]

// sqlstateSignInOn is raised for the local principal while sign-in is on (migrations 48 and 50).
const sqlstateSignInOn = "PD401"

// bindOrg binds the transaction to org through public.pulsus_bind_org (T11-003, T11-009,
// T11-010), all transaction-local: pulsus.org_id; pulsus.floor.audit, which hides audit events
// older than the organisation keeps its log (the floor passed here is for schemas before 59); and per alerting domain the organisation's class
// (pulsus.rclass.<domain>, which every insert stamps) and floor (pulsus.floor.<domain>), from its
// retention policy or the default class (13 months of alert history, 30 days of evaluation
// health).
//
// It also declares this binary's capabilities transaction-locally (pulsus.caps, #602): the rows
// that need webhook_auth_v1 can be locked or changed only by a transaction that declares it, so
// a binary of an earlier release never claims, locks or changes them. The form with four arguments (migration
// 48, #60) says that this binary knows sign-in; that of two, which earlier releases call, fails while
// sign-in is on. The last argument is who the transaction is for (viewer.go); for the local principal it fails while
// sign-in is on, whatever this process still believes.
func bindOrg(ctx context.Context, tx pgx.Tx, org core.OrgID) error {
	if h := bindHook.Load(); h != nil {
		(*h)(viewerOf(ctx))
	}
	floor := time.Now().UTC().AddDate(0, -core.AuditRetentionMonths, 0)
	if _, err := tx.Exec(ctx, "SELECT public.pulsus_bind_org($1::uuid, $2::timestamptz, $3::text, $4::text)",
		org.String(), floor, core.CapWebhookAuthV1, viewerOf(ctx)); SQLState(err) == sqlstateSignInOn {
		return fmt.Errorf("store: bind organisation: %w", core.ErrSignInOn)
	} else if err != nil {
		return fmt.Errorf("store: bind organisation: %w", err)
	}
	return nil
}

// binder is bindOrg, the only binding production uses: any error of pulsus_bind_org fails the
// transaction. bindDefault only when a test opted in (BindDefaultsForTest, itest builds).
func (d *Db) binder() func(context.Context, pgx.Tx, core.OrgID) error {
	if d.bindDefaults {
		return bindDefault
	}
	return bindOrg
}

// bindDefault binds as the schema before migration 25 did: the organisation, the default classes
// (13 and 30) and their floors, all transaction-local. Tests only: those that migrate to an older
// schema (no pulsus_bind_org) and write through this release's store opt in.
func bindDefault(ctx context.Context, tx pgx.Tx, org core.OrgID) error {
	const layout = "2006-01-02T15:04:05.000000Z07:00"
	now := time.Now().UTC()
	audit := now.AddDate(0, -core.AuditRetentionMonths, 0).Format(layout)
	history := now.AddDate(0, -13, 0).Format(layout)
	health := now.AddDate(0, 0, -30).Format(layout)
	if _, err := tx.Exec(ctx, "SELECT set_config('pulsus.org_id', $1, true), set_config('pulsus.floor.audit', $2, true), "+
		"set_config('pulsus.floor.alert_history', $3, true), set_config('pulsus.floor.eval_health', $4, true), "+
		"set_config('pulsus.rclass.alert_history', '13', true), set_config('pulsus.rclass.eval_health', '30', true)",
		org.String(), audit, history, health); err != nil {
		return fmt.Errorf("store: bind organisation: %w", err)
	}
	return nil
}

// OrgID returns the organisation the transaction is bound to.
func (t *OrgTx) OrgID() core.OrgID { return t.org }

// Org reads the bound organisation's row (under RLS, like every tenant read).
func (t *OrgTx) Org(ctx context.Context) (core.Org, error) {
	row, err := t.q.GetOrg(ctx, pgUUID(t.org))
	if err != nil {
		return core.Org{}, fmt.Errorf("store: organisation: %w", err)
	}
	return core.Org{ID: core.OrgID(row.ID.Bytes), Slug: row.Slug, Name: row.Name}, nil
}

func text(s pgtype.Text) string {
	if !s.Valid {
		return ""
	}
	return s.String
}

// TenantBindings returns the organisation's PulsusDB bindings ordered by slug. CredentialsRef is
// the stored reference string, never a resolved value (T19-010).
func (t *OrgTx) TenantBindings(ctx context.Context) ([]core.TenantBinding, error) {
	rows, err := t.q.ListTenantBindings(ctx, pgUUID(t.org))
	if err != nil {
		return nil, fmt.Errorf("store: tenant bindings: %w", err)
	}
	out := make([]core.TenantBinding, 0, len(rows))
	for _, r := range rows {
		out = append(out, core.TenantBinding{
			OrgID: core.OrgID(r.OrgID.Bytes), ID: uuid.UUID(r.ID.Bytes), Slug: r.Slug,
			DatasourceURL: r.DatasourceUrl, Database: text(r.Database), ScopeOrgID: text(r.ScopeOrgID),
			CredentialsRef: text(r.CredentialsRef), Kind: r.Kind, ScopeSeq: r.ScopeSeq,
		})
	}
	return out, nil
}

// sessionTx runs one transaction `SELECT pg_backend_pid(), current_user` on a lease connection
// (the session check, leases.go).
func sessionTx(ctx context.Context, conn *pgx.Conn) (int32, string, error) {
	tx, err := conn.Begin(ctx)
	if err != nil {
		return 0, "", err
	}
	defer rollback(ctx, tx)
	var pid int32
	var role string
	if err := tx.QueryRow(ctx, "SELECT pg_backend_pid(), current_user::text").Scan(&pid, &role); err != nil {
		return 0, "", err
	}
	return pid, role, tx.Commit(ctx)
}

// releaseOn releases the lease by holder and always NOTIFYs, in one transaction. It reports
// whether a live lease of holder's was released. The release sets the transaction's 2 s limits, so a
// process that stands still before the COMMIT keeps no standby out (#848).
func releaseOn(ctx context.Context, b interface {
	Begin(context.Context) (pgx.Tx, error)
}, key string, holder uuid.UUID) (bool, error) {
	tx, err := b.Begin(ctx)
	if err != nil {
		return false, fmt.Errorf("store: release begin: %w", err)
	}
	defer rollback(ctx, tx)
	q := dbgen.New(tx)
	r, err := q.ReleaseLease(ctx, dbgen.ReleaseLeaseParams{JobKey: key, Holder: pgUUID(holder), Budget: leaseIdleTimeout})
	if err != nil {
		return false, fmt.Errorf("store: release lease: %w", err)
	}
	if err := q.NotifyLease(ctx, key); err != nil {
		return false, fmt.Errorf("store: notify lease: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return false, fmt.Errorf("store: release commit: %w", err)
	}
	return r.Released, nil
}

// FencedTx runs fn in a transaction fenced by f (ADR-0073 §2, T11-011). ctx gets a 2 s deadline.
// The guard runs FIRST and takes a share lock on the lease row, so a takeover waits for this
// transaction; a refusal rolls back with core.ErrFenced. The guard also sets statement_timeout and
// idle_in_transaction_session_timeout to 2 s, whether it passes or not (bounding a share lock held by a
// stalled pass). Then the organisation is bound as in Tx, fn runs, and the transaction commits.
func (d *Db) FencedTx(ctx context.Context, org core.OrgID, f core.Fence, fn func(context.Context, *OrgTx) error) error {
	if org.IsZero() {
		return ErrNoOrg
	}
	ctx, cancel := context.WithTimeout(ctx, fencedBudget)
	defer cancel()
	return scrub(d.fencedTx(ctx, org, f, fn, d.binder()), d.password)
}

func (d *Db) fencedTx(ctx context.Context, org core.OrgID, f core.Fence, fn func(context.Context, *OrgTx) error,
	bind func(context.Context, pgx.Tx, core.OrgID) error) error {
	tx, err := d.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return fmt.Errorf("store: begin: %w", err)
	}
	committed := false
	defer func() {
		if !committed {
			rollback(ctx, tx)
		}
	}()
	q := dbgen.New(tx)
	g, err := q.GuardLease(ctx, dbgen.GuardLeaseParams{JobKey: f.JobKey, Holder: pgUUID(f.Holder), Fencing: f.Token, Budget: fencedBudgetSQL})
	if err != nil {
		return fmt.Errorf("store: lease guard: %w", err)
	}
	if !g.Held {
		return core.ErrFenced
	}
	if err := bind(ctx, tx, org); err != nil {
		return err
	}
	if err := fn(ctx, &OrgTx{tx: tx, q: q, org: org}); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("store: commit: %w", err)
	}
	committed = true
	return nil
}
