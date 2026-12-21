package secrets

import (
	"context"
	"crypto/subtle"
	"encoding/json"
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

// ErrKEKConfigured refuses Recover for a KEK that this process has: its data keys still open.
var ErrKEKConfigured = errors.New("secrets: the KEK is configured")

const (
	rewrapPage = 500
	// orgBudget bounds one organisation's transaction, waits for its writers included.
	orgBudget = time.Minute
)

// RewrapReport is the outcome of Rewrap. The maps count data keys per KEK id: Unreadable ones are
// wrapped by a KEK that is not configured, Damaged ones do not open under their configured KEK
// (both are left as they are), and Remaining is the final census of every key not wrapped by the
// primary. The rotation may go on only when Remaining is empty.
type RewrapReport struct {
	Rewrapped             int
	Unreadable, Remaining map[string]int
	Damaged               []store.OrgDataKey
	Failed                []OrgFailure
}

// OrgFailure is an organisation a run could not finish, and why.
type OrgFailure struct {
	Org core.OrgID
	Err error
}

// The server-made keys an organisation owns.
const (
	GroupKeyField    = "notify.group-key"
	InstanceKeyField = "alerting.instance-key"
	VAPIDKeyField    = "alerting.push.vapid"
)

// ErrDataKeyOpens and ErrNoDataKey refuse Recover.
var (
	ErrDataKeyOpens = errors.New("secrets: the data key opens")
	ErrNoDataKey    = errors.New("secrets: no such data key")
)

// RecoverOptions choose the data keys to retire.
type RecoverOptions struct {
	LostKEK           string
	DataKey           uuid.UUID
	ReplaceServerKeys bool
}

// ServerKey is a server-made key that no longer opens.
type ServerKey struct {
	Org   core.OrgID
	Field string
}

// RecoverReport is the outcome of Recover.
type RecoverReport struct {
	Retired    int
	ServerKeys []ServerKey
	Replaced   bool
	Failed     []OrgFailure
}

// RetiredReport is the outcome of CheckRetired.
type RetiredReport struct {
	First, Second, Damaged, OpenTx int
	OldestTx                       time.Time
}

// Safe is a stub.
func (r RetiredReport) Safe() bool { return r.First+r.Second+r.OpenTx == 0 }

type rewrapOptions struct {
	page     int32 // keys per scan; 0 = rewrapPage
	budget   time.Duration
	afterOrg func() // tests only: called after each organisation's commit
}

// Rewrap wraps every data key of every organisation, retired ones included, with ring's primary
// KEK. app is a pulsus_app pool and maint a pulsus_maint pool of the same database. Each
// organisation commits on its own, with one secret.kek_rewrap audit event per former KEK, so an
// interrupted run keeps what it did and another run does the rest; concurrent runs are harmless.
// A key it cannot open is counted and never changed. On error the report holds what was committed,
// without Remaining.
func Rewrap(ctx context.Context, app, maint *store.Db, ring *Keyring, actor core.Actor) (RewrapReport, error) {
	return rewrap(ctx, app, maint, ring, actor, rewrapOptions{})
}

func rewrap(ctx context.Context, app, maint *store.Db, ring *Keyring, actor core.Actor, o rewrapOptions) (RewrapReport, error) {
	rep := RewrapReport{Unreadable: map[string]int{}}
	if ring == nil {
		return rep, ErrDisabled
	}
	err := eachOrg(ctx, maint, o.page, func(k store.OrgDataKey) bool { return k.KekRef != ring.CurrentID() },
		func(org core.OrgID, ids []uuid.UUID) error {
			var res orgRewrap
			err := orgTx(ctx, app, org, func(ctx context.Context, tx *store.OrgTx) error {
				res = orgRewrap{from: map[string]int{}, unreadable: map[string]int{}, damaged: map[string]int{}}
				return res.run(ctx, tx, ring, actor, ids)
			})
			if err != nil {
				return fmt.Errorf("secrets: rewrap organisation %s: %w", org, err)
			}
			for _, n := range res.from {
				rep.Rewrapped += n
			}
			add(rep.Unreadable, res.unreadable)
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
// ids of its keys that match pick, whatever the page boundaries.
func eachOrg(ctx context.Context, maint *store.Db, page int32, pick func(store.OrgDataKey) bool, fn func(core.OrgID, []uuid.UUID) error) error {
	if page == 0 {
		page = rewrapPage
	}
	var org core.OrgID
	var ids []uuid.UUID
	flush := func() error {
		if len(ids) == 0 {
			return nil
		}
		err := fn(org, ids)
		ids = nil
		return err
	}
	var after store.OrgDataKey
	for {
		keys, err := maint.ScanDataKeys(ctx, after, page)
		if err != nil {
			return err
		}
		for _, k := range keys {
			if k.Org != org {
				if err := flush(); err != nil {
					return err
				}
				org = k.Org
			}
			if pick(k) {
				ids = append(ids, k.ID)
			}
		}
		if len(keys) < int(page) {
			return flush()
		}
		after = keys[len(keys)-1]
	}
}

func orgTx(ctx context.Context, app *store.Db, org core.OrgID, fn func(context.Context, *store.OrgTx) error) error {
	ctx, cancel := context.WithTimeout(ctx, orgBudget)
	defer cancel()
	return app.Tx(ctx, org, fn)
}

// orgRewrap counts one organisation's keys per KEK id: from holds the re-wrapped ones.
type orgRewrap struct{ from, unreadable, damaged map[string]int }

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
			r.damaged[row.KekRef]++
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
		if err := auditKey(ctx, tx, actor, "secret.kek_rewrap", ring.CurrentID(),
			map[string]any{"from": from, "to": ring.CurrentID(), "data_keys": r.from[from]}); err != nil {
			return err
		}
	}
	return nil
}

// auditKey appends one event about data keys; diff names KEK and data key ids and counts only.
func auditKey(ctx context.Context, tx *store.OrgTx, actor core.Actor, action, resource string, diff map[string]any) error {
	b, err := json.Marshal(diff)
	if err != nil {
		return fmt.Errorf("secrets: audit diff: %w", err)
	}
	id, err := core.NewID()
	if err != nil {
		return fmt.Errorf("secrets: audit id: %w", err)
	}
	_, err = tx.AppendAudit(ctx, core.AuditEvent{ID: id, At: time.Now(), Actor: actor, Action: action,
		ResourceKind: "data_key", ResourceID: resource, Diff: b})
	return err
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

// CheckRetired is not yet safe against another database.
func CheckRetired(ctx context.Context, app, maint *store.Db, ring *Keyring, kekRef string, grace time.Duration) (RetiredReport, error) {
	return checkRetired(ctx, app, maint, ring, kekRef, grace, sleep)
}

func checkRetired(ctx context.Context, _, maint *store.Db, _ *Keyring, kekRef string, grace time.Duration, wait func(context.Context, time.Duration) error) (RetiredReport, error) {
	c, err := maint.KEKCensus(ctx)
	if err != nil || c[kekRef] > 0 {
		return RetiredReport{First: c[kekRef]}, err
	}
	if err := wait(ctx, grace); err != nil {
		return RetiredReport{}, err
	}
	c, err = maint.KEKCensus(ctx)
	return RetiredReport{Second: c[kekRef]}, err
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

// Recover retires the active data key of every organisation whose active key is wrapped by the lost
// KEK, so that the next write there makes a new data key under the primary. It deletes nothing: the
// secrets under the retired keys stay unreadable without the lost KEK, and open again if it is found
// and configured as an extra key. A KEK that ring has is refused with ErrKEKConfigured. Each
// organisation commits on its own, with a secret.dek_retire audit event. It returns the number of
// keys retired; a rerun retires none. Pools as in Rewrap.
func Recover(ctx context.Context, app, maint *store.Db, ring *Keyring, o RecoverOptions, actor core.Actor) (RecoverReport, error) {
	return recoverKeys(ctx, app, maint, ring, o, actor, rewrapOptions{})
}

func recoverKeys(ctx context.Context, app, maint *store.Db, ring *Keyring, o RecoverOptions, actor core.Actor, _ rewrapOptions) (RecoverReport, error) {
	n, err := retireLost(ctx, app, maint, ring, o.LostKEK, actor)
	return RecoverReport{Retired: n}, err
}

func retireLost(ctx context.Context, app, maint *store.Db, ring *Keyring, lost string, actor core.Actor) (int, error) {
	if ring == nil {
		return 0, ErrDisabled
	}
	if ring.has(lost) {
		return 0, ErrKEKConfigured
	}
	total := 0
	err := eachOrg(ctx, maint, 0, func(k store.OrgDataKey) bool { return k.KekRef == lost },
		func(org core.OrgID, _ []uuid.UUID) error {
			retired := false
			err := orgTx(ctx, app, org, func(ctx context.Context, tx *store.OrgTx) error {
				retired = false
				row, found, err := tx.ActiveDataKey(ctx)
				if err != nil || !found {
					return err
				}
				if row, found, err = tx.DataKey(ctx, row.ID, true); err != nil || !found || row.KekRef != lost || row.RetiredAt != nil {
					return err
				}
				if err := tx.RetireDataKey(ctx, row.ID); err != nil {
					return err
				}
				retired = true
				return auditKey(ctx, tx, actor, "secret.dek_retire", row.ID.String(), map[string]any{"kek_ref": lost, "dek_id": row.ID.String()})
			})
			if err != nil {
				return fmt.Errorf("secrets: recover organisation %s: %w", org, err)
			}
			if retired {
				total++
			}
			return nil
		})
	return total, err
}
