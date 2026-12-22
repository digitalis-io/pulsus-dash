package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/config"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/telemetry"
)

// The KEK rotation commands (#603, T18-020; docs/operations/secrets-kek.md#rotating-the-kek). They
// enumerate data keys as pulsus_maint (postgres.maint_url_ref) and write as pulsus_app.

const (
	graceDefault = 5 * time.Minute
	graceMin     = time.Second
	graceMax     = time.Hour

	msgNotMaint = "config: postgres.maint_url_ref must connect as pulsus_maint"
	msgOtherDB  = "config: postgres.app_url_ref and postgres.maint_url_ref must name the same database"
)

var kekIDPattern = regexp.MustCompile(`^file#[0-9a-f]{16}$`)

// exitError is a command's exit code and message.
type exitError struct {
	code int
	msg  string
}

func (e *exitError) Error() string { return e.msg }

func usageErr(msg string) error { return &exitError{exitUsage, msg} }

// failErr prints err and returns its exit code: an exitError's, 2 for a wrong maintenance role,
// else 1.
func failErr(e runEnv, err error) int {
	var x *exitError
	switch {
	case errors.As(err, &x):
		return fail(e, x.code, x.msg)
	case errors.Is(err, store.ErrNotMaint):
		return fail(e, exitUsage, msgNotMaint)
	case errors.Is(err, store.ErrOtherDatabase):
		return fail(e, exitUsage, msgOtherDB)
	case errors.Is(err, store.ErrInRecovery):
		return fail(e, exitUsage, "config: a connection reached a standby; postgres.app_url_ref and postgres.maint_url_ref must reach only the primary")
	case errors.Is(err, store.ErrHiddenTransactions):
		return fail(e, exitUsage, "pulsus_maint cannot see the transactions of other roles; as a superuser, run: GRANT pg_read_all_stats TO pulsus_maint")
	case errors.Is(err, store.ErrUntrackedSessions):
		return fail(e, exitUsage, "track_activities is off for a session of this database, so an open transaction could be missed; turn it on and restart those sessions")
	default:
		return fail(e, exitRuntime, err.Error())
	}
}

// secretsEnv is what a secrets command works with. app is nil for a plain secrets check, and ring is nil
// when no KEK is configured.
type secretsEnv struct {
	app, maint *store.Db
	ring       *secrets.Keyring
}

func (s *secretsEnv) close() {
	if s.app != nil {
		s.app.Close()
	}
	if s.maint != nil {
		s.maint.Close()
	}
}

// openSecrets loads the configuration for cmd, the keyring and the pools, and checks each
// database's role, schema window and, with two pools, that they are one database.
func openSecrets(ctx context.Context, e runEnv, cmd config.Command, path string) (*secretsEnv, error) {
	cfg, src, err := loadConfig(e, path)
	if err != nil {
		return nil, usageErr(err.Error())
	}
	if err := cfg.Require(cmd); err != nil {
		return nil, usageErr(err.Error())
	}
	logger, err := telemetry.NewLogger(cfg.Log.Level, cfg.Log.Format, e.Stderr)
	if err != nil {
		return nil, usageErr(err.Error())
	}
	disableCoreDumps(logger) // T18-030: this process holds KEKs and unwraps data keys
	s := &secretsEnv{}
	if cfg.KEK.Provider != "" {
		ring, code, msg := loadKeyring(cfg, logger)
		if code != exitOK {
			return nil, &exitError{code, msg}
		}
		s.ring = ring
	}
	ok := false
	defer func() {
		if !ok {
			s.close()
		}
	}()
	if s.maint, err = openRef(ctx, e, cfg, src, logger, "postgres.maint_url_ref", cfg.Postgres.MaintURLRef); err != nil {
		return nil, err
	}
	if cmd != config.CommandSecretsCheck {
		if s.app, err = openRef(ctx, e, cfg, src, logger, "postgres.app_url_ref", cfg.Postgres.AppURLRef); err != nil {
			return nil, err
		}
		if _, bypass, err := s.app.RoleBypassesRLS(ctx); err != nil {
			return nil, err
		} else if bypass {
			return nil, usageErr("config: postgres.app_url_ref must connect as pulsus_app")
		}
		// Two databases would let the census of one vouch for the keys of the other.
		if err := s.maint.LiveTx(ctx, func(ctx context.Context, l *store.LiveTx) error { return l.Same(ctx, s.app) }); err != nil {
			return nil, err
		}
	}
	ok = true
	return s, nil
}

// openRef opens the pool that the reference at key names and checks that it answers, that it is not a
// standby (which may lack committed data keys) and that its schema is in serve's window.
func openRef(ctx context.Context, e runEnv, cfg *config.Config, src config.Sources, logger *slog.Logger, key string, ref config.SecretRef) (*store.Db, error) {
	url, err := cfg.ResolveRef(key, ref, src)
	if err != nil {
		return nil, usageErr(err.Error())
	}
	if ref.IsInline() {
		logger.Warn("inline secret used", "key", key)
	}
	db, err := store.Open(ctx, url, 2)
	if errors.Is(err, store.ErrInvalidConnString) {
		// Value-free: neither the URL nor the parser's message is printed.
		return nil, usageErr("config: " + key + ": invalid connection string")
	}
	if err != nil {
		return nil, err
	}
	pingCtx, cancel := context.WithTimeout(ctx, startupPingTimeout)
	defer cancel()
	if err := db.Ping(pingCtx); err != nil {
		db.Close()
		return nil, fmt.Errorf("postgres unreachable (%s): %w", key, err)
	}
	if e.SecretsPool != nil {
		e.SecretsPool(key, db)
	}
	if err := db.CheckLive(ctx); err != nil {
		db.Close()
		if errors.Is(err, store.ErrInRecovery) {
			return nil, usageErr("config: " + key + " names a standby; connect to the primary")
		}
		return nil, err
	}
	v, err := db.SchemaVersion(ctx)
	if err == nil {
		err = store.CheckServeSchema(v, store.SchemaLatest())
	}
	if err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

var systemActor = core.Actor{Kind: core.ActorSystem}

// failures prints the organisations a run could not finish and reports whether there were any.
func failures(e runEnv, fs []secrets.OrgFailure) bool {
	for _, f := range fs {
		fail(e, exitRuntime, fmt.Sprintf("organisation %s failed, the others went on; run the command again: %v", f.Org, f.Err))
	}
	return len(fs) > 0
}

// cmdSecretsRewrap wraps every data key with kek.key_ref (phase 3 of a rotation). It exits 0 only
// when its final census finds no data key under another KEK and every key opens.
func cmdSecretsRewrap(ctx context.Context, e runEnv, args []string) int {
	fs := newFlags(e, "secrets rewrap")
	path := fs.String("config", "", "configuration file")
	if !parseFlags(e, fs, args) {
		return exitUsage
	}
	s, err := openSecrets(ctx, e, config.CommandSecretsRewrap, *path)
	if err != nil {
		return failErr(e, err)
	}
	defer s.close()
	rep, err := secrets.Rewrap(ctx, s.app, s.maint, s.ring, systemActor)
	if err != nil {
		if rep.Rewrapped > 0 {
			fail(e, exitRuntime, fmt.Sprintf("stopped after rewrapping %d data keys; run the command again to do the rest", rep.Rewrapped))
		}
		return failErr(e, err)
	}
	failed := failures(e, rep.Failed)
	for _, k := range rep.Relabelled {
		_, _ = fmt.Fprintf(e.Stdout, "data key %s of organisation %s was labelled %s but %s opens it; the label is corrected\n", k.ID, k.Org, k.KekRef, k.OpenedBy)
	}
	damaged := map[string]int{}
	for _, k := range rep.Damaged {
		damaged[k.KekRef]++
		fail(e, exitRuntime, fmt.Sprintf("data key %s of organisation %s, labelled %s, opens with no configured KEK; it was left as it is (secrets recover --data-key)", k.ID, k.Org, k.KekRef))
	}
	remain := 0
	for _, id := range slices.Sorted(maps.Keys(rep.Remaining)) {
		n := rep.Remaining[id]
		remain += n
		if u := rep.Unreadable[id]; u > 0 {
			fail(e, exitRuntime, fmt.Sprintf("%d data keys are wrapped by %s, which is not configured", u, id))
			n -= u
		}
		n -= damaged[id]
		if n > 0 {
			fail(e, exitRuntime, fmt.Sprintf("%d data keys are still wrapped by %s; run the command again", n, id))
		}
	}
	_, _ = fmt.Fprintf(e.Stdout, "rewrapped %d data keys; %d remain\n", rep.Rewrapped, remain)
	if remain > 0 || failed || len(rep.Damaged) > 0 {
		return exitRuntime
	}
	return exitOK
}

// cmdSecretsCheck prints the data keys per KEK id and, with --retired-kek, exits 0 only when two
// counts of that KEK's data keys, --grace apart, are both 0 (phase 4 of a rotation).
func cmdSecretsCheck(ctx context.Context, e runEnv, args []string) int {
	fs := newFlags(e, "secrets check")
	path := fs.String("config", "", "configuration file")
	retired := fs.String("retired-kek", "", "id of the KEK to retire, as serve logs it (file#...)")
	grace := fs.Duration("grace", graceDefault, "time between the two counts, 1s to 1h; at least the longest transaction")
	if !parseFlags(e, fs, args) {
		return exitUsage
	}
	if *retired != "" && !kekIDPattern.MatchString(*retired) {
		return fail(e, exitUsage, "--retired-kek must be file# and 16 hex digits")
	}
	if *grace < graceMin || *grace > graceMax {
		return fail(e, exitUsage, "--grace must be from 1s to 1h")
	}
	cmd := config.CommandSecretsCheck
	if *retired != "" {
		cmd = config.CommandSecretsRetired
	}
	s, err := openSecrets(ctx, e, cmd, *path)
	if err != nil {
		return failErr(e, err)
	}
	defer s.close()
	if *retired != "" {
		switch {
		case *retired == s.ring.CurrentID():
			return fail(e, exitUsage, *retired+" is the primary KEK (kek.key_ref)")
		case !slices.Contains(s.ring.ExtraIDs(), *retired):
			return fail(e, exitUsage, *retired+" is not in kek.extra_key_refs; only the KEK itself can tell which data keys need it")
		}
	}
	census, err := secrets.Census(ctx, s.maint)
	if err != nil {
		return failErr(e, err)
	}
	for _, id := range slices.Sorted(maps.Keys(census)) {
		_, _ = fmt.Fprintf(e.Stdout, "%s %d\n", id, census[id])
	}
	if *retired == "" {
		return exitOK
	}
	rep, err := secrets.CheckRetired(ctx, s.app, s.maint, s.ring, *retired, *grace)
	if err != nil {
		return failErr(e, err)
	}
	if rep.Damaged > 0 {
		fail(e, exitOK, fmt.Sprintf("%d damaged data keys are labelled %s but open with no configured KEK and are not counted; secrets rewrap names them", rep.Damaged, *retired))
	}
	if rep.Mislabelled > 0 {
		fail(e, exitOK, fmt.Sprintf("%d data keys are labelled %s but another KEK opens them; run secrets rewrap to correct the labels", rep.Mislabelled, *retired))
	}
	since := fmt.Sprintf("the oldest (%s) since %s; wait for them or end them, then run the command again", rep.OldestRole, rep.OldestTx.UTC().Format(time.RFC3339))
	switch {
	case rep.OpenTx > 0 && !rep.Waited:
		return fail(e, exitRuntime, fmt.Sprintf("%d open transactions are older than the grace period, %s", rep.OpenTx, since))
	case rep.OpenTx > 0:
		return fail(e, exitRuntime, fmt.Sprintf("%d open transactions began before the first count, %s", rep.OpenTx, since))
	case rep.First > 0:
		return fail(e, exitRuntime, fmt.Sprintf("%d data keys are still wrapped by %s (check 1/2)", rep.First, *retired))
	case rep.Second > 0:
		return fail(e, exitRuntime, fmt.Sprintf("%d data keys are still wrapped by %s (check 2/2)", rep.Second, *retired))
	case !rep.Safe():
		return fail(e, exitRuntime, "the check did not finish; run the command again")
	}
	_, _ = fmt.Fprintf(e.Stdout, "%s may be removed from kek.extra_key_refs\n", *retired)
	return exitOK
}

// cmdSecretsRecover retires the active data keys that no longer open, those of a lost KEK or one
// damaged key, so that secrets can be written again; with --replace-server-keys it also has the
// server make its own keys again.
func cmdSecretsRecover(ctx context.Context, e runEnv, args []string) int {
	fs := newFlags(e, "secrets recover")
	path := fs.String("config", "", "configuration file")
	lost := fs.String("lost-kek", "", "id of the lost KEK, as serve logged it (file#...)")
	dataKey := fs.String("data-key", "", "id of one damaged data key, as secrets rewrap reports it")
	replace := fs.Bool("replace-server-keys", false, "delete the server-made keys that no longer open; only when the KEK is certainly gone")
	if !parseFlags(e, fs, args) {
		return exitUsage
	}
	o := secrets.RecoverOptions{LostKEK: *lost, ReplaceServerKeys: *replace}
	switch {
	case *lost != "" && *dataKey != "":
		return fail(e, exitUsage, "--lost-kek and --data-key exclude each other")
	case *dataKey != "":
		id, err := uuid.Parse(*dataKey)
		if err != nil || id == uuid.Nil {
			return fail(e, exitUsage, "--data-key must be a data key's id")
		}
		o.DataKey = id
	case !kekIDPattern.MatchString(*lost):
		return fail(e, exitUsage, "--lost-kek must be file# and 16 hex digits")
	}
	s, err := openSecrets(ctx, e, config.CommandSecretsRecover, *path)
	if err != nil {
		return failErr(e, err)
	}
	defer s.close()
	var opens *secrets.DataKeyOpensError
	rep, err := secrets.Recover(ctx, s.app, s.maint, s.ring, o, systemActor)
	switch {
	case errors.Is(err, secrets.ErrKEKConfigured):
		return fail(e, exitUsage, *lost+" is configured, so its data keys can be opened; use secrets rewrap, or --data-key for a damaged one")
	case errors.Is(err, secrets.ErrNoDataKey) && *dataKey != "":
		return fail(e, exitUsage, "no data key has the id "+*dataKey)
	case errors.Is(err, secrets.ErrNoDataKey):
		return fail(e, exitUsage, "no data key is wrapped by "+*lost+"; secrets check lists the ids in use")
	case errors.As(err, &opens):
		return fail(e, exitUsage, "data key "+*dataKey+" opens with "+opens.KEK+"; there is nothing to recover, and secrets rewrap corrects a wrong label")
	case errors.Is(err, secrets.ErrKEKUnavailable):
		return fail(e, exitUsage, "data key "+*dataKey+" is wrapped by a KEK that is not configured; add it to kek.extra_key_refs, or use --lost-kek")
	}
	failed := failures(e, rep.Failed) || len(rep.Opens) > 0
	for _, k := range rep.Opens {
		fail(e, exitRuntime, fmt.Sprintf("data key %s of organisation %s is labelled %s but %s opens it, so it was left alone; secrets rewrap corrects the label", k.ID, k.Org, k.KekRef, k.OpenedBy))
	}
	_, _ = fmt.Fprintf(e.Stdout, "retired %d data keys\n", rep.Retired)
	if rep.Replaced {
		_, _ = fmt.Fprintf(e.Stdout, "deleted %d server-made keys; the server makes new ones on first use\n", len(rep.ServerKeys))
	} else {
		printServerKeys(e, rep.ServerKeys)
	}
	if err != nil {
		return failErr(e, err)
	}
	if failed {
		return exitRuntime
	}
	return exitOK
}

// printServerKeys lists, per organisation, the server-made keys that no longer open.
func printServerKeys(e runEnv, keys []secrets.ServerKey) {
	for i := 0; i < len(keys); {
		org, fields := keys[i].Org, []string{}
		for ; i < len(keys) && keys[i].Org == org; i++ {
			fields = append(fields, keys[i].Field)
		}
		msg := "server-made keys that no longer open, organisation " + org.String() + ": " + strings.Join(fields, ", ")
		if slices.Contains(fields, secrets.GroupKeyField) {
			msg += "; every notification of the organisation fails until they are replaced"
		}
		fail(e, exitOK, msg+" (--replace-server-keys, only when the KEK is certainly gone)")
	}
}
