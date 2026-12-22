package secrets

import (
	"context"
	"crypto/subtle"
	"errors"
	"fmt"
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

// RewrapReport is the outcome of Rewrap. Unreadable counts the data keys, per KEK id, wrapped by a KEK
// that is not configured; Damaged names those that do not open under their configured KEK (both are
// left as they are). Remaining is the final census, per KEK id, of every key not wrapped by the
// primary: the rotation may go on only when it is empty.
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
// KEK. app is a pulsus_app pool and maint a pulsus_maint pool of the same database. Each
// organisation commits on its own, with one secret.kek_rewrap audit event per former KEK, so an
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
	rep.Failed, err = eachOrg(ctx, maint, o.page, func(k store.OrgDataKey) bool { return k.KekRef != ring.CurrentID() },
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
			if o.afterOrg != nil {
				o.afterOrg()
			}
			return nil
		})
	if err != nil {
		return rep, err
	}
	if rep.Remaining, err = maint.KEKCensus(ctx); err != nil {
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

// eachOrg scans the data keys in organisation order and calls fn once per organisation with the
// ids of its keys that match pick, whatever the page boundaries. An error of fn is collected and the
// scan goes on; a failed scan or a cancelled ctx ends it.
func eachOrg(ctx context.Context, maint *store.Db, page int32, pick func(store.OrgDataKey) bool, fn func(core.OrgID, []uuid.UUID) error) ([]OrgFailure, error) {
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
}

// run re-wraps the keys ids, then appends the audit events: the row locks come before the audit
// lock, as in every secret write.
func (r *orgRewrap) run(ctx context.Context, tx *store.OrgTx, ring *Keyring, actor core.Actor, ids []uuid.UUID) error {
	for _, id := range ids {
		row, found, err := tx.DataKey(ctx, id, true)
		if err != nil {
			return err
		}
		if !found || row.KekRef == ring.CurrentID() {
			continue // re-wrapped by a concurrent run since the scan
		}
		wrapped, err := ring.rewrap(row.KekRef, uuid.UUID(tx.OrgID()), id, row.Wrapped)
		switch {
		case errors.Is(err, ErrKEKUnavailable):
			r.unreadable[row.KekRef]++
			continue
		case errors.Is(err, ErrBinding):
			r.damaged = append(r.damaged, store.OrgDataKey{Org: tx.OrgID(), ID: id, KekRef: row.KekRef})
			continue
		case err != nil:
			return err
		}
		ok, err := tx.RewrapDataKey(ctx, id, row.KekRef, ring.CurrentID(), wrapped)
		if err != nil {
			return err
		}
		if !ok {
			return errors.New("secrets: a locked data key changed its KEK")
		}
		r.from[row.KekRef]++
	}
	froms := make([]string, 0, len(r.from))
	for from := range r.from {
		froms = append(froms, from)
	}
	slices.Sort(froms)
	for _, from := range froms {
		if err := auditKey(ctx, tx, actor, "secret.kek_rewrap", "data_key", ring.CurrentID(),
			map[string]any{"from": from, "to": ring.CurrentID(), "data_keys": r.from[from]}); err != nil {
			return err
		}
	}
	return nil
}

// rewrap opens a data key wrapped by the KEK from and wraps it with the primary, and proves that the
// new wrapping opens to the same key before the caller stores it. The errors are unwrap's.
func (k *Keyring) rewrap(from string, org, dekID uuid.UUID, wrapped []byte) ([]byte, error) {
	dek, err := k.unwrap(from, org, dekID, wrapped)
	if err != nil {
		return nil, err
	}
	defer clear(dek)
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

// Census counts the data keys of every organisation per KEK id, on a pulsus_maint pool.
func Census(ctx context.Context, maint *store.Db) (map[string]int, error) {
	return maint.KEKCensus(ctx)
}

// RetiredReport is the outcome of CheckRetired. First and Second are the two counts of data keys that
// need the KEK; Damaged ones are not among them, as the KEK does not open them either. OpenTx counts
// application transactions that could still commit such a key, and OldestTx is the start of the oldest.
type RetiredReport struct {
	First, Second, Damaged, OpenTx int
	OldestTx                       time.Time
	OldestRole                     string
	Mislabelled                    int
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

// CheckRetired counts the data keys that need the KEK kekRef twice, grace apart. Before each count it
// proves that app and maint reach one live primary database (store.ErrInRecovery,
// store.ErrOtherDatabase), since a zero from any other says nothing. It stops with OpenTx set when an
// application transaction is older than grace at the start, or when one that was open at the first
// count still is at the second: a data key it made is in neither count. That is sound once no replica
// has kekRef as its primary. ring may be nil or lack the KEK; then damaged keys count as needing it.
// When the first count is not 0 it returns at once.
func CheckRetired(ctx context.Context, app, maint *store.Db, ring *Keyring, kekRef string, grace time.Duration) (RetiredReport, error) {
	return checkRetired(ctx, app, maint, ring, kekRef, grace, sleep)
}

func checkRetired(ctx context.Context, app, maint *store.Db, ring *Keyring, kekRef string, grace time.Duration, wait func(context.Context, time.Duration) error) (RetiredReport, error) {
	var rep RetiredReport
	if err := checkPools(ctx, app, maint); err != nil {
		return rep, err
	}
	_, _, now, err := app.ClockSample(ctx)
	if err != nil {
		return rep, err
	}
	if rep.OpenTx, rep.OldestTx, err = app.OpenTransactions(ctx, now.Add(-grace)); err != nil || rep.OpenTx > 0 {
		return rep, err
	}
	if rep.First, rep.Damaged, err = countNeeding(ctx, app, maint, ring, kekRef); err != nil || rep.First > 0 {
		return rep, err
	}
	// Every transaction that began before this moment must have ended before the second count.
	if _, _, now, err = app.ClockSample(ctx); err != nil {
		return rep, err
	}
	if err := wait(ctx, grace); err != nil {
		return rep, err
	}
	rep.Waited = true
	if err := checkPools(ctx, app, maint); err != nil {
		return rep, err
	}
	if rep.OpenTx, rep.OldestTx, err = app.OpenTransactions(ctx, now); err != nil || rep.OpenTx > 0 {
		return rep, err
	}
	if rep.Second, rep.Damaged, err = countNeeding(ctx, app, maint, ring, kekRef); err != nil {
		return rep, err
	}
	rep.complete = true
	return rep, nil
}

// checkPools refuses a standby and two pools of different databases.
func checkPools(ctx context.Context, app, maint *store.Db) error {
	for _, d := range []*store.Db{maint, app} {
		if err := d.CheckLive(ctx); err != nil {
			return err
		}
	}
	return maint.CheckSameDatabase(ctx, app)
}

// countNeeding counts the data keys wrapped by kekRef, apart those that ring proves damaged: it has
// the KEK, and the KEK does not open them.
func countNeeding(ctx context.Context, app, maint *store.Db, ring *Keyring, kekRef string) (needing, damaged int, err error) {
	census, err := maint.KEKCensus(ctx)
	if err != nil {
		return 0, 0, err
	}
	if census[kekRef] == 0 || ring == nil || !ring.has(kekRef) {
		return census[kekRef], 0, nil
	}
	failed, err := eachOrg(ctx, maint, 0, func(k store.OrgDataKey) bool { return k.KekRef == kekRef },
		func(org core.OrgID, ids []uuid.UUID) error {
			return orgTx(ctx, app, 0, org, func(ctx context.Context, tx *store.OrgTx) error {
				for _, id := range ids {
					row, found, err := tx.DataKey(ctx, id, false)
					if err != nil {
						return err
					}
					if found && row.KekRef != kekRef {
						continue // re-wrapped since the scan
					}
					needing++
					if !found {
						continue
					}
					dek, err := ring.unwrap(row.KekRef, uuid.UUID(org), id, row.Wrapped)
					clear(dek)
					if errors.Is(err, ErrBinding) {
						needing--
						damaged++
					}
				}
				return nil
			})
		})
	if err != nil {
		return 0, 0, err
	}
	if len(failed) > 0 {
		return 0, 0, fmt.Errorf("secrets: organisation %s: %w", failed[0].Org, failed[0].Err)
	}
	return needing, damaged, nil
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
