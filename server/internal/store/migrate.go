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

	"github.com/google/uuid"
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
	// bindDefaults seeds with the default classes' binding (a schema before migration 25): set
	// only by tests (BindDefaultsForTest, itest builds).
	bindDefaults bool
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
		org, wrote, err := seedBootstrap(ctx, ownerURL, seed, o.bindDefaults)
		if err != nil {
			return res, err
		}
		res.Seeded, res.Org = wrote, org
	}
	if !res.Seeded {
		// The organisation an earlier run seeded: migrate prints its id every time (#763).
		var id uuid.UUID
		if err := lockConn.QueryRowContext(ctx, "SELECT bootstrap_org_id::text FROM install_state").Scan(&id); err != nil {
			return res, fmt.Errorf("store: install state: %w", err)
		}
		res.Org = core.OrgID(id)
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

// Follow-up indexes (T11-013, notes of #575 and #576): the indexes a migration leaves to migrate
// because their table may already hold rows, and the NOT VALID constraints it leaves to validate. They are built CONCURRENTLY, outside any transaction, after
// the migrations and the partition maintenance, so no writer is blocked and the migration stays
// metadata only within the previous binary's N+1 window. Queries are correct without them, only
// slower. Each step is idempotent: a valid index of the expected definition is left alone, and
// an INVALID leftover of a failed build (or one of another definition) is dropped and built again.
// A step whose table is absent (an older migration set) does nothing. MigrateOptions.SkipFollowUps
// leaves them all out.
const (
	followUpLockTimeout      = "1min"
	followUpStatementTimeout = "30min"
)

// followUps are the steps, in order.
var followUps = []func(ctx context.Context, conn *sql.Conn) error{validateRouteIDs, ensureNotifyAlertsKey, ensureInstancesActive, ensureTransitionsRule, ensureContactFallback,
	ensureContactHeartbeat, validateRuleAuthorName, validateRuleLinkCheckedHead, ensureIncidentMemberActive, ensureIncidentsMerged,
	ensureOwnerRouting, ensureTransitionsOpen, ensureDeliveriesGroup, ensureSilences, validateSavedQueryLang}

// The locks that hold others up (#851). A statement that waits for a lock on a table's parent, or on an index
// that writes use, makes every later write wait behind it, also the results of messages that were sent: a
// claim can run out, and the message goes out twice. So it waits briefly, lets the others pass and tries
// again. CONCURRENTLY and VALIDATE hold nobody up, and wait for followUpLockTimeout.
const (
	// Over PostgreSQL's default deadlock_timeout of 1 s, at which a waiting statement cancels an autovacuum in its way.
	briefLockTimeout = "1500ms"
	briefLockPause   = 2 * time.Second
	briefLockLimit   = 5 * time.Minute
)

// briefLock runs the statements of one follow-up index that hold others up. limit bounds all their tries.
type briefLock struct {
	conn  *sql.Conn
	limit time.Duration
	tried time.Duration
}

func (b *briefLock) exec(ctx context.Context, q string) (err error) {
	if _, err := b.conn.ExecContext(ctx, "SET lock_timeout = '"+briefLockTimeout+"'"); err != nil {
		return err
	}
	defer func() {
		if _, rerr := b.conn.ExecContext(context.WithoutCancel(ctx), "SET lock_timeout = '"+followUpLockTimeout+"'"); err == nil {
			err = rerr
		}
	}()
	for {
		start := time.Now()
		_, err := b.conn.ExecContext(ctx, q)
		if SQLState(err) != "55P03" {
			return err
		}
		if b.tried += time.Since(start) + briefLockPause; b.tried >= b.limit {
			return fmt.Errorf("gave up after %s of tries: another transaction keeps its lock on the table. Nothing is broken, but the index is missing: "+
				"run migrate again when that transaction has ended (%s): %w", b.limit, q, err)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(briefLockPause):
		}
	}
}

// ensureFollowUpIndexes runs every follow-up step on one connection of db.
func ensureFollowUpIndexes(ctx context.Context, db *sql.DB) error {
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
	for _, step := range followUps {
		if err := step(ctx, conn); err != nil {
			return err
		}
	}
	return nil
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

// ensurePlainIndex keeps one concurrently built index: create is its CREATE INDEX CONCURRENTLY IF
// NOT EXISTS statement and want its pg_get_indexdef.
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

// validateRouteIDs validates the route_ids CHECK migration 17 adds NOT VALID (#575): a scan under
// SHARE UPDATE EXCLUSIVE, which blocks no writer; validating twice is harmless.
func validateRouteIDs(ctx context.Context, conn *sql.Conn) error {
	if ok, err := relExists(ctx, conn, "notification_policies"); err != nil || !ok {
		return err
	}
	var pending bool
	if err := conn.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'notify_alerts_route_ids_check'
		AND conrelid = 'public.notify_alerts'::regclass AND NOT convalidated)`).Scan(&pending); err != nil {
		return fmt.Errorf("store: follow-up constraint: %w", err)
	}
	if !pending {
		return nil
	}
	if _, err := conn.ExecContext(ctx, "ALTER TABLE public.notify_alerts VALIDATE CONSTRAINT notify_alerts_route_ids_check"); err != nil {
		return fmt.Errorf("store: follow-up constraint notify_alerts_route_ids_check: %w", err)
	}
	return nil
}

// ensureNotifyAlertsKey: the routed dispatcher's alert-key index (#575), once the schema has
// notification policies.
func ensureNotifyAlertsKey(ctx context.Context, conn *sql.Conn) error {
	if ok, err := relExists(ctx, conn, "notification_policies"); err != nil || !ok {
		return err
	}
	return ensurePlainIndex(ctx, conn, "notify_alerts_key",
		"CREATE INDEX CONCURRENTLY IF NOT EXISTS notify_alerts_key ON public.notify_alerts (org_id, alert_key)",
		"CREATE INDEX notify_alerts_key ON public.notify_alerts USING btree (org_id, alert_key)")
}

// ensureInstancesActive: the default instance list's partial index (#576).
func ensureInstancesActive(ctx context.Context, conn *sql.Conn) error {
	if ok, err := relExists(ctx, conn, "alert_instances"); err != nil || !ok {
		return err
	}
	return ensurePlainIndex(ctx, conn, "alert_instances_active",
		"CREATE INDEX CONCURRENTLY IF NOT EXISTS alert_instances_active ON public.alert_instances (org_id, rule_id, labels_hash) WHERE state <> 'normal'",
		"CREATE INDEX alert_instances_active ON public.alert_instances USING btree (org_id, rule_id, labels_hash) WHERE (state <> 'normal'::text)")
}

// ensureIncidentMemberActive: the feed rows' incident lookup (#695): an instance's active
// membership, once the schema has the incident API.
func ensureIncidentMemberActive(ctx context.Context, conn *sql.Conn) error {
	if ok, err := relExists(ctx, conn, "incident_alerts"); err != nil || !ok {
		return err
	}
	return ensurePlainIndex(ctx, conn, "incident_alerts_member_active",
		"CREATE INDEX CONCURRENTLY IF NOT EXISTS incident_alerts_member_active ON public.incident_alerts (org_id, rule_id, labels_hash) WHERE active",
		"CREATE INDEX incident_alerts_member_active ON public.incident_alerts USING btree (org_id, rule_id, labels_hash) WHERE active")
}

// ensureIncidentsMerged: the merged incidents' re-pointing (#693, RepointMerged), once the schema
// has the incident merges.
func ensureIncidentsMerged(ctx context.Context, conn *sql.Conn) error {
	if ok, err := relExists(ctx, conn, "incident_origin_results"); err != nil || !ok {
		return err
	}
	return ensurePlainIndex(ctx, conn, "incidents_merged",
		"CREATE INDEX CONCURRENTLY IF NOT EXISTS incidents_merged ON public.incidents (org_id, merged_into) WHERE merged_into IS NOT NULL",
		"CREATE INDEX incidents_merged ON public.incidents USING btree (org_id, merged_into) WHERE (merged_into IS NOT NULL)")
}

// ensureOwnerRouting: owner-of-origin routing's indexes (#703), once the schema has its gated rows:
// the gated claim branch's (org_id, gate_due_at), the pending owner jobs and the digest members by
// lineage (the retention keeps a superseded lineage while one of them is pending).
func ensureOwnerRouting(ctx context.Context, conn *sql.Conn) error {
	var ok bool
	if err := conn.QueryRowContext(ctx, "SELECT to_regprocedure('public.pulsus_gate_owner_job()') IS NOT NULL").Scan(&ok); err != nil {
		return fmt.Errorf("store: follow-up indexes: %w", err)
	}
	if !ok {
		return nil
	}
	for _, x := range []struct{ name, create, want string }{
		{"delivery_jobs_gate_due",
			"CREATE INDEX CONCURRENTLY IF NOT EXISTS delivery_jobs_gate_due ON public.delivery_jobs (org_id, gate_due_at) WHERE gate_due_at IS NOT NULL AND done_at IS NULL",
			"CREATE INDEX delivery_jobs_gate_due ON public.delivery_jobs USING btree (org_id, gate_due_at) WHERE ((gate_due_at IS NOT NULL) AND (done_at IS NULL))"},
		{"delivery_jobs_lineage",
			"CREATE INDEX CONCURRENTLY IF NOT EXISTS delivery_jobs_lineage ON public.delivery_jobs (org_id, lineage_id) WHERE lineage_id IS NOT NULL AND done_at IS NULL",
			"CREATE INDEX delivery_jobs_lineage ON public.delivery_jobs USING btree (org_id, lineage_id) WHERE ((lineage_id IS NOT NULL) AND (done_at IS NULL))"},
		{"notify_digest_members_lineage",
			"CREATE INDEX CONCURRENTLY IF NOT EXISTS notify_digest_members_lineage ON public.notify_digest_members (org_id, lineage_id) WHERE lineage_id IS NOT NULL",
			"CREATE INDEX notify_digest_members_lineage ON public.notify_digest_members USING btree (org_id, lineage_id) WHERE (lineage_id IS NOT NULL)"},
	} {
		if err := ensurePlainIndex(ctx, conn, x.name, x.create, x.want); err != nil {
			return err
		}
	}
	return nil
}

// ensureSilences (ADR-0098), once the schema has silences: an alert's open copies in every group, the groups to look
// at when a mute may have gone, the claim that takes the messages after a mute last, and the two CHECKs that migration
// 53 adds NOT VALID.
func ensureSilences(ctx context.Context, conn *sql.Conn) error {
	if ok, err := relExists(ctx, conn, "silences"); err != nil || !ok {
		return err
	}
	for _, x := range []struct{ name, create, want string }{
		{"notify_alerts_open",
			"CREATE INDEX CONCURRENTLY IF NOT EXISTS notify_alerts_open ON public.notify_alerts (org_id, alert_key) WHERE ends_at IS NULL",
			"CREATE INDEX notify_alerts_open ON public.notify_alerts USING btree (org_id, alert_key) WHERE (ends_at IS NULL)"},
		{"notify_groups_look",
			"CREATE INDEX CONCURRENTLY IF NOT EXISTS notify_groups_look ON public.notify_groups (org_id, look_at) WHERE look_at IS NOT NULL",
			"CREATE INDEX notify_groups_look ON public.notify_groups USING btree (org_id, look_at) WHERE (look_at IS NOT NULL)"},
		{"delivery_jobs_claim",
			"CREATE INDEX CONCURRENTLY IF NOT EXISTS delivery_jobs_claim ON public.delivery_jobs (org_id, after_mute, (coalesce(send_at, due_at))) WHERE done_at IS NULL",
			"CREATE INDEX delivery_jobs_claim ON public.delivery_jobs USING btree (org_id, after_mute, COALESCE(send_at, due_at)) WHERE (done_at IS NULL)"},
	} {
		if err := ensurePlainIndex(ctx, conn, x.name, x.create, x.want); err != nil {
			return err
		}
	}
	// What a digest told, for the one rule of the order (ADR-0086 §10): the jobs without a lane of an integration, by their end.
	if err := ensurePlainIndex(ctx, conn, "delivery_jobs_digests",
		"CREATE INDEX CONCURRENTLY IF NOT EXISTS delivery_jobs_digests ON public.delivery_jobs (org_id, contact_point_id, integration_uid, done_at) WHERE order_key IS NULL",
		"CREATE INDEX delivery_jobs_digests ON public.delivery_jobs USING btree (org_id, contact_point_id, integration_uid, done_at) WHERE (order_key IS NULL)"); err != nil {
		return err
	}
	for _, c := range []struct{ table, name string }{{"nflog", "nflog_reason_check"}, {"notify_digests", "notify_digests_cause_check"}} {
		if err := validateConstraint(ctx, conn, c.table, c.name); err != nil {
			return err
		}
	}
	return nil
}

// The rule history's index (#576): ON ONLY the parent and the class parent, built concurrently on
// each leaf and attached.
const (
	transitionsRuleCols   = "(org_id, rule_id, at, id)"
	transitionsRuleParent = "alert_transitions_rule"
	transitionsRuleClass  = "alert_transitions_r13_rule"
)

// ensureTransitionsRule keeps alert_transitions_rule: the parent and class-parent indexes are
// created ON ONLY (metadata), each leaf without an attached index gets one built concurrently
// (an existing unattached or invalid one of that name is replaced) and attached, and the step fails
// unless the parent index ends valid. A leaf created later inherits the index.
func ensureTransitionsRule(ctx context.Context, conn *sql.Conn) error {
	if ok, err := relExists(ctx, conn, "alert_transitions_r13"); err != nil || !ok {
		return err
	}
	brief := &briefLock{conn: conn, limit: briefLockLimit}
	wantParent := "CREATE INDEX " + transitionsRuleParent + " ON ONLY public.alert_transitions USING btree " + transitionsRuleCols
	found, valid, def, err := indexState(ctx, conn, transitionsRuleParent)
	if err != nil || (found && valid && def == wantParent) {
		return err
	}
	if found && def != wantParent {
		// Another definition under the name: dropped with its attached children.
		if err := brief.exec(ctx, "DROP INDEX IF EXISTS public."+transitionsRuleParent); err != nil {
			return fmt.Errorf("store: follow-up index %s: %w", transitionsRuleParent, err)
		}
	}
	for _, q := range []string{
		"CREATE INDEX IF NOT EXISTS " + transitionsRuleParent + " ON ONLY public.alert_transitions " + transitionsRuleCols,
		"CREATE INDEX IF NOT EXISTS " + transitionsRuleClass + " ON ONLY public.alert_transitions_r13 " + transitionsRuleCols,
	} {
		if err := brief.exec(ctx, q); err != nil {
			return fmt.Errorf("store: follow-up index %s: %w", transitionsRuleParent, err)
		}
	}
	if err := attachIndex(ctx, brief, transitionsRuleParent, transitionsRuleClass); err != nil {
		return err
	}
	leaves, err := unindexedPartitions(ctx, conn, "alert_transitions_r13", transitionsRuleClass)
	if err != nil {
		return err
	}
	for _, leaf := range leaves {
		idx := leaf + "_rule_idx"
		if len(idx) > 63 {
			return fmt.Errorf("store: follow-up index on %s: the name %s is too long", leaf, idx)
		}
		for _, q := range []string{"DROP INDEX CONCURRENTLY IF EXISTS public." + idx,
			"CREATE INDEX CONCURRENTLY " + idx + " ON public." + leaf + " " + transitionsRuleCols} {
			if _, err := conn.ExecContext(ctx, q); err != nil {
				return fmt.Errorf("store: follow-up index %s: %w", idx, err)
			}
		}
		if err := attachIndex(ctx, brief, transitionsRuleClass, idx); err != nil {
			return err
		}
	}
	if _, valid, _, err = indexState(ctx, conn, transitionsRuleParent); err != nil {
		return err
	}
	if !valid {
		return fmt.Errorf("store: follow-up index %s is not valid after its build", transitionsRuleParent)
	}
	return nil
}

// attachIndex attaches public.child to public.parent unless it is attached already.
func attachIndex(ctx context.Context, b *briefLock, parent, child string) error {
	var attached bool
	if err := b.conn.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits
		WHERE inhrelid = to_regclass($1) AND inhparent = to_regclass($2))`, "public."+child, "public."+parent).Scan(&attached); err != nil {
		return fmt.Errorf("store: follow-up index %s: %w", child, err)
	}
	if attached {
		return nil
	}
	if err := b.exec(ctx, "ALTER INDEX public."+parent+" ATTACH PARTITION public."+child); err != nil {
		return fmt.Errorf("store: follow-up index %s: %w", child, err)
	}
	return nil
}

// classIndex is an index of a table that is partitioned by retention class and then by month: on is what
// it is created on and def how pg_get_indexdef prints that. A class parent's index is named
// <class><suffix> and a leaf's <leaf><suffix>_idx.
type classIndex struct{ table, name, suffix, on, def string }

// transitionsOpen: the alert event list's index (#792 §3.1, T11 §4.13.6): the rows that begin an event, by
// time.
var transitionsOpen = classIndex{"alert_transitions", "alert_transitions_open", "_open",
	"(org_id, at, id) WHERE kind = 'state' AND to_state IN ('firing','nodata','error')",
	"(org_id, at, id) WHERE ((kind = 'state'::text) AND (to_state = ANY (ARRAY['firing'::text, 'nodata'::text, 'error'::text])))"}

// deliveriesGroup: a group's own attempts at a contact point (#851, ToldInGroup). The status is left out: an
// attempt's changes once, and an update that changes no indexed column writes no index.
var deliveriesGroup = classIndex{"notification_deliveries", "notification_deliveries_group", "_group",
	"(org_id, contact_point_id, group_key, at)", "(org_id, contact_point_id, group_key, at)"}

func ensureTransitionsOpen(ctx context.Context, conn *sql.Conn) error {
	return ensureClassIndex(ctx, conn, transitionsOpen)
}

func ensureDeliveriesGroup(ctx context.Context, conn *sql.Conn) error {
	return ensureClassIndex(ctx, conn, deliveriesGroup)
}

// ensureClassIndex keeps x: on the parent and on every class parent ON ONLY (metadata, under a short
// lock), and on each leaf built concurrently and attached; an unattached or invalid leaf index of its name
// is replaced, and the step fails unless the parent index ends valid. Leaves and classes created later
// inherit it.
func ensureClassIndex(ctx context.Context, conn *sql.Conn, x classIndex) error {
	if ok, err := relExists(ctx, conn, x.table); err != nil || !ok {
		return err
	}
	brief := &briefLock{conn: conn, limit: briefLockLimit}
	fail := func(err error) error { return fmt.Errorf("store: follow-up index %s: %w", x.name, err) }
	want := "CREATE INDEX " + x.name + " ON ONLY public." + x.table + " USING btree " + x.def
	found, valid, def, err := indexState(ctx, conn, x.name)
	if err != nil || (found && valid && def == want) {
		return err
	}
	if found && def != want {
		// Another definition under the name: dropped with its attached children.
		if err := brief.exec(ctx, "DROP INDEX IF EXISTS public."+x.name); err != nil {
			return fail(err)
		}
	}
	if err := brief.exec(ctx, "CREATE INDEX IF NOT EXISTS "+x.name+" ON ONLY public."+x.table+" "+x.on); err != nil {
		return fail(err)
	}
	classes, err := unindexedPartitions(ctx, conn, x.table, x.name)
	if err != nil {
		return err
	}
	for _, c := range classes {
		if err := brief.exec(ctx, "CREATE INDEX IF NOT EXISTS "+c+x.suffix+" ON ONLY public."+c+" "+x.on); err != nil {
			return fail(err)
		}
		if err := attachIndex(ctx, brief, x.name, c+x.suffix); err != nil {
			return err
		}
	}
	// Each class's index, by whatever name it has: one made for a new class is named by the database.
	rows, err := indexPartitions(ctx, conn, x.name)
	if err != nil {
		return err
	}
	for _, c := range rows {
		leaves, err := unindexedPartitions(ctx, conn, c.table, c.index)
		if err != nil {
			return err
		}
		for _, leaf := range leaves {
			idx := leaf + x.suffix + "_idx"
			for _, q := range []string{"DROP INDEX CONCURRENTLY IF EXISTS public." + idx, "CREATE INDEX CONCURRENTLY " + idx + " ON public." + leaf + " " + x.on} {
				if _, err := conn.ExecContext(ctx, q); err != nil {
					return fail(err)
				}
			}
			if err := attachIndex(ctx, brief, c.index, idx); err != nil {
				return err
			}
		}
	}
	if _, valid, _, err = indexState(ctx, conn, x.name); err != nil {
		return err
	}
	if !valid {
		return fail(errors.New("not valid after its build"))
	}
	return nil
}

// unindexedPartitions lists the partitions of public.table that have no index attached under
// public.index.
func unindexedPartitions(ctx context.Context, conn *sql.Conn, table, index string) ([]string, error) {
	rows, err := conn.QueryContext(ctx, `SELECT c.relname FROM pg_catalog.pg_inherits l JOIN pg_catalog.pg_class c ON c.oid = l.inhrelid
		WHERE l.inhparent = to_regclass($1) AND NOT EXISTS (
		  SELECT 1 FROM pg_catalog.pg_inherits x JOIN pg_catalog.pg_index i ON i.indexrelid = x.inhrelid
		  WHERE x.inhparent = to_regclass($2) AND i.indrelid = l.inhrelid)
		ORDER BY 1`, "public."+table, "public."+index)
	if err != nil {
		return nil, fmt.Errorf("store: follow-up index partitions of %s: %w", table, err)
	}
	defer func() { _ = rows.Close() }()
	var out []string
	for rows.Next() {
		var n string
		if err := rows.Scan(&n); err != nil {
			return nil, fmt.Errorf("store: follow-up index partitions of %s: %w", table, err)
		}
		out = append(out, n)
	}
	return out, rows.Err()
}

// indexPartition is an index attached under another, and its table.
type indexPartition struct{ index, table string }

// indexPartitions lists the indexes attached directly under public.index.
func indexPartitions(ctx context.Context, conn *sql.Conn, index string) ([]indexPartition, error) {
	rows, err := conn.QueryContext(ctx, `SELECT ic.relname, tc.relname FROM pg_catalog.pg_inherits x JOIN pg_catalog.pg_index i ON i.indexrelid = x.inhrelid
		JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid JOIN pg_catalog.pg_class tc ON tc.oid = i.indrelid
		WHERE x.inhparent = to_regclass($1) ORDER BY tc.relname`, "public."+index)
	if err != nil {
		return nil, fmt.Errorf("store: follow-up index %s: %w", index, err)
	}
	defer func() { _ = rows.Close() }()
	var out []indexPartition
	for rows.Next() {
		var p indexPartition
		if err := rows.Scan(&p.index, &p.table); err != nil {
			return nil, fmt.Errorf("store: follow-up index %s: %w", index, err)
		}
		out = append(out, p)
	}
	return out, rows.Err()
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

// ensureContactHeartbeat (#645, T11 §4.6), once the schema has the heartbeat: one live heartbeat
// contact point per organisation (the API checks it under the contact-point flag lock; a 23505 on
// this index maps to heartbeat_taken), the workers' claim order over coalesce(send_at, due_at), and
// the three CHECKs migration 21 adds NOT VALID.
func ensureContactHeartbeat(ctx context.Context, conn *sql.Conn) error {
	if ok, err := relExists(ctx, conn, "heartbeat_state"); err != nil || !ok {
		return err
	}
	if err := ensurePlainIndex(ctx, conn, "contact_points_heartbeat",
		"CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS contact_points_heartbeat ON public.contact_points (org_id) WHERE is_heartbeat AND deleted_at IS NULL",
		"CREATE UNIQUE INDEX contact_points_heartbeat ON public.contact_points USING btree (org_id) WHERE (is_heartbeat AND (deleted_at IS NULL))"); err != nil {
		return err
	}
	if err := ensurePlainIndex(ctx, conn, "delivery_jobs_ready",
		"CREATE INDEX CONCURRENTLY IF NOT EXISTS delivery_jobs_ready ON public.delivery_jobs (org_id, (coalesce(send_at, due_at))) WHERE done_at IS NULL",
		"CREATE INDEX delivery_jobs_ready ON public.delivery_jobs USING btree (org_id, COALESCE(send_at, due_at)) WHERE (done_at IS NULL)"); err != nil {
		return err
	}
	for _, c := range []struct{ table, name string }{{"contact_points", "contact_points_heartbeat_not_fallback"},
		{"delivery_jobs", "delivery_jobs_parked"}, {"notify_groups", "notify_groups_no_heartbeat"}} {
		if err := validateConstraint(ctx, conn, c.table, c.name); err != nil {
			return err
		}
	}
	return nil
}

// validateRuleAuthorName (#530 §3.7) validates the author name CHECK migration 24 adds NOT VALID.
func validateRuleAuthorName(ctx context.Context, conn *sql.Conn) error {
	return validateConstraint(ctx, conn, "alert_rule_versions", "alert_rule_versions_author_name_len")
}

// validateRuleLinkCheckedHead (#579) validates the two checked-head CHECKs migration 27 adds NOT
// VALID.
func validateRuleLinkCheckedHead(ctx context.Context, conn *sql.Conn) error {
	for _, name := range []string{"alert_rule_links_checked_version", "alert_rule_links_checked_head"} {
		if err := validateConstraint(ctx, conn, "alert_rule_links", name); err != nil {
			return err
		}
	}
	return nil
}

// validateSavedQueryLang validates the CHECK of languages that migration 58 adds NOT VALID.
func validateSavedQueryLang(ctx context.Context, conn *sql.Conn) error {
	return validateConstraint(ctx, conn, "saved_queries", "saved_queries_lang_check")
}

// validateConstraint validates a NOT VALID CHECK of a follow-up (a scan under SHARE UPDATE
// EXCLUSIVE, which blocks no writer); a valid one is left alone.
func validateConstraint(ctx context.Context, conn *sql.Conn, table, name string) error {
	var pending bool
	if err := conn.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = $1
		AND conrelid = to_regclass('public.' || $2) AND NOT convalidated)`, name, table).Scan(&pending); err != nil {
		return fmt.Errorf("store: follow-up constraint %s: %w", name, err)
	}
	if !pending {
		return nil
	}
	if _, err := conn.ExecContext(ctx, "ALTER TABLE public."+table+" VALIDATE CONSTRAINT "+name); err != nil {
		return fmt.Errorf("store: follow-up constraint %s: %w", name, err)
	}
	return nil
}
