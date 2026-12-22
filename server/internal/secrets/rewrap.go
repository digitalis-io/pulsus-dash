package secrets

import (
	"context"
	"crypto/subtle"
	"errors"
	"fmt"
	"maps"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// KEK rotation (#603, T18-020). A re-wrap replaces a data key's wrapping, never the key itself, so
// secrets, cached data keys and AADs stay as they are. Enumeration runs on a pulsus_maint pool;
// every write runs on a pulsus_app pool in a transaction bound to one organisation.

const (
	rewrapPage = 500
	// orgBudget bounds one organisation's transaction, waits for its writers included.
	orgBudget = time.Minute
)

// OrgFailure is an organisation a run could not finish, and why. The run goes on with the others; a
// rerun tries it again.
type OrgFailure struct {
	Org core.OrgID
	Err error
}

// MislabelledKey is a data key whose label (KekRef, the row's kek_ref) is not the KEK that opens it.
type MislabelledKey struct {
	store.OrgDataKey
	OpenedBy string
}

// RewrapReport is the outcome of Rewrap. No configured KEK opens the data keys in Unreadable, counted
// by their label, a KEK that is not configured, nor those in Damaged, whose label is configured; both
// are left as they are. Relabelled ones had a wrong label, now corrected. Remaining is the final
// census, by label, of every key not under the primary: the rotation may go on only when it is empty.
type RewrapReport struct {
	Rewrapped             int
	Unreadable, Remaining map[string]int
	Damaged               []store.OrgDataKey
	Relabelled            []MislabelledKey
	Failed                []OrgFailure
}

type rewrapOptions struct {
	page     int32         // keys per scan; 0 = rewrapPage
	budget   time.Duration // one organisation's transaction; 0 = orgBudget
	afterOrg func()        // tests only: called after each organisation's commit
}

// Rewrap wraps every data key of every organisation, retired ones included, with ring's primary
// KEK, whatever KEK its label names, and corrects a wrong label. app is a pulsus_app pool and maint a
// pulsus_maint pool of the same database. Each organisation commits on its own, with one
// secret.kek_rewrap audit event per former KEK and one secret.kek_relabel per wrong label, so an
// interrupted run keeps what it did and another run does the rest; concurrent runs are harmless.
// A key it cannot open is reported and never changed, and an organisation that fails is reported
// without stopping the others. On error (the scan, the census or a cancelled ctx) the report holds
// what was committed, without Remaining.
func Rewrap(ctx context.Context, app, maint *store.Db, ring *Keyring, actor core.Actor) (RewrapReport, error) {
	return rewrap(ctx, app, maint, ring, actor, rewrapOptions{})
}

func rewrap(ctx context.Context, app, maint *store.Db, ring *Keyring, actor core.Actor, o rewrapOptions) (RewrapReport, error) {
	rep := RewrapReport{Unreadable: map[string]int{}}
	if ring == nil {
		return rep, ErrDisabled
	}
	var err error
	rep.Failed, err = eachOrg(ctx, maint, o.page, func(store.OrgDataKey) bool { return true },
		func(org core.OrgID, ids []uuid.UUID) error {
			var res orgRewrap
			if err := orgTx(ctx, app, o.budget, org, func(ctx context.Context, tx *store.OrgTx) error {
				res = orgRewrap{from: map[string]int{}, unreadable: map[string]int{}}
				return res.run(ctx, tx, ring, actor, ids)
			}); err != nil {
				return err
			}
			for _, n := range res.from {
				rep.Rewrapped += n
			}
			add(rep.Unreadable, res.unreadable)
			rep.Damaged = append(rep.Damaged, res.damaged...)
			rep.Relabelled = append(rep.Relabelled, res.relabelled...)
			if o.afterOrg != nil {
				o.afterOrg()
			}
			return nil
		})
	if err != nil {
		return rep, err
	}
	if err := maint.LiveTx(ctx, func(ctx context.Context, l *store.LiveTx) error {
		if err := l.Same(ctx, app); err != nil {
			return err
		}
		var err error
		rep.Remaining, err = l.KEKCensus(ctx)
		return err
	}); err != nil {
		return rep, err
	}
	delete(rep.Remaining, ring.CurrentID())
	return rep, nil
}

func add(to, from map[string]int) {
	for k, n := range from {
		to[k] += n
	}
}

// scanner enumerates data keys: a pulsus_maint pool, or a LiveTx on one.
type scanner interface {
	ScanDataKeys(ctx context.Context, after store.OrgDataKey, limit int32) ([]store.OrgDataKey, error)
}

// eachOrg scans the data keys in organisation order and calls fn once per organisation with the
// ids of its keys that match pick, whatever the page boundaries. An error of fn is collected and the
// scan goes on; a failed scan or a cancelled ctx ends it.
func eachOrg(ctx context.Context, maint scanner, page int32, pick func(store.OrgDataKey) bool, fn func(core.OrgID, []uuid.UUID) error) ([]OrgFailure, error) {
	if page == 0 {
		page = rewrapPage
	}
	var failed []OrgFailure
	var org core.OrgID
	var ids []uuid.UUID
	flush := func() error {
		if len(ids) == 0 {
			return nil
		}
		if err := fn(org, ids); err != nil {
			failed = append(failed, OrgFailure{Org: org, Err: err})
		}
		ids = nil
		return ctx.Err()
	}
	var after store.OrgDataKey
	for {
		keys, err := maint.ScanDataKeys(ctx, after, page)
		if err != nil {
			return failed, err
		}
		for _, k := range keys {
			if k.Org != org {
				if err := flush(); err != nil {
					return failed, err
				}
				org = k.Org
			}
			if pick(k) {
				ids = append(ids, k.ID)
			}
		}
		if len(keys) < int(page) {
			return failed, flush()
		}
		after = keys[len(keys)-1]
	}
}

func orgTx(ctx context.Context, app *store.Db, budget time.Duration, org core.OrgID, fn func(context.Context, *store.OrgTx) error) error {
	if budget == 0 {
		budget = orgBudget
	}
	ctx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	return app.Tx(ctx, org, fn)
}

// orgRewrap is one organisation's part of the report: from counts the re-wrapped keys per former KEK.
type orgRewrap struct {
	from, unreadable map[string]int
	damaged          []store.OrgDataKey
	relabelled       []MislabelledKey
}

// run re-wraps the keys ids, then appends the audit events: the row locks come before the audit
// lock, as in every secret write.
func (r *orgRewrap) run(ctx context.Context, tx *store.OrgTx, ring *Keyring, actor core.Actor, ids []uuid.UUID) error {
	for _, id := range ids {
		if err := r.key(ctx, tx, ring, id); err != nil {
			return err
		}
	}
	for _, k := range r.relabelled {
		if err := auditKey(ctx, tx, actor, "secret.kek_relabel", "data_key", k.ID.String(),
			map[string]any{"dek_id": k.ID.String(), "label": k.KekRef, "opened_by": k.OpenedBy, "to": ring.CurrentID()}); err != nil {
			return err
		}
	}
	for _, from := range slices.Sorted(maps.Keys(r.from)) {
		if err := auditKey(ctx, tx, actor, "secret.kek_rewrap", "data_key", ring.CurrentID(),
			map[string]any{"from": from, "to": ring.CurrentID(), "data_keys": r.from[from]}); err != nil {
			return err
		}
	}
	return nil
}

// key brings one data key under the primary, in wrapping and label. A key already there is only read,
// never locked.
func (r *orgRewrap) key(ctx context.Context, tx *store.OrgTx, ring *Keyring, id uuid.UUID) error {
	org, primary := uuid.UUID(tx.OrgID()), ring.CurrentID()
	for _, lock := range []bool{false, true} {
		row, found, err := tx.DataKey(ctx, id, lock)
		if err != nil || !found {
			return err
		}
		dek, opened, err := ring.openAny(org, id, row.Wrapped)
		if err != nil && !errors.Is(err, ErrBinding) {
			return err
		}
		k := store.OrgDataKey{Org: tx.OrgID(), ID: id, KekRef: row.KekRef}
		switch {
		case err != nil && ring.has(row.KekRef):
			r.damaged = append(r.damaged, k)
			return nil
		case err != nil:
			r.unreadable[row.KekRef]++
			return nil
		case opened == primary && row.KekRef == primary:
			clear(dek)
			return nil
		case !lock:
			clear(dek)
			continue // there is something to do: read it again under the lock
		}
		defer clear(dek)
		wrapped := row.Wrapped
		if opened != primary {
			if wrapped, err = ring.rewrap(org, id, dek); err != nil {
				return err
			}
			r.from[opened]++
		}
		ok, err := tx.RewrapDataKey(ctx, id, row.KekRef, primary, wrapped)
		if err != nil {
			return err
		}
		if !ok {
			return errors.New("secrets: a locked data key changed its KEK")
		}
		if row.KekRef != opened {
			r.relabelled = append(r.relabelled, MislabelledKey{OrgDataKey: k, OpenedBy: opened})
		}
	}
	return nil
}

// rewrap wraps dek with the primary, and proves that the new wrapping opens to the same key before the
// caller stores it.
func (k *Keyring) rewrap(org, dekID uuid.UUID, dek []byte) ([]byte, error) {
	out, _, err := k.wrapNew(org, dekID, dek)
	if err != nil {
		return nil, err
	}
	check, err := k.unwrap(k.current.id, org, dekID, out)
	defer clear(check)
	if err != nil || subtle.ConstantTimeCompare(check, dek) != 1 {
		return nil, errors.New("secrets: the new wrapping of a data key does not open")
	}
	return out, nil
}

// Census counts the data keys of every organisation by label (kek_ref), on a pulsus_maint pool.
func Census(ctx context.Context, maint *store.Db) (map[string]int, error) {
	return maint.KEKCensus(ctx)
}

// RetiredReport is the outcome of CheckRetired. First and Second are the two counts of the data keys
// that the KEK opens, whatever their labels. Damaged and Mislabelled are labelled with the KEK and do
// not need it: nothing configured opens the first, another KEK the second. OpenTx counts transactions
// that could still commit a key made with the KEK; OldestTx and OldestRole are the oldest one's.
type RetiredReport struct {
	First, Second, Damaged, Mislabelled, OpenTx int
	OldestTx                                    time.Time
	OldestRole                                  string
	Open                                        []store.OpenTx
	// Waited is set once the grace period has passed: OpenTx before it counts the transactions older
	// than the grace period, after it those that began before the first count.
	Waited bool
	// complete is set only when both counts ran, so that no partial report reads as safe.
	complete bool
}

// Safe reports whether the KEK may be removed from the configuration.
func (r RetiredReport) Safe() bool {
	return r.complete && r.First == 0 && r.Second == 0 && r.OpenTx == 0
}

// CheckRetired opens every data key twice, grace apart, and counts those that the KEK kekRef opens.
// ring must have that KEK (ErrKEKUnavailable), as nothing else can tell which keys need it. Each count
// runs on connections proven, in the transactions that read, to reach one live primary
// (store.ErrInRecovery, store.ErrOtherDatabase): a zero from any other says nothing. It stops with
// OpenTx set when a transaction of any role is older than grace at the start, or when one that was
// open at the first count still is at the second: a data key it made is in neither count. That is
// sound once no replica has kekRef as its primary. When the first count is not 0 it returns at once.
func CheckRetired(ctx context.Context, app, maint *store.Db, ring *Keyring, kekRef string, grace time.Duration) (RetiredReport, error) {
	return checkRetired(ctx, app, maint, ring, kekRef, grace, sleep)
}

func checkRetired(ctx context.Context, app, maint *store.Db, ring *Keyring, kekRef string, grace time.Duration, wait func(context.Context, time.Duration) error) (RetiredReport, error) {
	var rep RetiredReport
	switch {
	case ring == nil:
		return rep, ErrDisabled
	case !ring.has(kekRef):
		return rep, ErrKEKUnavailable
	}
	// open records the transactions that began at or before until; count the keys that need the KEK.
	open := func(ctx context.Context, l *store.LiveTx, until time.Time) error {
		o, err := l.OpenTransactions(ctx, until)
		rep.OpenTx, rep.OldestTx, rep.OldestRole = o.N, o.Oldest, o.Role
		return err
	}
	count := func(ctx context.Context, l *store.LiveTx, n *int) (err error) {
		*n, rep.Damaged, rep.Mislabelled, err = countNeeding(ctx, l, app, ring, kekRef)
		return err
	}
	var first time.Time
	err := maint.LiveTx(ctx, func(ctx context.Context, l *store.LiveTx) error {
		if err := l.Same(ctx, app); err != nil {
			return err
		}
		now, err := l.Clock(ctx)
		if err != nil {
			return err
		}
		if err := open(ctx, l, now.Add(-grace)); err != nil || rep.OpenTx > 0 {
			return err
		}
		if err := count(ctx, l, &rep.First); err != nil {
			return err
		}
		// Every transaction that began before this moment must have ended before the second count.
		first, err = l.Clock(ctx)
		return err
	})
	if err != nil || rep.OpenTx > 0 || rep.First > 0 {
		return rep, err
	}
	if err := wait(ctx, grace); err != nil {
		return rep, err
	}
	rep.Waited = true
	err = maint.LiveTx(ctx, func(ctx context.Context, l *store.LiveTx) error {
		if err := l.Same(ctx, app); err != nil {
			return err
		}
		if err := open(ctx, l, first); err != nil || rep.OpenTx > 0 {
			return err
		}
		return count(ctx, l, &rep.Second)
	})
	if err != nil || rep.OpenTx > 0 {
		return rep, err
	}
	rep.complete = true
	return rep, nil
}

// countNeeding opens every data key and counts those that the KEK kekRef opens, whatever their label.
// Of the keys labelled kekRef it counts apart those that nothing opens (damaged) and those that another
// KEK opens (mislabelled). Each organisation's keys are read in a transaction proven to reach l's
// database.
func countNeeding(ctx context.Context, l *store.LiveTx, app *store.Db, ring *Keyring, kekRef string) (needing, damaged, mislabelled int, err error) {
	failed, err := eachOrg(ctx, l, 0, func(store.OrgDataKey) bool { return true },
		func(org core.OrgID, ids []uuid.UUID) error {
			return orgTx(ctx, app, 0, org, func(ctx context.Context, tx *store.OrgTx) error {
				if err := l.SameTx(ctx, tx); err != nil {
					return err
				}
				for _, id := range ids {
					row, found, err := tx.DataKey(ctx, id, false)
					if err != nil {
						return err
					}
					if !found {
						return fmt.Errorf("secrets: data key %s is not visible to the application role", id)
					}
					dek, opened, err := ring.openAny(uuid.UUID(org), id, row.Wrapped)
					clear(dek)
					switch {
					case err != nil && !errors.Is(err, ErrBinding):
						return err
					case opened == kekRef:
						needing++
					case row.KekRef == kekRef && err != nil:
						damaged++
					case row.KekRef == kekRef:
						mislabelled++
					}
				}
				return nil
			})
		})
	if err != nil {
		return 0, 0, 0, err
	}
	if len(failed) > 0 {
		return 0, 0, 0, fmt.Errorf("secrets: organisation %s: %w", failed[0].Org, failed[0].Err)
	}
	return needing, damaged, mislabelled, nil
}

func sleep(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}
