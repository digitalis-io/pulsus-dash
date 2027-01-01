//go:build itest

// Package storetest is the integration-test harness: throwaway databases on real PostgreSQL
// clusters, a stoppable TCP proxy and a few superuser query helpers. It is compiled only with
// -tags itest.
package storetest

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/digitalis-io/pulsus-dash/server/migrations"
)

// rolesLockID serialises the roles script across parallel test binaries on one cluster.
const rolesLockID int64 = 8103502347670585346

// Cluster is one PostgreSQL server reachable as a superuser.
type Cluster struct{ Name, SuperURL string }

// Clusters parses DASH_ITEST_PG_URLS ("pg16=postgres://…,pg15=postgres://…").
func Clusters(t testing.TB) []Cluster {
	t.Helper()
	v := os.Getenv("DASH_ITEST_PG_URLS")
	if v == "" {
		t.Fatal("DASH_ITEST_PG_URLS is not set; run make itest")
	}
	var out []Cluster
	for _, part := range strings.Split(v, ",") {
		name, u, ok := strings.Cut(strings.TrimSpace(part), "=")
		if !ok || name == "" || u == "" {
			t.Fatalf("DASH_ITEST_PG_URLS: entry %d is not name=url", len(out)+1)
		}
		out = append(out, Cluster{Name: name, SuperURL: u})
	}
	return out
}

// TestDB is a fresh database owned by pulsus_owner, with a URL per role.
type TestDB struct{ Name, SuperURL, OwnerURL, AppURL, MaintURL string }

func ctx(t testing.TB) context.Context {
	c, cancel := context.WithTimeout(context.Background(), time.Minute)
	t.Cleanup(cancel)
	return c
}

// withUserDB returns base with its database replaced and, when user is not "", its user.
func withUserDB(t testing.TB, base, user, db string) string {
	t.Helper()
	u, err := url.Parse(base)
	if err != nil {
		t.Fatalf("cluster URL does not parse")
	}
	if user != "" {
		u.User = url.User(user)
	}
	u.Path = "/" + db
	return u.String()
}

func rolesScript(t testing.TB) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot locate storetest.go")
	}
	b, err := os.ReadFile(filepath.Join(filepath.Dir(file), "..", "..", "..", "deploy", "postgres-roles.sql"))
	if err != nil {
		t.Fatalf("read deploy/postgres-roles.sql: %v", err)
	}
	return string(b)
}

// NewDB creates the roles (idempotently) and a new database itest_<16 hex> owned by pulsus_owner.
// The database is dropped when the test ends.
func NewDB(t testing.TB, c Cluster) *TestDB {
	t.Helper()
	return newDB(t, c, "")
}

// NewShiftedDB is NewDB with a default order that ignores hyphens, as en_US.UTF-8 of glibc does: 'aa'
// comes before 'a-b', where C has 'a-b' first.
func NewShiftedDB(t testing.TB, c Cluster) *TestDB {
	t.Helper()
	return newDB(t, c, " TEMPLATE template0 ENCODING 'UTF8' LOCALE 'C' LOCALE_PROVIDER icu ICU_LOCALE 'en-US-u-ka-shifted'")
}

func newDB(t testing.TB, c Cluster, options string) *TestDB {
	t.Helper()
	script := rolesScript(t)
	conn, err := pgx.Connect(ctx(t), c.SuperURL)
	if err != nil {
		t.Fatalf("%s: connect as superuser: %v", c.Name, err)
	}
	defer func() { _ = conn.Close(context.Background()) }()
	if _, err := conn.Exec(ctx(t), "SELECT pg_advisory_lock($1)", rolesLockID); err != nil {
		t.Fatalf("%s: roles lock: %v", c.Name, err)
	}
	_, err = conn.Exec(ctx(t), script)
	_, uerr := conn.Exec(ctx(t), "SELECT pg_advisory_unlock($1)", rolesLockID)
	if err != nil {
		t.Fatalf("%s: postgres-roles.sql: %v", c.Name, err)
	}
	if uerr != nil {
		t.Fatalf("%s: roles unlock: %v", c.Name, uerr)
	}

	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		t.Fatal(err)
	}
	name := "itest_" + hex.EncodeToString(b[:])
	if _, err := conn.Exec(ctx(t), "CREATE DATABASE "+name+" OWNER pulsus_owner"+options); err != nil {
		t.Fatalf("%s: create database: %v", c.Name, err)
	}
	t.Cleanup(func() {
		cctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		dc, err := pgx.Connect(cctx, c.SuperURL)
		if err != nil {
			t.Errorf("%s: cleanup connect: %v", c.Name, err)
			return
		}
		defer func() { _ = dc.Close(context.Background()) }()
		// In a defer, since the check ends this function if it can't read the database.
		defer func() {
			if _, err := dc.Exec(cctx, "DROP DATABASE "+name+" WITH (FORCE)"); err != nil {
				t.Errorf("%s: drop %s: %v", c.Name, name, err)
			}
		}()
		if got := unlistedActions(t, withUserDB(t, c.SuperURL, "", name)); got != nil {
			t.Errorf("%s: actions in the audit log that core.AuditActions doesn't have: %v", c.Name, got)
		}
	})
	return &TestDB{
		Name:     name,
		SuperURL: withUserDB(t, c.SuperURL, "", name),
		OwnerURL: withUserDB(t, c.SuperURL, "pulsus_owner", name),
		AppURL:   withUserDB(t, c.SuperURL, "pulsus_app", name),
		MaintURL: withUserDB(t, c.SuperURL, "pulsus_maint", name),
	}
}

// CopyDB creates a copy of db's current contents (roles, seed and all) in the same cluster, as a
// restored backup would be. No other session may use db meanwhile. It is dropped when the test ends.
func CopyDB(t testing.TB, c Cluster, db *TestDB) *TestDB {
	t.Helper()
	name := db.Name + "_copy"
	Exec(t, c.SuperURL, "CREATE DATABASE "+name+" TEMPLATE "+db.Name+" OWNER pulsus_owner")
	t.Cleanup(func() { Exec(t, c.SuperURL, "DROP DATABASE "+name+" WITH (FORCE)") })
	return &TestDB{
		Name:     name,
		SuperURL: withUserDB(t, c.SuperURL, "", name),
		OwnerURL: withUserDB(t, c.SuperURL, "pulsus_owner", name),
		AppURL:   withUserDB(t, c.SuperURL, "pulsus_app", name),
		MaintURL: withUserDB(t, c.SuperURL, "pulsus_maint", name),
	}
}

// NewProxy forwards TCP from a local port to the host of target and returns target's URL rewritten
// to the proxy. stop closes the listener and every open connection.
func NewProxy(t testing.TB, target string) (string, func()) {
	t.Helper()
	u, err := url.Parse(target)
	if err != nil {
		t.Fatal("proxy target does not parse")
	}
	upstream := u.Host
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	conns := map[net.Conn]struct{}{}
	stopped := false
	track := func(c net.Conn) bool {
		mu.Lock()
		defer mu.Unlock()
		if stopped {
			_ = c.Close()
			return false
		}
		conns[c] = struct{}{}
		return true
	}
	go func() {
		for {
			down, err := ln.Accept()
			if err != nil {
				return
			}
			up, err := net.Dial("tcp", upstream)
			if err != nil {
				_ = down.Close()
				continue
			}
			if !track(down) || !track(up) {
				_ = down.Close()
				_ = up.Close()
				continue
			}
			go func() { _, _ = io.Copy(up, down); _ = up.Close(); _ = down.Close() }()
			go func() { _, _ = io.Copy(down, up); _ = up.Close(); _ = down.Close() }()
		}
	}()
	var once sync.Once
	stop := func() {
		once.Do(func() {
			_ = ln.Close()
			mu.Lock()
			stopped = true
			for c := range conns {
				_ = c.Close()
			}
			mu.Unlock()
		})
	}
	t.Cleanup(stop)
	u.Host = ln.Addr().String()
	return u.String(), stop
}

// QueryString runs a one-row, one-column query and returns the value as text ("" for NULL).
func QueryString(t testing.TB, dsn, sql string, args ...any) string {
	t.Helper()
	conn, err := pgx.Connect(ctx(t), dsn)
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	defer func() { _ = conn.Close(context.Background()) }()
	var v *string
	if err := conn.QueryRow(ctx(t), sql, args...).Scan(&v); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
	if v == nil {
		return ""
	}
	return *v
}

// QueryInt runs a one-row, one-column query whose value converts to int64.
func QueryInt(t testing.TB, dsn, sql string, args ...any) int64 {
	t.Helper()
	s := QueryString(t, dsn, "SELECT ("+sql+")::text", args...)
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil {
		t.Fatalf("%s returned %q, not an integer", sql, s)
	}
	return n
}

// QueryRows runs a query whose columns are all text (cast them in SQL) and returns the rows; a
// NULL is returned as "NULL".
func QueryRows(t testing.TB, dsn, sql string, args ...any) [][]string {
	t.Helper()
	conn, err := pgx.Connect(ctx(t), dsn)
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	defer func() { _ = conn.Close(context.Background()) }()
	rows, err := conn.Query(ctx(t), sql, args...)
	if err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
	defer rows.Close()
	var out [][]string
	for rows.Next() {
		vals := make([]*string, len(rows.FieldDescriptions()))
		ptrs := make([]any, len(vals))
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
		row := make([]string, len(vals))
		for i, v := range vals {
			row[i] = "NULL"
			if v != nil {
				row[i] = *v
			}
		}
		out = append(out, row)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
	return out
}

// OrgQueryInt runs a one-row integer query in a transaction bound to org with the audit floor
// set as store.Db.Tx binds it, and the default retention classes (13 and 30) of an organisation
// without a policy (for tests outside the store package, which cannot use pgx).
func OrgQueryInt(t testing.TB, dsn string, org [16]byte, floor time.Time, sql string, args ...any) int64 {
	t.Helper()
	conn, err := pgx.Connect(ctx(t), dsn)
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	defer func() { _ = conn.Close(context.Background()) }()
	tx, err := conn.Begin(ctx(t))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	if _, err := tx.Exec(ctx(t), "SELECT set_config('pulsus.org_id', $1, true), set_config('pulsus.floor.audit', $2, true), "+
		"set_config('pulsus.rclass.alert_history', '13', true), set_config('pulsus.rclass.eval_health', '30', true)",
		uuidString(org), floor.UTC().Format("2006-01-02T15:04:05.000000Z07:00")); err != nil {
		t.Fatal(err)
	}
	var n int64
	if err := tx.QueryRow(ctx(t), sql, args...).Scan(&n); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
	return n
}

// OrgQueryString runs a one-row text query in a transaction bound to org with the audit and
// alert_history floors set to floor, as store.Db.Tx binds them, and the default retention classes
// (13 and 30) of an organisation without a policy (for tests outside the store package, which
// cannot use pgx), and rolls it back.
func OrgQueryString(t testing.TB, dsn string, org [16]byte, floor time.Time, sql string, args ...any) string {
	t.Helper()
	conn, err := pgx.Connect(ctx(t), dsn)
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	defer func() { _ = conn.Close(context.Background()) }()
	tx, err := conn.Begin(ctx(t))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	f := floor.UTC().Format("2006-01-02T15:04:05.000000Z07:00")
	if _, err := tx.Exec(ctx(t), "SELECT set_config('pulsus.org_id', $1, true), set_config('pulsus.floor.audit', $2, true), "+
		"set_config('pulsus.floor.alert_history', $2, true), set_config('pulsus.rclass.alert_history', '13', true), "+
		"set_config('pulsus.rclass.eval_health', '30', true)", uuidString(org), f); err != nil {
		t.Fatal(err)
	}
	var s string
	if err := tx.QueryRow(ctx(t), sql, args...).Scan(&s); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
	return s
}

// OrgExecCode runs a statement in a transaction bound to org (pulsus.org_id set as store.Db.Tx
// sets it), rolls it back, and returns its SQLSTATE, or "" when it succeeds (for tests outside the
// store package, which cannot use pgx).
func OrgExecCode(t testing.TB, dsn string, org [16]byte, sql string, args ...any) string {
	t.Helper()
	conn, err := pgx.Connect(ctx(t), dsn)
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	defer func() { _ = conn.Close(context.Background()) }()
	tx, err := conn.Begin(ctx(t))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	if _, err := tx.Exec(ctx(t), "SELECT set_config('pulsus.org_id', $1, true)", uuidString(org)); err != nil {
		t.Fatal(err)
	}
	_, err = tx.Exec(ctx(t), sql, args...)
	return Code(err)
}

func uuidString(u [16]byte) string {
	h := hex.EncodeToString(u[:])
	return h[0:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:]
}

// Exec runs a statement and fails the test on error.
func Exec(t testing.TB, dsn, sql string, args ...any) {
	t.Helper()
	if code := ExecCode(t, dsn, sql, args...); code != "" {
		t.Fatalf("%s: SQLSTATE %s", sql, code)
	}
}

// InTx opens a transaction on dsn, runs sql in it and returns the function that commits it and
// closes the connection; it fails the test on error. Tests use it to hold transaction-scoped locks.
func InTx(t testing.TB, dsn, sql string, args ...any) (commit func()) {
	t.Helper()
	conn, err := pgx.Connect(ctx(t), dsn)
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	tx, err := conn.Begin(ctx(t))
	if err == nil {
		_, err = tx.Exec(ctx(t), sql, args...)
	}
	if err != nil {
		_ = conn.Close(context.Background())
		t.Fatalf("%s: %v", sql, err)
	}
	return func() {
		t.Helper()
		defer func() { _ = conn.Close(context.Background()) }()
		if err := tx.Commit(ctx(t)); err != nil {
			t.Errorf("commit: %v", err)
		}
	}
}

// Reader runs sql on one connection to dsn, again and again, until stop is closed, and returns the
// longest single run (a reader's wait beside a migration). It is safe to call from any goroutine.
func Reader(dsn, sql string, stop <-chan struct{}) (time.Duration, error) {
	cctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	conn, err := pgx.Connect(cctx, dsn)
	if err != nil {
		return 0, err
	}
	defer func() { _ = conn.Close(context.Background()) }()
	var longest time.Duration
	for {
		select {
		case <-stop:
			return longest, nil
		default:
		}
		start := time.Now()
		if _, err := conn.Exec(cctx, sql); err != nil {
			return longest, err
		}
		longest = max(longest, time.Since(start))
	}
}

// ExecCode runs a statement and returns its SQLSTATE, or "" when it succeeds.
func ExecCode(t testing.TB, dsn, sql string, args ...any) string {
	t.Helper()
	code, _ := ExecErr(t, dsn, sql, args...)
	return code
}

// ExecErr runs a statement and returns its SQLSTATE and message, or two empty strings when it
// succeeds.
func ExecErr(t testing.TB, dsn, sql string, args ...any) (string, string) {
	t.Helper()
	conn, err := pgx.Connect(ctx(t), dsn)
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	defer func() { _ = conn.Close(context.Background()) }()
	_, err = conn.Exec(ctx(t), sql, args...)
	if err == nil {
		return "", ""
	}
	var pg *pgconn.PgError
	if errors.As(err, &pg) {
		return pg.Code, pg.Message
	}
	t.Fatalf("%s: %v", sql, err)
	return "", ""
}

// Code returns the SQLSTATE of a Postgres error anywhere in err's chain, or "".
func Code(err error) string {
	var pg *pgconn.PgError
	if errors.As(err, &pg) {
		return pg.Code
	}
	return ""
}

// Leaf returns the name of the class-13 audit leaf k months after the current UTC month, and the
// bounds of its range as Postgres timestamptz literals.
func Leaf(k int) (name, from, to string) {
	now := time.Now().UTC()
	m := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, time.UTC).AddDate(0, k, 0)
	return "audit_events_r13_" + m.Format("2006_01"), m.Format("2006-01-02 15:04:05+00"), m.AddDate(0, 1, 0).Format("2006-01-02 15:04:05+00")
}

// CreateLeaf creates the leaf k months after the current month on dsn's connection role, as
// maintenance would, but without RLS (tests only).
func CreateLeaf(t testing.TB, dsn string, k int) string {
	t.Helper()
	name, from, to := Leaf(k)
	Exec(t, dsn, "CREATE TABLE public."+name+" PARTITION OF public.audit_events_r13 FOR VALUES FROM ('"+from+"') TO ('"+to+"')")
	return name
}

// AheadFS returns the embedded migrations plus testdata/ahead migrations up to version upTo,
// simulating a newer binary's migration set; the testdata ones follow the latest real migration.
func AheadFS(t testing.TB, upTo int64) fs.FS {
	t.Helper()
	out := fstest.MapFS{}
	read := func(fsys fs.FS) ([]string, map[string]int64) {
		entries, err := fs.ReadDir(fsys, ".")
		if err != nil {
			t.Fatal(err)
		}
		var names []string
		vs := map[string]int64{}
		for _, e := range entries {
			v, err := strconv.ParseInt(strings.SplitN(e.Name(), "_", 2)[0], 10, 64)
			if err != nil || !strings.HasSuffix(e.Name(), ".sql") {
				continue
			}
			names = append(names, e.Name())
			vs[e.Name()] = v
		}
		sort.Strings(names)
		return names, vs
	}
	copyAs := func(fsys fs.FS, from, to string) {
		b, err := fs.ReadFile(fsys, from)
		if err != nil {
			t.Fatal(err)
		}
		out[to] = &fstest.MapFile{Data: b, Mode: 0o644}
	}
	real, vs := read(migrations.FS)
	var latest int64
	for _, n := range real {
		latest = max(latest, vs[n])
		if vs[n] <= upTo {
			copyAs(migrations.FS, n, n)
		}
	}
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot locate storetest.go")
	}
	// The no-op migrations are numbered after the latest real one, in file order (their own
	// numbers are ignored), so a new real migration never collides with them.
	ahead := os.DirFS(filepath.Join(filepath.Dir(file), "..", "testdata", "ahead"))
	names, _ := read(ahead)
	for k, n := range names {
		v := latest + int64(k) + 1
		if v <= upTo {
			copyAs(ahead, n, fmt.Sprintf("%05d_%s", v, strings.SplitN(n, "_", 2)[1]))
		}
	}
	return out
}

// Session is one open connection for tests that poll (every few milliseconds) without paying a
// connection per query. Its methods are safe to call from one goroutine at a time.
type Session struct {
	t    testing.TB
	conn *pgx.Conn
}

// OpenSession connects to dsn; the connection is closed when the test ends.
func OpenSession(t testing.TB, dsn string) *Session {
	t.Helper()
	conn, err := pgx.Connect(ctx(t), dsn)
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close(context.Background()) })
	return &Session{t: t, conn: conn}
}

// Rows runs a query whose columns are all text (cast them in SQL); a NULL is returned as "NULL".
// An error is returned, not fatal, so it may run on any goroutine.
func (s *Session) Rows(sql string, args ...any) ([][]string, error) {
	c, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	rows, err := s.conn.Query(c, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out [][]string
	for rows.Next() {
		vals := make([]*string, len(rows.FieldDescriptions()))
		ptrs := make([]any, len(vals))
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			return nil, err
		}
		row := make([]string, len(vals))
		for i, v := range vals {
			row[i] = "NULL"
			if v != nil {
				row[i] = *v
			}
		}
		out = append(out, row)
	}
	return out, rows.Err()
}

// String runs a one-row, one-column text query and fails the test on error.
func (s *Session) String(sql string, args ...any) string {
	s.t.Helper()
	rows, err := s.Rows(sql, args...)
	if err != nil || len(rows) != 1 || len(rows[0]) != 1 {
		s.t.Fatalf("%s: %v (rows %v)", sql, err, rows)
	}
	return rows[0][0]
}

// OrgExec runs a statement on its own connection with pulsus.org_id set to org for the session
// (as store.Db.Tx sets it per transaction), commits it, and fails the test on error: an owner-role
// write under the RLS policies.
func OrgExec(t testing.TB, dsn string, org [16]byte, sql string, args ...any) {
	t.Helper()
	conn, err := pgx.Connect(ctx(t), dsn)
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	defer func() { _ = conn.Close(context.Background()) }()
	if _, err := conn.Exec(ctx(t), "SELECT set_config('pulsus.org_id', $1, false)", uuidString(org)); err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Exec(ctx(t), sql, args...); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}

// Listener is a connection that LISTENs on one channel until the test ends.
type Listener struct {
	conn    *pgx.Conn
	channel string
}

// Listen opens a connection to dsn and LISTENs on channel (a constant identifier of the tests).
func Listen(t testing.TB, dsn, channel string) *Listener {
	t.Helper()
	conn, err := pgx.Connect(ctx(t), dsn)
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close(context.Background()) })
	if _, err := conn.Exec(ctx(t), "LISTEN "+pgx.Identifier{channel}.Sanitize()); err != nil {
		t.Fatal(err)
	}
	return &Listener{conn: conn, channel: channel}
}

// Next returns the payload of the next notification, or "" when none arrives within wait.
func (l *Listener) Next(t testing.TB, wait time.Duration) string {
	t.Helper()
	c, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	n, err := l.conn.WaitForNotification(c)
	if err != nil {
		if c.Err() != nil {
			return ""
		}
		t.Fatal(err)
	}
	if n.Channel != l.channel {
		t.Fatalf("notification on %q, want %q", n.Channel, l.channel)
	}
	return n.Payload
}

// BoundQueryString runs a one-row text query in a transaction bound to org as store.Db.Tx binds it
// (pulsus_bind_org: the organisation's retention classes and floors, the audit floor 13 months
// back), and rolls it back (for tests outside the store package, which cannot use pgx).
func BoundQueryString(t testing.TB, dsn string, org [16]byte, sql string, args ...any) string {
	t.Helper()
	conn, err := pgx.Connect(ctx(t), dsn)
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	defer func() { _ = conn.Close(context.Background()) }()
	tx, err := conn.Begin(ctx(t))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	if _, err := tx.Exec(ctx(t), "SELECT public.pulsus_bind_org($1::uuid, now() - interval '13 months')", uuidString(org)); err != nil {
		t.Fatal(err)
	}
	var s string
	if err := tx.QueryRow(ctx(t), sql, args...).Scan(&s); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
	return s
}

// BoundTx is one open transaction on its own connection, bound to an organisation as
// store.Db.Tx binds it, with or without this release's capabilities (pulsus.caps, #602): a
// session of an earlier release when caps is empty. For tests outside the store package, which
// cannot use pgx; Exec may run on another goroutine while the test waits.
type BoundTx struct {
	t    testing.TB
	conn *pgx.Conn
	tx   pgx.Tx
}

// OpenBoundTx connects to dsn, begins a transaction and binds it to org; caps, when not empty, is
// set as pulsus.caps. The connection is closed when the test ends.
func OpenBoundTx(t testing.TB, dsn string, org [16]byte, caps string) *BoundTx {
	t.Helper()
	conn, err := pgx.Connect(ctx(t), dsn)
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close(context.Background()) })
	tx, err := conn.Begin(ctx(t))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx(t), "SELECT public.pulsus_bind_org($1::uuid, now() - interval '13 months')", uuidString(org)); err != nil {
		t.Fatal(err)
	}
	if caps != "" {
		if _, err := tx.Exec(ctx(t), "SELECT set_config('pulsus.caps', $1, true)", caps); err != nil {
			t.Fatal(err)
		}
	}
	return &BoundTx{t: t, conn: conn, tx: tx}
}

// Exec runs a statement in the transaction and returns the rows it changed.
func (b *BoundTx) Exec(sql string, args ...any) (int64, error) {
	ct, err := b.tx.Exec(context.Background(), sql, args...)
	return ct.RowsAffected(), err
}

// Query runs sql and returns the first column of its rows as text.
func (b *BoundTx) Query(sql string) []string {
	b.t.Helper()
	rows, err := b.tx.Query(ctx(b.t), sql)
	if err != nil {
		b.t.Fatal(err)
	}
	out, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		b.t.Fatal(err)
	}
	return out
}

// Commit commits the transaction and fails the test on an error.
func (b *BoundTx) Commit() {
	b.t.Helper()
	if err := b.tx.Commit(ctx(b.t)); err != nil {
		b.t.Fatalf("commit: %v", err)
	}
}

// Rollback rolls the transaction back.
func (b *BoundTx) Rollback() { _ = b.tx.Rollback(context.Background()) }
