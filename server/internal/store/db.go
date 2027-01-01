// Package store is the only Postgres access path of the BFF (T11-003, T11-023). Tenant data is
// read and written only inside Db.Tx, which binds the transaction to one organisation for the
// row-level security policies. The statements in this file are the only ones outside Tx; none
// reads a tenant row.
package store

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// ErrNotInitialised is returned by InstallState when the first-run seed has not happened.
var ErrNotInitialised = errors.New("database is not initialised; run pulsus-dash migrate")

// ErrInvalidConnString is returned when a Postgres URL does not parse. It never carries the value
// or the parser's message, either of which could contain the password.
var ErrInvalidConnString = errors.New("invalid connection string")

// sqlstateUndefinedTable is raised when a relation does not exist yet.
const sqlstateUndefinedTable = "42P01"

// Db is a pool of connections as one Postgres role. password is kept only to scrub it from errors.
type Db struct {
	pool     *pgxpool.Pool
	password string

	// The lease connections' pool (leases.go): the same URL unless UseLeaseURL sets another, and
	// the main pool's role, read once for the session check.
	leaseMu       sync.Mutex
	lease         *pgxpool.Pool
	leasePassword string
	role          string

	// bindDefaults binds transactions with the default classes' settings instead of
	// pulsus_bind_org: set only by tests on an older schema (BindDefaultsForTest, itest builds).
	bindDefaults bool

	// recovery replaces pg_is_in_recovery() (SetInRecoveryForTest, itest builds); nil in production.
	recovery func() bool
}

// InstallState is the record of the first-run seed (table install_state, non-tenant).
type InstallState struct {
	BootstrapOrg core.OrgID
	SeededAt     time.Time
}

// defaultAppName is the main pool's application_name when the URL sets none; the lease pool's
// adds leaseAppSuffix (docs/server/database.md#connections-per-replica).
const (
	defaultAppName = "pulsus-dash"
	leaseAppSuffix = "-lease"
)

// appName returns the URL's application_name, or defaultAppName.
func appName(cfg *pgxpool.Config) string {
	if n := cfg.ConnConfig.RuntimeParams["application_name"]; n != "" {
		return n
	}
	return defaultAppName
}

// Open creates a pool of at most maxConns connections. It does not connect: the first statement
// (normally Ping) does. Its connections carry the URL's application_name (default pulsus-dash),
// the lease pool's that name with -lease, so pg_stat_activity attributes each pool.
func Open(ctx context.Context, url string, maxConns int32) (*Db, error) {
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, ErrInvalidConnString
	}
	cfg.MaxConns = maxConns
	cfg.ConnConfig.RuntimeParams["application_name"] = appName(cfg)
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, scrub(fmt.Errorf("store: open pool: %w", err), cfg.ConnConfig.Password)
	}
	lcfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		pool.Close()
		return nil, ErrInvalidConnString
	}
	lease, err := pgxpool.NewWithConfig(ctx, leasePoolConfig(lcfg))
	if err != nil {
		pool.Close()
		return nil, scrub(fmt.Errorf("store: open lease pool: %w", err), cfg.ConnConfig.Password)
	}
	return &Db{pool: pool, password: cfg.ConnConfig.Password, lease: lease, leasePassword: cfg.ConnConfig.Password}, nil
}

// MaxConns is the size of the main pool.
func (d *Db) MaxConns() int32 { return d.pool.Config().MaxConns }

// Close closes every connection of both pools.
func (d *Db) Close() {
	d.pool.Close()
	if l, _ := d.leasePool(); l != nil {
		l.Close()
	}
}

// Ping checks that Postgres answers.
func (d *Db) Ping(ctx context.Context) error { return scrub(d.pool.Ping(ctx), d.password) }

// scrubbedError replaces the password in an error's text; Unwrap keeps errors.Is working.
type scrubbedError struct {
	msg string
	err error
}

func (e *scrubbedError) Error() string { return e.msg }
func (e *scrubbedError) Unwrap() error { return e.err }

// scrub returns err with every occurrence of password replaced by "xxxxx". The driver omits the
// password from its messages; this guarantees it.
func scrub(err error, password string) error {
	if err == nil || password == "" || !strings.Contains(err.Error(), password) {
		return err
	}
	return &scrubbedError{msg: strings.ReplaceAll(err.Error(), password, "xxxxx"), err: err}
}

// SQLState returns the SQLSTATE of the Postgres error in err's chain, or "" (for logs that must
// not carry the error's text, which can hold values).
func SQLState(err error) string {
	var pg *pgconn.PgError
	if errors.As(err, &pg) {
		return pg.Code
	}
	return ""
}

// UniqueConstraint returns the constraint (or unique index) a unique violation (23505) in err's
// chain names, or "".
func UniqueConstraint(err error) string {
	var pg *pgconn.PgError
	if errors.As(err, &pg) && pg.Code == "23505" {
		return pg.ConstraintName
	}
	return ""
}

// CheckConstraint returns the CHECK constraint a check violation (23514) in err's chain names, or
// "".
func CheckConstraint(err error) string {
	var pg *pgconn.PgError
	if errors.As(err, &pg) && pg.Code == "23514" {
		return pg.ConstraintName
	}
	return ""
}

func isUndefinedTable(err error) bool {
	var pg *pgconn.PgError
	return errors.As(err, &pg) && pg.Code == sqlstateUndefinedTable
}

// SchemaVersion returns the highest applied goose version, or 0 when goose_db_version is absent.
func (d *Db) SchemaVersion(ctx context.Context) (int64, error) {
	var v int64
	err := d.pool.QueryRow(ctx, "SELECT COALESCE(max(version_id), 0) FROM goose_db_version WHERE is_applied").Scan(&v)
	if isUndefinedTable(err) {
		return 0, nil
	}
	if err != nil {
		return 0, scrub(fmt.Errorf("store: schema version: %w", err), d.password)
	}
	return v, nil
}

// DigestIndexReady reports whether migrate has built delivery_jobs_digests, which the check before each send reads (ADR-0086 §10).
func (d *Db) DigestIndexReady(ctx context.Context) (bool, error) {
	var ok bool
	if err := d.pool.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('public.delivery_jobs_digests') AND indisvalid)").Scan(&ok); err != nil {
		return false, scrub(fmt.Errorf("store: digest index: %w", err), d.password)
	}
	return ok, nil
}

// RoleBypassesRLS reports the current role and whether it is a superuser or has BYPASSRLS, either
// of which would defeat the row-level security policies (T11 §4.1).
func (d *Db) RoleBypassesRLS(ctx context.Context) (string, bool, error) {
	var role string
	var bypass bool
	err := d.pool.QueryRow(ctx, "SELECT rolname::text, rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user").Scan(&role, &bypass)
	if err != nil {
		return "", false, scrub(fmt.Errorf("store: role attributes: %w", err), d.password)
	}
	return role, bypass, nil
}

// InstallState returns the first-run seed record, or ErrNotInitialised when there is none.
func (d *Db) InstallState(ctx context.Context) (InstallState, error) {
	row, err := dbgen.New(d.pool).GetInstallState(ctx)
	if errors.Is(err, pgx.ErrNoRows) || isUndefinedTable(err) {
		return InstallState{}, ErrNotInitialised
	}
	if err != nil {
		return InstallState{}, scrub(fmt.Errorf("store: install state: %w", err), d.password)
	}
	return InstallState{BootstrapOrg: core.OrgID(row.BootstrapOrgID.Bytes), SeededAt: row.SeededAt.Time}, nil
}

// MaintainAuditPartitions runs public.pulsus_audit_partitions_maintain (plan #61 §4.4): it creates
// the class-13 audit leaves for the current month and monthsAhead months after it, and detaches
// and drops leaves that are over for every organisation, or holds them if the database's clock may
// have jumped (Held). It runs outside Tx: the definer function returns counts only. A relation with a leaf's name that is not the expected partition
// fails with SQLSTATE PD001 (audit_partition_collision).
func (d *Db) MaintainAuditPartitions(ctx context.Context, monthsAhead int) (PartitionReport, error) {
	var r PartitionReport
	err := d.pool.QueryRow(ctx, "SELECT created, dropped, horizon FROM public.pulsus_audit_partitions_maintain($1)", monthsAhead).
		Scan(&r.Created, &r.Dropped, &r.Horizon)
	if err == nil {
		err = d.pool.QueryRow(ctx, "SELECT coalesce((SELECT audit_held FROM public.install_state), 0)").Scan(&r.Held)
	}
	if err != nil {
		return PartitionReport{}, scrub(fmt.Errorf("store: audit partitions: %w", err), d.password)
	}
	return r, nil
}

// MaintainAlertingPartitions runs public.pulsus_alerting_partitions_maintain (#569, #641, T11-008):
// per history table and retention class in use it keeps the class parent and its leaves from the
// class's retention back to 3 months ahead (7 days for the daily stats), and detaches and drops a
// leaf whose whole range is older than its class's retention unless another class's organisation
// still needs rows in it (Held) or it could not be locked within 5 s (Busy). It runs outside Tx:
// the definer returns counts only. A relation with a leaf's or class parent's name that is not the
// expected partition fails with SQLSTATE PD001 (alerting_partition_collision). Horizon is not
// reported (0).
func (d *Db) MaintainAlertingPartitions(ctx context.Context) (PartitionReport, error) {
	var r PartitionReport
	err := d.pool.QueryRow(ctx, "SELECT created, dropped, held, busy FROM public.pulsus_alerting_partitions_maintain()").
		Scan(&r.Created, &r.Dropped, &r.Held, &r.Busy)
	if err != nil {
		return PartitionReport{}, scrub(fmt.Errorf("store: alerting partitions: %w", err), d.password)
	}
	return r, nil
}

// RetentionPending lists every (policy of a live organisation, converge unit) pair, least
// recently worked first (pulsus_retention_pending). It reads no tenant row's data.
func (d *Db) RetentionPending(ctx context.Context) ([]RetentionWork, error) {
	rows, err := dbgen.New(d.pool).RetentionPending(ctx)
	if err != nil {
		return nil, scrub(fmt.Errorf("store: retention pending: %w", err), d.password)
	}
	out := make([]RetentionWork, 0, len(rows))
	for _, r := range rows {
		out = append(out, RetentionWork{Org: core.OrgID(r.OrgID.Bytes), Domain: core.RetentionDomain(r.Domain), Unit: r.Tbl,
			ChangedAt: pgTime(r.ChangedAt), Converged: r.ConvergedAt.Valid})
	}
	return out, nil
}

// RulesForEval lists every live rule of every organisation (rules_for_eval(1, 0); sharding,
// ADR-0073 §12, passes other n and k).
func (d *Db) RulesForEval(ctx context.Context) ([]core.EvalRuleRef, error) {
	rows, err := dbgen.New(d.pool).RulesForEval(ctx)
	if err != nil {
		return nil, scrub(fmt.Errorf("store: rules for eval: %w", err), d.password)
	}
	out := make([]core.EvalRuleRef, 0, len(rows))
	for _, r := range rows {
		ref := core.EvalRuleRef{Org: core.OrgID(r.OrgID.Bytes), ID: uuid.UUID(r.RuleID.Bytes), UID: r.Uid, Version: r.HeadVersion,
			Paused: r.Paused, OwnerSA: uuid.UUID(r.OwnerSaID.Bytes), LastEval: pgTime(r.LastEvalAt)}
		if r.OwnerTeamID.Valid {
			team := uuid.UUID(r.OwnerTeamID.Bytes)
			ref.OwnerTeam = &team
		}
		out = append(out, ref)
	}
	return out, nil
}

// AuditPartitionHorizon returns the whole months after the current UTC month covered by
// consecutive valid leaves, or −1 when the current month's leaf is missing or not valid.
func (d *Db) AuditPartitionHorizon(ctx context.Context) (int, error) {
	var h int
	if err := d.pool.QueryRow(ctx, "SELECT public.pulsus_audit_partition_horizon()").Scan(&h); err != nil {
		return 0, scrub(fmt.Errorf("store: audit partition horizon: %w", err), d.password)
	}
	return h, nil
}

// mainRole is the main pool's role, read once.
func (d *Db) mainRole(ctx context.Context) (string, error) {
	d.leaseMu.Lock()
	role := d.role
	d.leaseMu.Unlock()
	if role != "" {
		return role, nil
	}
	if err := d.pool.QueryRow(ctx, "SELECT current_user::text").Scan(&role); err != nil {
		return "", scrub(fmt.Errorf("store: main pool role: %w", err), d.password)
	}
	d.leaseMu.Lock()
	d.role = role
	d.leaseMu.Unlock()
	return role, nil
}

// ClockSample reads clock_timestamp() in its own autocommit statement. The connection is acquired
// first; sent and received are the local wall times around the statement only.
func (d *Db) ClockSample(ctx context.Context) (sent, received, pg time.Time, err error) {
	pc, err := d.pool.Acquire(ctx)
	if err != nil {
		return time.Time{}, time.Time{}, time.Time{}, scrub(fmt.Errorf("store: clock sample: %w", err), d.password)
	}
	defer pc.Release()
	q := dbgen.New(pc)
	sent = time.Now()
	v, err := q.ClockSample(ctx)
	received = time.Now()
	if err != nil {
		return time.Time{}, time.Time{}, time.Time{}, scrub(fmt.Errorf("store: clock sample: %w", err), d.password)
	}
	return sent, received, pgTime(v), nil
}

// Release is Reserved.Release on a pool connection (the fallback when the reserved one failed).
func (d *Db) Release(ctx context.Context, key string, holder uuid.UUID) (bool, error) {
	ok, err := releaseOn(ctx, d.pool, key, holder)
	return ok, scrub(err, d.password)
}

// Terminate is Reserved.Terminate on a pool connection.
func (d *Db) Terminate(ctx context.Context, pid int32) (bool, error) {
	gone, err := terminateOn(ctx, d.pool, pid)
	return gone, scrub(err, d.password)
}

// Heartbeat upserts this process's members row and prunes rows silent for an hour, in one
// transaction. m.Stats is written as members.stats (nil: NULL) and m.Capabilities as
// members.capabilities (#633: without rate_limits_v1 the upsert deactivates the rate limits).
func (d *Db) Heartbeat(ctx context.Context, m core.Member) error {
	err := pgx.BeginFunc(ctx, d.pool, func(tx pgx.Tx) error {
		q := dbgen.New(tx)
		caps := m.Capabilities
		if caps == nil {
			caps = []string{}
		}
		if err := q.UpsertMember(ctx, dbgen.UpsertMemberParams{Instance: pgUUID(m.Instance), Name: m.Name, Roles: m.Roles,
			Version: m.Version, StartedAt: pgtype.Timestamptz{Time: m.StartedAt, Valid: true}, Stats: m.Stats, Capabilities: caps}); err != nil {
			return fmt.Errorf("store: heartbeat: %w", err)
		}
		if err := q.PruneMembers(ctx); err != nil {
			return fmt.Errorf("store: prune members: %w", err)
		}
		return nil
	})
	return scrub(err, d.password)
}

// DeleteMember deletes this process's members row (on shutdown).
func (d *Db) DeleteMember(ctx context.Context, instance uuid.UUID) error {
	if err := dbgen.New(d.pool).DeleteMember(ctx, pgUUID(instance)); err != nil {
		return scrub(fmt.Errorf("store: delete member: %w", err), d.password)
	}
	return nil
}

// SyncStandby reads the T19-019 check: the live members (heartbeat within core.MemberLiveness)
// and whether synchronous_standby_names is set.
func (d *Db) SyncStandby(ctx context.Context) (live int64, sync bool, err error) {
	r, err := dbgen.New(d.pool).SyncStandbyCheck(ctx, core.MemberLiveness.Milliseconds())
	if err != nil {
		return 0, false, scrub(fmt.Errorf("store: synchronous standby check: %w", err), d.password)
	}
	return r.Live, r.SyncStandby, nil
}

// AlertingOrgIDs lists the live organisations' ids through public.alerting_org_ids(), the only
// cross-organisation read of the delivery engine: ids only, never a tenant row.
func (d *Db) AlertingOrgIDs(ctx context.Context) ([]core.OrgID, error) {
	rows, err := dbgen.New(d.pool).AlertingOrgIDs(ctx)
	if err != nil {
		return nil, scrub(fmt.Errorf("store: alerting org ids: %w", err), d.password)
	}
	out := make([]core.OrgID, 0, len(rows))
	for _, r := range rows {
		out = append(out, core.OrgID(r.Bytes))
	}
	return out, nil
}

// HeartbeatOrgIDs lists the organisations with a live heartbeat contact point (heartbeat_org_ids,
// a definer that reads each organisation under its own pulsus.org_id): ids only.
func (d *Db) HeartbeatOrgIDs(ctx context.Context) ([]core.OrgID, error) {
	rows, err := dbgen.New(d.pool).HeartbeatOrgIDs(ctx)
	if err != nil {
		return nil, scrub(fmt.Errorf("store: heartbeat organisations: %w", err), d.password)
	}
	out := make([]core.OrgID, 0, len(rows))
	for _, r := range rows {
		out = append(out, core.OrgID(r.Bytes))
	}
	return out, nil
}

// MarkLeaderVacancy stamps the alerting/leader lease's vacancy (vacant_since) if it is vacant and
// not stamped for this vacancy yet: idempotent across replicas, its own autocommit statement so
// no lease row lock is held beyond it. It reports whether it stamped.
func (d *Db) MarkLeaderVacancy(ctx context.Context) (bool, error) {
	n, err := dbgen.New(d.pool).MarkLeaderVacancy(ctx)
	if err != nil {
		return false, scrub(fmt.Errorf("store: leader vacancy: %w", err), d.password)
	}
	return n > 0, nil
}

// PipelineOrgIDs lists the live organisations for the watchdog, the one checked longest ago (never
// first) first (pipeline_org_ids(), a definer that returns ids only).
func (d *Db) PipelineOrgIDs(ctx context.Context) ([]core.OrgID, error) {
	rows, err := dbgen.New(d.pool).PipelineOrgIDs(ctx)
	if err != nil {
		return nil, scrub(fmt.Errorf("store: pipeline org ids: %w", err), d.password)
	}
	out := make([]core.OrgID, 0, len(rows))
	for _, r := range rows {
		out = append(out, core.OrgID(r.Bytes))
	}
	return out, nil
}

// Activation reads the activation, the live non-capable members and the digest backlog.
func (d *Db) Activation(ctx context.Context) (Activation, error) {
	r, err := dbgen.New(d.pool).ActivationState(ctx, core.MemberLiveness.Milliseconds())
	if err != nil {
		return Activation{}, scrub(fmt.Errorf("store: activation: %w", err), d.password)
	}
	return Activation{State: r.State, Since: pgTime(r.Since), NonCapable: r.NonCapable, OpenDigests: r.OpenDigests,
		PendingDigestJobs: r.PendingDigestJobs}, nil
}

// Activate turns pending or deactivated into active once every live member is capable and the
// last non-capable heartbeat is older than MemberLiveness + ClaimLeaseMax; it never deactivates.
// It reports whether the state changed.
func (d *Db) Activate(ctx context.Context) (bool, error) {
	n, err := dbgen.New(d.pool).Activate(ctx, dbgen.ActivateParams{TtlMs: core.MemberLiveness.Milliseconds(), LeaseMs: ClaimLeaseMax.Milliseconds()})
	if err != nil {
		return false, scrub(fmt.Errorf("store: activate limits: %w", err), d.password)
	}
	return n > 0, nil
}

// ActivateCap turns the capability's activation active once eligible (#602): Activate's rule for
// its row. It reports whether the state changed.
func (d *Db) ActivateCap(ctx context.Context, capability string) (bool, error) {
	n, err := dbgen.New(d.pool).ActivateCap(ctx, dbgen.ActivateCapParams{Cap: capability, TtlMs: core.MemberLiveness.Milliseconds(),
		LeaseMs: ClaimLeaseMax.Milliseconds()})
	if err != nil {
		return false, scrub(fmt.Errorf("store: activate %s: %w", capability, err), d.password)
	}
	return n > 0, nil
}

// CapState is the capability's activation state (pending, active or deactivated), read without
// a lock; "" when it has no row.
func (d *Db) CapState(ctx context.Context, capability string) (string, error) {
	s, err := dbgen.New(d.pool).CapState(ctx, capability)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", scrub(fmt.Errorf("store: %s state: %w", capability, err), d.password)
	}
	return s, nil
}

// LimitsStateNow is the activation's state (pending, active or deactivated), read without a lock:
// the leader's gauge, refreshed every pass.
func (d *Db) LimitsStateNow(ctx context.Context) (string, error) {
	s, err := dbgen.New(d.pool).ActivationNow(ctx)
	if err != nil {
		return "", scrub(fmt.Errorf("store: limits state: %w", err), d.password)
	}
	return s, nil
}

// YieldLease hands the live lease of f to successor (#593, ADR-0073 §8): it vacates the row, names
// successor as the only holder that may acquire it until now() + ttl (the job_leases_handoff_bar
// trigger enforces it for every binary) and NOTIFYs the standbys, in one transaction. false: f holds
// no live lease, and nothing changed.
func (d *Db) YieldLease(ctx context.Context, f core.Fence, successor uuid.UUID, ttl time.Duration) (bool, error) {
	yielded := false
	err := pgx.BeginFunc(ctx, d.pool, func(tx pgx.Tx) error {
		q := dbgen.New(tx)
		r, err := q.YieldLease(ctx, dbgen.YieldLeaseParams{Successor: pgUUID(successor), TtlMs: ttl.Milliseconds(), JobKey: f.JobKey,
			Holder: pgUUID(f.Holder), Fencing: f.Token, Budget: leaseIdleTimeout})
		if err != nil {
			return fmt.Errorf("store: yield lease: %w", err)
		}
		if !r.Yielded {
			return nil // no live lease of f: nothing changed, nobody to wake
		}
		if err := q.NotifyLease(ctx, f.JobKey); err != nil {
			return fmt.Errorf("store: notify lease: %w", err)
		}
		yielded = true
		return nil
	})
	if err != nil {
		return false, scrub(err, d.password)
	}
	return yielded, nil
}

// ReachablePeers lists the other members that may lead in this process's place (#593, ADR-0073
// §8): a heartbeat within live, not wedged, and a PulsusDB answer within fresh by the Postgres
// clock. It reads members only, which holds no organisation's data.
func (d *Db) ReachablePeers(ctx context.Context, self uuid.UUID, live, fresh time.Duration) ([]uuid.UUID, error) {
	rows, err := dbgen.New(d.pool).ReachablePeers(ctx, dbgen.ReachablePeersParams{Self: pgUUID(self), LiveMs: live.Milliseconds(),
		FreshMs: fresh.Milliseconds()})
	if err != nil {
		return nil, scrub(fmt.Errorf("store: reachable peers: %w", err), d.password)
	}
	out := make([]uuid.UUID, 0, len(rows))
	for _, r := range rows {
		out = append(out, uuid.UUID(r.Bytes))
	}
	return out, nil
}

// The maintenance role's reads for the KEK rotation (#603, T11 §4.1): the only statements that
// enumerate data keys across organisations. They return ids and KEK ids, never a wrapped key.

func (d *Db) maintErr(op string, err error) error {
	if SQLState(err) == sqlstateInsufficientPrivilege {
		return ErrNotMaint
	}
	return scrub(fmt.Errorf("store: %s: %w", op, err), d.password)
}

// ScanDataKeys returns at most limit (1 to 1000) data keys after the key after, ordered by
// organisation and id; the zero OrgDataKey starts at the beginning. d connects as pulsus_maint.
func (d *Db) ScanDataKeys(ctx context.Context, after OrgDataKey, limit int32) ([]OrgDataKey, error) {
	return d.scanDataKeys(ctx, dbgen.New(d.pool), after, limit)
}

func (d *Db) scanDataKeys(ctx context.Context, q *dbgen.Queries, after OrgDataKey, limit int32) ([]OrgDataKey, error) {
	p := dbgen.ScanDataKeysParams{Lim: limit}
	if !after.Org.IsZero() {
		p.AfterOrg, p.AfterID = pgUUID(after.Org), pgUUID(after.ID)
	}
	rows, err := q.ScanDataKeys(ctx, p)
	if err != nil {
		return nil, d.maintErr("scan data keys", err)
	}
	out := make([]OrgDataKey, 0, len(rows))
	for _, r := range rows {
		out = append(out, OrgDataKey{Org: core.OrgID(r.OrgID.Bytes), ID: uuid.UUID(r.ID.Bytes), KekRef: r.KekRef})
	}
	return out, nil
}

// KEKCensus counts the data keys of every organisation, retired ones included, by the KEK id in
// their label (kek_ref). d connects as pulsus_maint.
func (d *Db) KEKCensus(ctx context.Context) (map[string]int, error) {
	return d.kekCensus(ctx, dbgen.New(d.pool))
}

func (d *Db) kekCensus(ctx context.Context, q *dbgen.Queries) (map[string]int, error) {
	rows, err := q.KEKCensus(ctx)
	if err != nil {
		return nil, d.maintErr("kek census", err)
	}
	out := make(map[string]int, len(rows))
	for _, r := range rows {
		out[r.KekRef] = int(r.N)
	}
	return out, nil
}

// CheckLive returns ErrInRecovery when the pool reaches a standby: it may lag behind the primary, so
// a count of data keys there proves nothing (#603).
func (d *Db) CheckLive(ctx context.Context) error {
	return scrub(checkLive(ctx, dbgen.New(d.pool), d.recovery), d.password)
}

// checkLive is CheckLive on the connection of q; hook replaces the answer (tests only).
func checkLive(ctx context.Context, q *dbgen.Queries, hook func() bool) error {
	var standby bool
	var err error
	if hook != nil {
		standby = hook()
	} else if standby, err = q.InRecovery(ctx); err != nil {
		return fmt.Errorf("store: recovery state: %w", err)
	}
	if standby {
		return ErrInRecovery
	}
	return nil
}

// LiveTx is one transaction on the live primary. It holds a random advisory lock that only the same
// running database shows, so that other connections can be proven to reach it (Same, SameTx). Stored
// identity would not do, as a restored copy has it too. Everything it reads comes from the connection
// that was proven, also behind a pooler that spreads statements over servers.
type LiveTx struct {
	d      *Db
	q      *dbgen.Queries
	hi, lo int64
}

// LiveTx runs fn in a READ COMMITTED transaction (each statement sees the latest commits), or returns
// ErrInRecovery when its connection reaches a standby.
func (d *Db) LiveTx(ctx context.Context, fn func(context.Context, *LiveTx) error) error {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Errorf("store: lock key: %w", err)
	}
	key := binary.BigEndian.Uint64(b[:])
	err := pgx.BeginTxFunc(ctx, d.pool, pgx.TxOptions{IsoLevel: pgx.ReadCommitted}, func(tx pgx.Tx) error {
		l := &LiveTx{d: d, q: dbgen.New(tx), hi: int64(key >> 32), lo: int64(key & 0xffffffff)}
		if err := checkLive(ctx, l.q, d.recovery); err != nil {
			return err
		}
		if err := l.q.LockSecretSlot(ctx, int64(key)); err != nil { // #nosec G115 -- any bit pattern is a key
			return fmt.Errorf("store: database identity: %w", err)
		}
		return fn(ctx, l)
	})
	return scrub(err, d.password)
}

// Same proves that o reaches this database, live: ErrInRecovery or ErrOtherDatabase otherwise.
func (l *LiveTx) Same(ctx context.Context, o *Db) error {
	err := pgx.BeginFunc(ctx, o.pool, func(tx pgx.Tx) error { return l.same(ctx, dbgen.New(tx), o.recovery) })
	return scrub(err, o.password)
}

// SameTx is Same for the connection of an open organisation transaction.
func (l *LiveTx) SameTx(ctx context.Context, t *OrgTx) error { return l.same(ctx, t.q, t.recovery) }

func (l *LiveTx) same(ctx context.Context, q *dbgen.Queries, hook func() bool) error {
	if err := checkLive(ctx, q, hook); err != nil {
		return err
	}
	held, err := q.AdvisoryXactLockHeld(ctx, dbgen.AdvisoryXactLockHeldParams{Hi: l.hi, Lo: l.lo})
	if err != nil {
		return fmt.Errorf("store: database identity: %w", err)
	}
	if !held {
		return ErrOtherDatabase
	}
	return nil
}

// ScanDataKeys is Db.ScanDataKeys on this connection.
func (l *LiveTx) ScanDataKeys(ctx context.Context, after OrgDataKey, limit int32) ([]OrgDataKey, error) {
	return l.d.scanDataKeys(ctx, l.q, after, limit)
}

// KEKCensus is Db.KEKCensus on this connection.
func (l *LiveTx) KEKCensus(ctx context.Context) (map[string]int, error) {
	return l.d.kekCensus(ctx, l.q)
}

// OpenTx is a transaction that has not ended: of the session PID, or prepared under the name Prepared.
type OpenTx struct {
	PID      int32
	Role     string
	Prepared string
	vxid     string
}

// OpenTransactions returns the transactions open now in the other sessions of the database, of every
// role. It needs no privilege and does not depend on track_activities. A transaction that was open
// during an earlier statement of l has either ended by now, so its rows are visible to any later
// statement, or is in the answer: it holds its virtual transaction id all the while, and Postgres
// releases that only after making the commit visible.
func (l *LiveTx) OpenTransactions(ctx context.Context) ([]OpenTx, error) {
	if err := l.q.ClearStatsSnapshot(ctx); err != nil {
		return nil, fmt.Errorf("store: open transactions: %w", err)
	}
	rows, err := l.q.OpenTransactions(ctx)
	if err != nil {
		return nil, fmt.Errorf("store: open transactions: %w", err)
	}
	out := make([]OpenTx, 0, len(rows))
	for _, r := range rows {
		out = append(out, OpenTx{PID: r.Pid, Role: r.Role, vxid: r.Vxid})
	}
	return out, nil
}

// StillOpen returns those of open that have not ended, and every prepared transaction of the database:
// one of open may have become one. The order matters: a transaction being prepared appears among the
// prepared ones before it releases its virtual transaction id. When the answer is empty, a later
// statement of l sees the rows of every one of open that committed.
func (l *LiveTx) StillOpen(ctx context.Context, open []OpenTx) ([]OpenTx, error) {
	ids := make([]string, 0, len(open))
	for _, o := range open {
		ids = append(ids, o.vxid)
	}
	held, err := l.q.HeldVirtualXIDs(ctx, ids)
	if err != nil {
		return nil, fmt.Errorf("store: open transactions: %w", err)
	}
	var out []OpenTx
	for _, o := range open {
		if slices.Contains(held, o.vxid) {
			out = append(out, o)
		}
	}
	prepared, err := l.q.PreparedTransactions(ctx)
	if err != nil {
		return nil, fmt.Errorf("store: prepared transactions: %w", err)
	}
	for _, p := range prepared {
		out = append(out, OpenTx{Role: p.Role, Prepared: p.Gid})
	}
	return out, nil
}

// SignInOn reads the switch: whether sign-in is required. Outside Tx: install_state is no tenant table.
func (d *Db) SignInOn(ctx context.Context) (bool, error) {
	since, err := d.SignInSince(ctx)
	return since != nil, err
}

// SignInSince is when sign-in was turned on, nil while it is off.
func (d *Db) SignInSince(ctx context.Context) (*time.Time, error) {
	since, err := dbgen.New(d.pool).SignInSince(ctx)
	if err != nil {
		return nil, scrub(authErr("sign-in switch", err), d.password)
	}
	return pgUserTime(since), nil
}

// LiveMembers is the processes with a heartbeat within live; their marks count for seen.
func (d *Db) LiveMembers(ctx context.Context, live, seen time.Duration) ([]core.LiveMember, error) {
	out, err := liveMembers(ctx, dbgen.New(d.pool), live, seen)
	return out, scrub(err, d.password)
}

func liveMembers(ctx context.Context, q *dbgen.Queries, live, seen time.Duration) ([]core.LiveMember, error) {
	rows, err := q.LiveMembers(ctx, dbgen.LiveMembersParams{LiveMs: live.Milliseconds(), SeenMs: seen.Milliseconds()})
	if err != nil {
		return nil, authErr("live members", err)
	}
	out := make([]core.LiveMember, 0, len(rows))
	for _, r := range rows {
		out = append(out, core.LiveMember{Name: r.Name, Version: r.Version, Capabilities: r.Capabilities, KEK: r.KekPrimary, ExtraKEKs: r.KekExtra, PublicURL: r.PublicUrl,
			HostMismatch: r.HostMismatch, ForwardedMissing: r.ForwardedMissing, ForwardedUnlisted: r.ForwardedUnlisted})
	}
	return out, nil
}

// LookupSession returns the live session of a hashed id, nil when there is none, it has expired or its user is
// disabled. It runs before an organisation is known.
func (d *Db) LookupSession(ctx context.Context, sidHash [32]byte) (*SessionRow, error) {
	var s SessionRow
	var org pgtype.UUID
	err := d.pool.QueryRow(ctx, "SELECT org_id, user_id, display_name, email, role, auth_time, absolute_expires_at, touch FROM public.auth_lookup_session($1)", sidHash[:]).
		Scan(&org, &s.User, &s.Name, &s.Email, &s.Role, &s.AuthTime, &s.AbsoluteExpiry, &s.TouchDue)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, scrub(authErr("look up session", err), d.password)
	}
	s.Org = core.OrgID(org.Bytes)
	return &s, nil
}

// TouchSession moves the idle expiry of a live session, at most once in 5 minutes.
func (d *Db) TouchSession(ctx context.Context, sidHash [32]byte) error {
	_, err := d.pool.Exec(ctx, "SELECT public.auth_touch_session($1)", sidHash[:])
	return scrub(authErr("touch session", err), d.password)
}

// LookupToken returns whose a hashed token is, nil when nobody has it. It runs before an organisation is known.
func (d *Db) LookupToken(ctx context.Context, hash [32]byte) (*TokenRow, error) {
	var r TokenRow
	var org pgtype.UUID
	var kind, state string
	err := d.pool.QueryRow(ctx, `SELECT org_id, token_id, token_name, owner_kind, owner_id, owner_name, owner_email, owner_role, token_role, expires_at, state, touch
		FROM public.auth_lookup_token($1)`, hash[:]).
		Scan(&org, &r.ID, &r.Name, &kind, &r.Owner.ID, &r.Owner.Name, &r.OwnerEmail, &r.OwnerRole, &r.Role, &r.Expires, &state, &r.TouchDue)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, scrub(authErr("look up token", err), d.password)
	}
	r.Org, r.Owner.Kind, r.State = core.OrgID(org.Bytes), core.ActorKind(kind), core.TokenState(state)
	return &r, nil
}

// TouchToken notes that a live token was used, at most once in 5 minutes. It waits for no lock.
func (d *Db) TouchToken(ctx context.Context, hash [32]byte, from netip.Addr) error {
	_, err := d.pool.Exec(ctx, "SELECT public.auth_touch_token($1, $2)", hash[:], pgAddr(from))
	return scrub(authErr("touch token", err), d.password)
}

// PruneAuth deletes, over all organisations, expired sessions, old counters and devices unused for 180 days.
func (d *Db) PruneAuth(ctx context.Context) (AuthPruned, error) {
	var p AuthPruned
	err := d.pool.QueryRow(ctx, "SELECT sessions, failures, devices FROM public.auth_prune()").Scan(&p.Sessions, &p.Failures, &p.Devices)
	return p, scrub(authErr("prune sessions", err), d.password)
}
