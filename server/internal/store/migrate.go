package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"path"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/migrations"
)

// MigrationLockID is the session advisory lock that serialises migrate runs on one database:
// 0x70756c7375730001 ("pulsus" + 1).
const MigrationLockID int64 = 8103502347670585345

// migrateMonthsAhead is how many months of audit leaves migrate creates after the current one.
const migrateMonthsAhead = 3

// schemaCreateGrants lists the roles other than the schema owner and pulsus_owner that hold
// CREATE on public: the check of migration 2, repeated on every run (plan #61 review r2 #1).
const schemaCreateGrants = `SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::pg_catalog.regrole::text END AS role
  FROM pg_catalog.pg_namespace n, pg_catalog.aclexplode(n.nspacl) a
 WHERE n.nspname = 'public' AND a.privilege_type = 'CREATE'
   AND a.grantee NOT IN (n.nspowner, 'pulsus_owner'::pg_catalog.regrole)
 ORDER BY 1`

// migrationLockWait bounds the wait for the lock; pg_try_advisory_lock is retried every second.
const migrationLockWait = 5 * time.Minute

// ErrSeedConfig matches (errors.Is) a seed-settings error returned by Migrate; its message is the
// configuration error itself.
var ErrSeedConfig = errors.New("seed configuration")

type seedConfigError struct{ err error }

func (e *seedConfigError) Error() string        { return e.err.Error() }
func (e *seedConfigError) Unwrap() error        { return e.err }
func (e *seedConfigError) Is(target error) bool { return target == ErrSeedConfig }

// MigrateOptions configure Migrate.
type MigrateOptions struct {
	DryRun bool
	FS     fs.FS // nil = migrations.FS
	// Seed returns the first organisation and binding (cfg.SeedSettings). It is called only when
	// install_state has no row; its error is returned wrapped so that errors.Is(err, ErrSeedConfig).
	Seed func() (core.BootstrapSeed, error)
	// Out receives progress: "waiting for migration lock", printed once. nil = discarded.
	Out io.Writer
	// AfterLock runs right after the lock is taken. Tests only; nil in production.
	AfterLock func()
	// SkipFollowUps leaves out the follow-up index build and constraint validation that run after
	// the migrations (an itest knob: the state right after a migration).
	SkipFollowUps bool
}

// MigrateResult reports what Migrate did, or in a dry run what it would do.
type MigrateResult struct {
	From, To          int64
	Applied, Pending  []string
	Seeded, WouldSeed bool
	Org               core.OrgID
}

// Migrate applies the pending migrations and the first-run seed as the owner role (T11-015). It
// takes MigrationLockID before reading anything and holds it through the migrations and the seed,
// so concurrent runs serialise and a run never acts on a schema version read before the lock.
// A database more than one version ahead is refused; one version ahead (N+1) is left alone.
// Seed settings are checked before anything is written, in dry runs too. Every run that is not
// a dry run, also one with nothing pending, then fails if a role other than pulsus_owner holds
// CREATE on public (schema_create_grant), and maintains the audit partitions three months ahead.
// A URL that does not parse returns ErrInvalidConnString; no returned error contains the password.
func Migrate(ctx context.Context, ownerURL string, o MigrateOptions) (MigrateResult, error) {
	cfg, err := pgx.ParseConfig(ownerURL)
	if err != nil {
		return MigrateResult{}, ErrInvalidConnString
	}
	res, err := migrate(ctx, cfg, ownerURL, o)
	return res, scrub(err, cfg.Password)
}

func migrate(ctx context.Context, cfg *pgx.ConnConfig, ownerURL string, o MigrateOptions) (MigrateResult, error) {
	fsys := o.FS
	if fsys == nil {
		fsys = migrations.FS
	}
	out := o.Out
	if out == nil {
		out = io.Discard
	}
	files, err := migrationFiles(fsys)
	if err != nil {
		return MigrateResult{}, err
	}
	latest := latestOf(files)

	cfg.RuntimeParams["application_name"] = "pulsus-dash"
	db := stdlib.OpenDB(*cfg)
	defer func() { _ = db.Close() }()
	if err := db.PingContext(ctx); err != nil {
		return MigrateResult{}, fmt.Errorf("postgres unreachable: %w", err)
	}

	lockConn, err := db.Conn(ctx)
	if err != nil {
		return MigrateResult{}, fmt.Errorf("postgres unreachable: %w", err)
	}
	defer func() { _ = lockConn.Close() }()
	if err := acquireLock(ctx, lockConn, out); err != nil {
		return MigrateResult{}, err
	}
	// A session lock: also released if the process dies.
	defer func() {
		_, _ = lockConn.ExecContext(context.WithoutCancel(ctx), "SELECT pg_advisory_unlock($1)", MigrationLockID)
	}()
	if o.AfterLock != nil {
		o.AfterLock()
	}

	v, err := lockedVersion(ctx, lockConn)
	if err != nil {
		return MigrateResult{}, err
	}
	if err := CheckMigrateSchema(v, latest); err != nil {
		return MigrateResult{}, err
	}
	seeded, err := isSeeded(ctx, lockConn)
	if err != nil {
		return MigrateResult{}, err
	}
	var seed core.BootstrapSeed
	if !seeded {
		if o.Seed == nil {
			return MigrateResult{}, &seedConfigError{errors.New("store: no seed settings for an unseeded database")}
		}
		if seed, err = o.Seed(); err != nil {
			return MigrateResult{}, &seedConfigError{err}
		}
	}

	res := MigrateResult{From: v, To: v, WouldSeed: !seeded}
	for _, f := range files {
		if f.Version > v {
			res.Pending = append(res.Pending, f.Name)
		}
	}
	if o.DryRun {
		return res, nil
	}

	if v <= latest && len(res.Pending) > 0 {
		// No goose session locker: this function already holds the migration lock.
		p, err := goose.NewProvider(goose.DialectPostgres, db, fsys, goose.WithDisableGlobalRegistry(true))
		if err != nil {
			return res, fmt.Errorf("store: migrations: %w", err)
		}
		results, err := p.Up(ctx)
		for _, r := range results {
			if r.Error == nil {
				res.Applied = append(res.Applied, path.Base(r.Source.Path))
			}
		}
		if err != nil {
			return res, fmt.Errorf("store: migrate: %w", err)
		}
		if res.To, err = lockedVersion(ctx, lockConn); err != nil {
			return res, err
		}
	}

	if err := checkSchemaCreate(ctx, db); err != nil {
		return res, err
	}
	if _, err := db.ExecContext(ctx, "SELECT * FROM public.pulsus_audit_partitions_maintain($1)", migrateMonthsAhead); err != nil {
		return res, fmt.Errorf("store: audit partitions: %w", err)
	}
	// The alerting leaves (#569), when the schema has the function (an older migration set, as the
	// old-binary gates run, does not).
	var alerting bool
	if err := db.QueryRowContext(ctx, "SELECT to_regprocedure('public.pulsus_alerting_partitions_maintain()') IS NOT NULL").Scan(&alerting); err != nil {
		return res, fmt.Errorf("store: alerting partitions: %w", err)
	}
	if alerting {
		if _, err := db.ExecContext(ctx, "SELECT * FROM public.pulsus_alerting_partitions_maintain()"); err != nil {
			return res, fmt.Errorf("store: alerting partitions: %w", err)
		}
	}
	if !o.SkipFollowUps {
		if err := ensureFollowUpIndexes(ctx, db); err != nil {
			return res, err
		}
	}

	if !seeded {
		org, wrote, err := seedBootstrap(ctx, ownerURL, seed)
		if err != nil {
			return res, err
		}
		res.Seeded, res.Org = wrote, org
	}
	return res, nil
}

// checkSchemaCreate fails when a role other than pulsus_owner may create objects in public, where
// it could plant a relation the audit partition function would trust.
func checkSchemaCreate(ctx context.Context, db *sql.DB) error {
	rows, err := db.QueryContext(ctx, schemaCreateGrants)
	if err != nil {
		return fmt.Errorf("store: schema privileges: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var roles []string
	for rows.Next() {
		var r string
		if err := rows.Scan(&r); err != nil {
			return fmt.Errorf("store: schema privileges: %w", err)
		}
		roles = append(roles, r)
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("store: schema privileges: %w", err)
	}
	if len(roles) > 0 {
		return fmt.Errorf("schema_create_grant: roles other than pulsus_owner hold CREATE on schema public: %s", strings.Join(roles, ", "))
	}
	return nil
}

func acquireLock(ctx context.Context, conn *sql.Conn, out io.Writer) error {
	deadline := time.Now().Add(migrationLockWait)
	waiting := false
	for {
		var ok bool
		if err := conn.QueryRowContext(ctx, "SELECT pg_try_advisory_lock($1)", MigrationLockID).Scan(&ok); err != nil {
			return fmt.Errorf("store: migration lock: %w", err)
		}
		if ok {
			return nil
		}
		if !waiting {
			_, _ = fmt.Fprintln(out, "waiting for migration lock")
			waiting = true
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("timed out after %s waiting for the migration lock", migrationLockWait)
		}
		t := time.NewTimer(time.Second)
		select {
		case <-ctx.Done():
			t.Stop()
			return ctx.Err()
		case <-t.C:
		}
	}
}

// lockedVersion reads the applied schema version without creating anything (0 = no goose table).
func lockedVersion(ctx context.Context, conn *sql.Conn) (int64, error) {
	var present bool
	if err := conn.QueryRowContext(ctx, "SELECT to_regclass('public.goose_db_version') IS NOT NULL").Scan(&present); err != nil {
		return 0, fmt.Errorf("store: schema version: %w", err)
	}
	if !present {
		return 0, nil
	}
	var v int64
	if err := conn.QueryRowContext(ctx, "SELECT COALESCE(max(version_id), 0) FROM goose_db_version WHERE is_applied").Scan(&v); err != nil {
		return 0, fmt.Errorf("store: schema version: %w", err)
	}
	return v, nil
}

func isSeeded(ctx context.Context, conn *sql.Conn) (bool, error) {
	var present bool
	if err := conn.QueryRowContext(ctx, "SELECT to_regclass('public.install_state') IS NOT NULL").Scan(&present); err != nil {
		return false, fmt.Errorf("store: install state: %w", err)
	}
	if !present {
		return false, nil
	}
	var seeded bool
	if err := conn.QueryRowContext(ctx, "SELECT EXISTS (SELECT 1 FROM install_state)").Scan(&seeded); err != nil {
		return false, fmt.Errorf("store: install state: %w", err)
	}
	return seeded, nil
}

// ensureFollowUpIndexes builds the indexes a migration leaves to migrate's maintenance (T11-013,
// note of 2026-12-04): built CONCURRENTLY, outside any transaction, so no writer is blocked and
// the migration that needs it stays metadata only, within the previous binary's N+1 window.
// Queries are correct without them, only slower. An INVALID leftover of a failed build is dropped
// and built again; a valid one is left alone. notify_alerts_key (#575) is built once the schema
// has notification policies, and migration 17's NOT VALID route_ids CHECK is validated. Then the
// pipeline watchdog's unique fallback index (#577, ensurePipelineFollowUps).
func ensureFollowUpIndexes(ctx context.Context, db *sql.DB) error {
	if err := ensureRoutingFollowUps(ctx, db); err != nil {
		return err
	}
	return ensurePipelineFollowUps(ctx, db)
}

// ensureRoutingFollowUps is #575's step: notify_alerts_key and the route_ids CHECK.
func ensureRoutingFollowUps(ctx context.Context, db *sql.DB) error {
	var routing bool
	if err := db.QueryRowContext(ctx, "SELECT to_regclass('public.notification_policies') IS NOT NULL").Scan(&routing); err != nil {
		return fmt.Errorf("store: follow-up indexes: %w", err)
	}
	if !routing {
		return nil
	}
	conn, err := db.Conn(ctx)
	if err != nil {
		return fmt.Errorf("store: follow-up indexes: %w", err)
	}
	defer func() { _ = conn.Close() }()
	var valid sql.NullBool
	err = conn.QueryRowContext(ctx, `SELECT i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
		JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'notify_alerts_key'`).Scan(&valid)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return fmt.Errorf("store: follow-up indexes: %w", err)
	}
	// The route_ids CHECK added NOT VALID by migration 17: validated in its own transaction (a
	// scan under SHARE UPDATE EXCLUSIVE, which blocks no writer); validating twice is harmless.
	var pending bool
	if err := conn.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'notify_alerts_route_ids_check'
		AND conrelid = 'public.notify_alerts'::regclass AND NOT convalidated)`).Scan(&pending); err != nil {
		return fmt.Errorf("store: follow-up constraint: %w", err)
	}
	if pending {
		for _, q := range []string{"SET lock_timeout = '1min'", "ALTER TABLE public.notify_alerts VALIDATE CONSTRAINT notify_alerts_route_ids_check",
			"RESET lock_timeout"} {
			if _, err := conn.ExecContext(ctx, q); err != nil {
				return fmt.Errorf("store: follow-up constraint notify_alerts_route_ids_check: %w", err)
			}
		}
	}
	if valid.Valid && valid.Bool {
		return nil
	}
	stmts := []string{"SET lock_timeout = '1min'", "SET statement_timeout = '30min'"}
	if valid.Valid { // an INVALID leftover
		stmts = append(stmts, "DROP INDEX CONCURRENTLY IF EXISTS public.notify_alerts_key")
	}
	stmts = append(stmts, "CREATE INDEX CONCURRENTLY IF NOT EXISTS notify_alerts_key ON public.notify_alerts (org_id, alert_key)",
		"RESET statement_timeout", "RESET lock_timeout")
	for _, q := range stmts {
		if _, err := conn.ExecContext(ctx, q); err != nil {
			return fmt.Errorf("store: follow-up index notify_alerts_key: %w", err)
		}
	}
	return nil
}

// The pipeline watchdog's follow-up index (#577): the steps below share the follow-up helpers.
const (
	followUpLockTimeout      = "1min"
	followUpStatementTimeout = "30min"
)

// ensurePipelineFollowUps runs the pipeline watchdog's follow-up steps on one connection of db,
// under the follow-up lock and statement timeouts.
func ensurePipelineFollowUps(ctx context.Context, db *sql.DB) error {
	conn, err := db.Conn(ctx)
	if err != nil {
		return fmt.Errorf("store: follow-up indexes: %w", err)
	}
	defer func() { _ = conn.Close() }()
	for _, q := range []string{"SET lock_timeout = '" + followUpLockTimeout + "'", "SET statement_timeout = '" + followUpStatementTimeout + "'"} {
		if _, err := conn.ExecContext(ctx, q); err != nil {
			return fmt.Errorf("store: follow-up indexes: %w", err)
		}
	}
	defer func() {
		_, _ = conn.ExecContext(context.WithoutCancel(ctx), "RESET lock_timeout")
		_, _ = conn.ExecContext(context.WithoutCancel(ctx), "RESET statement_timeout")
	}()
	return ensureContactFallback(ctx, conn)
}

// relExists reports whether public.<name> exists.
func relExists(ctx context.Context, conn *sql.Conn, name string) (bool, error) {
	var ok bool
	if err := conn.QueryRowContext(ctx, "SELECT to_regclass($1) IS NOT NULL", "public."+name).Scan(&ok); err != nil {
		return false, fmt.Errorf("store: follow-up indexes: %w", err)
	}
	return ok, nil
}

// indexState is an index's validity and definition; found is false when public.<name> is absent.
func indexState(ctx context.Context, conn *sql.Conn, name string) (found, valid bool, def string, err error) {
	err = conn.QueryRowContext(ctx, `SELECT i.indisvalid, pg_catalog.pg_get_indexdef(i.indexrelid) FROM pg_catalog.pg_index i
		WHERE i.indexrelid = to_regclass($1)`, "public."+name).Scan(&valid, &def)
	switch {
	case errors.Is(err, sql.ErrNoRows):
		return false, false, "", nil
	case err != nil:
		return false, false, "", fmt.Errorf("store: follow-up index %s: %w", name, err)
	}
	return true, valid, def, nil
}

// ensurePlainIndex keeps one concurrently built index: create is its CREATE [UNIQUE] INDEX
// CONCURRENTLY IF NOT EXISTS statement and want its pg_get_indexdef.
func ensurePlainIndex(ctx context.Context, conn *sql.Conn, name, create, want string) error {
	found, valid, def, err := indexState(ctx, conn, name)
	if err != nil || (found && valid && def == want) {
		return err
	}
	if found {
		if _, err := conn.ExecContext(ctx, "DROP INDEX CONCURRENTLY IF EXISTS public."+name); err != nil {
			return fmt.Errorf("store: follow-up index %s: %w", name, err)
		}
	}
	if _, err := conn.ExecContext(ctx, create); err != nil {
		return fmt.Errorf("store: follow-up index %s: %w", name, err)
	}
	if found, valid, def, err = indexState(ctx, conn, name); err != nil {
		return err
	}
	if !found || !valid || def != want {
		return fmt.Errorf("store: follow-up index %s is not valid after its build", name)
	}
	return nil
}

// ensureContactFallback: one live fallback contact point per organisation (#577, T16-017), once the
// schema has the pipeline watchdog. The API checks it under the organisation's contact-point flag
// lock; this index is the database's guarantee (a 23505 maps to fallback_taken).
func ensureContactFallback(ctx context.Context, conn *sql.Conn) error {
	if ok, err := relExists(ctx, conn, "pipeline_lanes"); err != nil || !ok {
		return err
	}
	return ensurePlainIndex(ctx, conn, "contact_points_fallback",
		"CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS contact_points_fallback ON public.contact_points (org_id) WHERE is_fallback AND deleted_at IS NULL",
		"CREATE UNIQUE INDEX contact_points_fallback ON public.contact_points USING btree (org_id) WHERE (is_fallback AND (deleted_at IS NULL))")
}
