// Package silenceapi is the API's service of silences (ALR-077, ALR-078, ADR-0098): it lists, makes, changes and ends them, and says what one
// would cover. What a silence matches and when it holds is package silences'; whether it holds a message back is decided by the dispatcher
// alone, when the message is decided.
//
// A save takes the organisation's lock of the silences alone, and counts by the database's time after it. So once it has answered, no
// message is decided that doesn't know of it. Anything that lets an alert through again asks the leader to look at once (wake).
package silenceapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/history"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/silences"
	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
	"github.com/digitalis-io/pulsus-dash/server/internal/boards"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The limits.
const (
	MaxOpen     = 500       // silences of an organisation that aren't over
	MaxBody     = 256 << 10 // bytes of a silence as it is sent
	minReason   = 3
	maxReason   = 500
	lockTimeout = 2 * time.Second // for the decisions under way
	// countTimeout bounds the count of what a silence covers that is only for the audit log.
	countTimeout = time.Second
	// messagesTimeout bounds the count of the messages on their way, after a save is there.
	messagesTimeout = 2 * time.Second
	// previewMessagesTimeout is the same for a preview, which somebody waits for at each change of a form.
	previewMessagesTimeout = 500 * time.Millisecond
	statementTimeout       = 5 * time.Second
)

// Options configure a Service.
type Options struct {
	DB *store.Db
	// History opens and makes the ids of alerts, and has the redaction policy.
	History *history.Service
	Authz   core.Authorizer // nil: the built-in roles
	Logger  *slog.Logger
	Cache   *policy.Cache // of compiled notification policies; nil makes one
}

// Service is the API's service.
type Service struct{ o Options }

// New returns the service.
func New(o Options) *Service {
	o.Authz = authz.Or(o.Authz)
	if o.Logger == nil {
		o.Logger = slog.New(slog.DiscardHandler)
	}
	if o.Cache == nil {
		o.Cache = policy.NewCache()
	}
	return &Service{o: o}
}

// errBusy is a save that couldn't have the lock in time: nothing was written.
var errBusy = &core.HistoryUnavailable{Reason: core.ReasonStoreUnavailable, Err: errors.New("silenceapi: messages are being decided")}

// view runs fn in a transaction with the redaction policy and the key of the alerts' ids.
func (s *Service) view(ctx context.Context, rc *core.RequestCtx, readOnly bool, fn func(ctx context.Context, v *history.View, read core.RuleSet) error) error {
	if err := history.FullScope(rc); err != nil {
		return err
	}
	read, err := s.o.Authz.ReadableRules(ctx, rc)
	if err != nil {
		return fmt.Errorf("silenceapi: readable rules: %w", err)
	}
	return s.o.History.View(ctx, rc.Org, readOnly, func(ctx context.Context, v *history.View) error {
		if err := v.Tx.DisableJIT(ctx); err != nil {
			return err
		}
		return fn(ctx, v, read)
	})
}

// lock takes the lock of a save and returns the time by which it counts, in whole milliseconds as the API has them.
func lock(ctx context.Context, tx *store.OrgTx) (time.Time, error) {
	if err := tx.SetLockTimeout(ctx, lockTimeout); err != nil {
		return time.Time{}, err
	}
	now, err := tx.LockSilences(ctx)
	if store.SQLState(err) == "55P03" {
		return time.Time{}, errBusy
	}
	return now.Truncate(time.Millisecond), err
}

// input is a silence as it was sent, read as far as that needs nothing else. scope is as the API has it: its alerts by the ids of the API.
type input struct {
	silences.Input
	scope    silences.Scope
	schedule *silences.Schedule // nil: none was sent
	reason   string
}

func readInput(raw []byte, whole bool) (input, error) {
	var in input
	var err error
	if in.Input, err = silences.ParseInput(raw); err != nil {
		return in, refusal(err, "")
	}
	if in.UID != nil && (!uidPattern.MatchString(*in.UID) || slices.Contains(routeNames, *in.UID)) {
		return in, invalid(silences.CodeSchema, "/uid")
	}
	if in.Scope == nil {
		return in, unprocessable(silences.CodeEmpty, "/scope")
	}
	if in.scope, err = parseScope(in.Scope); err != nil {
		return in, refusal(err, "/scope")
	}
	switch {
	case in.Schedule != nil:
		sched, err := silences.ParseSchedule(in.Schedule)
		if err != nil {
			return in, refusal(err, "/schedule")
		}
		in.schedule = &sched
	case whole:
		return in, unprocessable(silences.CodeEndMissing, "/schedule")
	}
	if !whole {
		return in, nil
	}
	if in.Reason != nil {
		in.reason = strings.TrimSpace(*in.Reason)
	}
	if n := utf8.RuneCountInString(in.reason); n < minReason || n > maxReason {
		return in, unprocessable(codeReason, "/reason")
	}
	return in, nil
}

// parseScope is silences.ParseScope for a scope whose alerts have the ids of the API.
func parseScope(raw []byte) (silences.Scope, error) {
	var ids struct {
		Alerts []silences.AlertRef `json:"alerts"`
	}
	if err := json.Unmarshal(raw, &ids); err != nil || len(ids.Alerts) == 0 {
		return silences.ParseScope(raw)
	}
	var whole map[string]json.RawMessage
	if err := json.Unmarshal(raw, &whole); err != nil {
		return silences.Scope{}, &silences.Error{Code: silences.CodeSchema}
	}
	hashed := make([]silences.AlertRef, len(ids.Alerts))
	for i, a := range ids.Alerts {
		hashed[i] = silences.AlertRef{Rule: a.Rule, Instance: "0000000000000000"} // resolve looks at the ids
	}
	b, err := json.Marshal(hashed)
	if err != nil {
		return silences.Scope{}, err
	}
	whole["alerts"] = b
	if raw, err = json.Marshal(whole); err != nil {
		return silences.Scope{}, err
	}
	s, err := silences.ParseScope(raw)
	s.Alerts = ids.Alerts
	return s, err
}

// target is what a save or a preview is about: the scope as it is stored, with its alerts' keys, and what it covers of the rules that the
// caller may read. others: it may cover alerts of further rules.
type target struct {
	scope      []byte
	keys       [][]byte
	facts      *facts
	matcher    silences.Matcher
	everything bool
	cover      cover
	others     bool
}

// look finds out what the scope of in covers now. cur is the stored silence that is changed, or nil: a scope that is sent back as it is shown
// stays as it is stored, whatever has become unknown or masked since.
func (s *Service) look(ctx context.Context, rc *core.RequestCtx, v *history.View, read core.RuleSet, in input, cur *stored) (target, error) {
	f, err := loadRules(ctx, v.Tx, read)
	if err != nil {
		return target{}, err
	}
	if err := f.loadAlerts(ctx, v.Tx); err != nil {
		return target{}, err
	}
	t := target{facts: f}
	var scope silences.Scope
	if cur != nil && cur.sameScope(in.scope, v) {
		t.scope, t.keys, scope = cur.Scope, cur.AlertKeys, cur.scope
	} else if scope, t.keys, err = s.resolve(ctx, rc, v, f, in.scope); err != nil {
		return target{}, err
	} else if t.scope, err = json.Marshal(scope); err != nil {
		return target{}, fmt.Errorf("silenceapi: scope: %w", err)
	}
	t.matcher = scope.Matcher(keysOf(t.keys))
	if t.matcher.NeedsPlaces() {
		if err := f.loadPlaces(ctx, v.Tx); err != nil {
			return target{}, err
		}
	}
	t.others = !read.All && !f.nameAll(scope)
	t.everything = scope.Everything
	t.cover, err = f.cover(t.matcher, scope.Everything)
	return t, err
}

// nameAll is whether the scope names the rules that it covers, all of them known.
func (f *facts) nameAll(s silences.Scope) bool {
	uids := slices.Clone(s.Rules)
	for _, a := range s.Alerts {
		uids = append(uids, a.Rule)
	}
	return len(uids) > 0 && !slices.ContainsFunc(uids, func(uid string) bool { _, ok := f.byUID[uid]; return !ok })
}

func keysOf(raw [][]byte) []silences.Key {
	out := make([]silences.Key, 0, len(raw))
	for _, b := range raw {
		var k silences.Key
		if len(b) == len(k) {
			copy(k[:], b)
			out = append(out, k)
		}
	}
	return out
}

// resolve is the scope as it is stored: the alerts by their labels hash. What the caller can't read, what is gone and what is in a Personal
// area is unknown, all in the same words.
func (s *Service) resolve(ctx context.Context, rc *core.RequestCtx, v *history.View, f *facts, scope silences.Scope) (silences.Scope, [][]byte, error) {
	known := func(uid string) (*rule, bool) {
		i, ok := f.byUID[uid]
		if !ok {
			return nil, false
		}
		return &f.rules[i], true
	}
	unknown := func(format string, args ...any) error {
		return unprocessable(codeUnknown, fmt.Sprintf("/scope/"+format, args...))
	}
	var keys [][]byte
	alerts := slices.Clone(scope.Alerts)
	for i, a := range alerts {
		r, ok := known(a.Rule)
		if !ok {
			return scope, nil, unknown("alerts/%d/rule", i)
		}
		lh, ok := v.OpenInstance(r.ID, a.Instance)
		if !ok {
			return scope, nil, unknown("alerts/%d/instance", i)
		}
		k := silences.AlertKey(r.ID, lh)
		keys = append(keys, k[:])
		alerts[i].Instance = fmt.Sprintf("%x", lh)
	}
	scope.Alerts = alerts
	for i, uid := range scope.Rules {
		if _, ok := known(uid); !ok {
			return scope, nil, unknown("rules/%d", i)
		}
	}
	folders, boards, err := s.places(ctx, rc, v.Tx, scope.Folders, scope.Boards)
	if err != nil {
		return scope, nil, err
	}
	for i, uid := range scope.Folders {
		if _, ok := folders[uid]; !ok {
			return scope, nil, unknown("folders/%d", i)
		}
	}
	for i, uid := range scope.Boards {
		if _, ok := boards[uid]; !ok {
			return scope, nil, unknown("boards/%d", i)
		}
	}
	if err := f.checkMasked(scope, v.Policy()); err != nil {
		return scope, nil, refusal(err, "/scope")
	}
	return scope, keys, nil
}

// places are the titles of the folders and boards that are in Shared and that the caller may read.
func (s *Service) places(ctx context.Context, rc *core.RequestCtx, tx *store.OrgTx, folders, bs []string) (map[string]string, map[string]string, error) {
	fs, out, err := tx.SharedPlaces(ctx, folders, bs)
	if err != nil {
		return nil, nil, err
	}
	for uid := range out {
		ok, err := s.o.Authz.BoardAllowed(ctx, rc, core.PermBoardRead, uid)
		if err != nil {
			return nil, nil, fmt.Errorf("silenceapi: board access: %w", err)
		}
		if !ok {
			delete(out, uid)
		}
	}
	return fs, out, nil
}

// confirm refuses a broad silence whose count wasn't confirmed, and any for which a smaller count was.
func (t target) confirm(rules *int64) error {
	n := int64(t.cover.toConfirm())
	if (rules == nil && !t.cover.broad()) || (rules != nil && *rules >= n) {
		return nil
	}
	return &Refused{Kind: Conflict, Code: codeConfirm, Rules: n, Unsure: int64(t.cover.mayWell), Alerts: int64(len(t.cover.alerts))}
}

// fixed is the schedule as it is stored: a length becomes the moments that it stands for, by the database's time.
func fixed(s silences.Schedule, now time.Time) silences.Schedule {
	if s.Minutes == nil {
		return s
	}
	from := now.UnixMilli()
	until := from + *s.Minutes*time.Minute.Milliseconds()
	return silences.Schedule{From: &from, Until: &until}
}

// change are the windows that the schedule makes of the stored ones (none: of a new silence).
func change(ws []silences.Window, sched silences.Schedule, now time.Time) ([]silences.Window, error) {
	out, err := silences.Change(ws, sched, now)
	return out, refusal(err, "/schedule")
}

// Create makes a silence of the body.
func (s *Service) Create(ctx context.Context, rc *core.RequestCtx, body []byte) (Saved, error) {
	in, err := readInput(body, true)
	if err != nil {
		return Saved{}, err
	}
	id, err := core.NewID()
	if err != nil {
		return Saved{}, fmt.Errorf("silenceapi: id: %w", err)
	}
	r := store.SilenceRow{ID: id, Reason: in.reason, CreatedBy: rc.Actor}
	if in.UID != nil {
		r.UID = *in.UID
	} else if r.UID, err = boards.NewUID(); err != nil {
		return Saved{}, fmt.Errorf("silenceapi: uid: %w", err)
	}
	var out Saved
	var about []string
	err = s.view(ctx, rc, false, func(ctx context.Context, v *history.View, read core.RuleSet) error {
		taken := &Refused{Kind: Conflict, Code: codeTaken}
		if _, there, err := find(ctx, v.Tx, r.UID, time.Now()); err != nil {
			return err
		} else if there {
			return taken
		}
		t, err := s.look(ctx, rc, v, read, in, nil)
		if err != nil {
			return err
		}
		if err := t.confirm(in.ConfirmRules); err != nil {
			return err
		}
		n, err := s.counts(ctx, v.Tx, t, read)
		if err != nil {
			return err
		}
		about = t.facts.hexKeys(t.cover.alerts)
		now, err := lock(ctx, v.Tx)
		if err != nil {
			return err
		}
		if n, err := v.Tx.CountOpenSilences(ctx, now); err != nil {
			return err
		} else if n >= MaxOpen {
			return unprocessable(silences.CodeLimit, "")
		}
		ws, err := change(nil, *in.schedule, now)
		if err != nil {
			return err
		}
		if r.Schedule, err = json.Marshal(fixed(*in.schedule, now)); err != nil {
			return fmt.Errorf("silenceapi: schedule: %w", err)
		}
		r.Scope, r.AlertKeys, r.LastEnd, r.CreatedAt = t.scope, t.keys, silences.LastEnd(ws), now
		ok, err := v.Tx.InsertSilence(ctx, r, ws)
		if err != nil {
			return err
		}
		if !ok {
			return taken
		}
		if err := audit(ctx, v.Tx, rc, "silence.create", r, now, n, nil); err != nil {
			return err
		}
		out, err = s.saved(ctx, rc, v, t, r.UID, now, true)
		return err
	})
	if err == nil {
		out.OnTheirWay = s.onTheirWay(ctx, rc, about, out.Silence.State == StateActive, messagesTimeout)
	}
	return out, s.done(ctx, rc, "create", r.UID, true, err)
}

// done logs a change, and is asked(err).
func (s *Service) done(ctx context.Context, rc *core.RequestCtx, op, uid string, changed bool, err error) error {
	if err == nil && changed {
		s.o.Logger.InfoContext(ctx, "silence_changed", "op", op, "silence", uid, "org", rc.Org.String(), "request_id", rc.RequestID)
	}
	return asked(err)
}

// onTheirWay is how many messages about the alerts are decided and not finished, or nil when that can't be found out within limit. It has a
// transaction of its own: with many messages waiting it is slow, and neither a save nor the decisions beside it wait for it.
func (s *Service) onTheirWay(ctx context.Context, rc *core.RequestCtx, alerts []string, holds bool, limit time.Duration) *int64 {
	var n int64
	if !holds || len(alerts) == 0 {
		return &n
	}
	ctx, cancel := context.WithTimeout(ctx, limit+500*time.Millisecond) // for the connection too
	defer cancel()
	err := s.o.DB.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.DisableJIT(ctx); err != nil {
			return err
		}
		if err := tx.SetStatementTimeout(ctx, limit); err != nil {
			return err
		}
		var err error
		n, err = tx.MessagesOnTheirWay(ctx, alerts)
		return err
	})
	if err != nil {
		s.o.Logger.WarnContext(ctx, "silence_messages_not_counted", "org", rc.Org.String(), "request_id", rc.RequestID, "error", err.Error())
		return nil
	}
	return &n
}

// saved is the answer to a save, but for the messages on their way.
func (s *Service) saved(ctx context.Context, rc *core.RequestCtx, v *history.View, t target, uid string, now time.Time, changed bool) (Saved, error) {
	it, ok, err := find(ctx, v.Tx, uid, now)
	if err != nil || !ok {
		return Saved{}, fmt.Errorf("silenceapi: the saved silence %s: %v %w", uid, ok, err)
	}
	list, err := s.show(ctx, rc, v, t.facts, []store.SilenceItem{it}, now)
	if err != nil {
		return Saved{}, err
	}
	out := Saved{Silence: list[0], Changed: changed}
	out.Unsure, err = t.unsure(v.Policy())
	return out, err
}

func find(ctx context.Context, tx *store.OrgTx, uid string, now time.Time) (store.SilenceItem, bool, error) {
	items, err := tx.Silences(ctx, store.SilenceFilter{Now: now, UID: uid, Limit: 1})
	if err != nil || len(items) == 0 {
		return store.SilenceItem{}, false, err
	}
	return items[0], true, nil
}

// open is the silence, that isn't over and is still the version ifMatch (nil: any).
func open(r store.SilenceRow, ok bool, now time.Time, ifMatch *int64) error {
	switch {
	case !ok:
		return core.ErrNotFound
	case ifMatch != nil && r.Etag != *ifMatch:
		return &Refused{Kind: Conflict, Code: codeStale}
	case !r.LastEnd.After(now):
		return &Refused{Kind: Conflict, Code: codeEnded}
	}
	return nil
}

// Update makes the silence what the body says, over its version ifMatch. What is sent as it was shown isn't changed.
func (s *Service) Update(ctx context.Context, rc *core.RequestCtx, uid string, ifMatch int64, body []byte) (Saved, error) {
	in, err := readInput(body, true)
	if err != nil {
		return Saved{}, err
	}
	if in.UID != nil && *in.UID != uid {
		return Saved{}, invalid(silences.CodeSchema, "/uid")
	}
	var out Saved
	var about []string
	err = s.view(ctx, rc, false, func(ctx context.Context, v *history.View, read core.RuleSet) error {
		now, err := v.Tx.SilenceClock(ctx)
		if err != nil {
			return err
		}
		it, ok, err := find(ctx, v.Tx, uid, now)
		if err != nil {
			return err
		}
		if err := open(it.SilenceRow, ok, now, &ifMatch); err != nil {
			return s.withCurrent(ctx, rc, v, read, it, now, err)
		}
		cur := parse(it.SilenceRow)
		if cur.schedule == nil { // nobody could have seen what the change replaces
			return &Refused{Kind: Conflict, Code: codeUnreadable}
		}
		t, err := s.look(ctx, rc, v, read, in, &cur)
		if err != nil {
			return err
		}
		about = t.facts.hexKeys(t.cover.alerts)
		newScope := string(t.scope) != string(cur.Scope)
		newSchedule := !cur.schedule.Same(*in.schedule)
		if !newScope && !newSchedule && in.reason == cur.Reason {
			out, err = s.saved(ctx, rc, v, t, uid, now, false)
			return err
		}
		if newScope || newSchedule {
			if err := t.confirm(in.ConfirmRules); err != nil {
				return err
			}
		}
		n, err := s.counts(ctx, v.Tx, t, read)
		if err != nil {
			return err
		}
		if now, err = lock(ctx, v.Tx); err != nil {
			return err
		}
		r, ok, err := v.Tx.SilenceForUpdate(ctx, uid)
		if err != nil {
			return err
		}
		if err := open(r, ok, now, &ifMatch); err != nil {
			it.SilenceRow = r
			return s.withCurrent(ctx, rc, v, read, it, now, err)
		}
		var ws []silences.Window
		if newSchedule {
			old, err := v.Tx.SilenceWindows(ctx, r.ID)
			if err != nil {
				return err
			}
			if ws, err = change(old, *in.schedule, now); err != nil {
				return err
			}
			if r.Schedule, err = json.Marshal(fixed(*in.schedule, now)); err != nil {
				return fmt.Errorf("silenceapi: schedule: %w", err)
			}
			r.LastEnd = silences.LastEnd(ws)
		}
		r.Scope, r.AlertKeys, r.Reason, r.UpdatedAt, r.UpdatedBy = t.scope, t.keys, in.reason, now, rc.Actor
		// Whether the change makes the silence smaller isn't asked: a look at a group that is still silenced costs little.
		if _, err := v.Tx.UpdateSilence(ctx, r, false, newScope || newSchedule, ws); err != nil {
			return err
		}
		if err := audit(ctx, v.Tx, rc, "silence.update", r, now, n, nil); err != nil {
			return err
		}
		out, err = s.saved(ctx, rc, v, t, uid, now, true)
		return err
	})
	if err == nil {
		out.OnTheirWay = s.onTheirWay(ctx, rc, about, out.Silence.State == StateActive, messagesTimeout)
	}
	return out, s.done(ctx, rc, "update", uid, out.Changed, err)
}

// withCurrent puts the present silence into the refusal of a change of an older version.
func (s *Service) withCurrent(ctx context.Context, rc *core.RequestCtx, v *history.View, read core.RuleSet, it store.SilenceItem, now time.Time, err error) error {
	var re *Refused
	if !errors.As(err, &re) || re.Code != codeStale {
		return err
	}
	f, ferr := loadRules(ctx, v.Tx, read)
	if ferr != nil {
		return ferr
	}
	cur, _, ferr := find(ctx, v.Tx, it.UID, now)
	if ferr != nil {
		return ferr
	}
	list, ferr := s.show(ctx, rc, v, f, []store.SilenceItem{cur}, now)
	if ferr != nil {
		return ferr
	}
	re.Current = &list[0]
	return re
}

// End ends the window in progress ("window") or all of the silence ("all"). It needs neither the key of the alerts' ids nor the redaction
// policy, nor that the silence can be read: whatever else is wrong, a silence can be ended. Ending all of one that is over changes nothing.
func (s *Service) End(ctx context.Context, rc *core.RequestCtx, uid string, ifMatch *int64, which string) (Changed, error) {
	return s.amend(ctx, rc, uid, ifMatch, "silence.end", map[string]any{"which": which},
		func(r *store.SilenceRow, ws []silences.Window, now time.Time) ([]silences.Window, bool, error) {
			if which == EndAll {
				if !r.LastEnd.After(now) {
					return nil, false, nil
				}
				r.LastEnd = now
				return silences.EndAll(ws, now, rc.Actor), true, nil
			}
			if err := open(*r, true, now, nil); err != nil {
				return nil, false, err
			}
			ws, err := silences.EndWindow(ws, now, rc.Actor)
			if err != nil {
				return nil, false, refusal(err, "")
			}
			r.LastEnd = silences.LastEnd(ws)
			// Without a window ahead that was all of it.
			return ws, !r.LastEnd.After(now), nil
		})
}

// Extend moves the end of a silence that doesn't repeat by minutes.
func (s *Service) Extend(ctx context.Context, rc *core.RequestCtx, uid string, ifMatch *int64, minutes int64) (Changed, error) {
	return s.amend(ctx, rc, uid, ifMatch, "silence.extend", map[string]any{"minutes": minutes},
		func(r *store.SilenceRow, ws []silences.Window, now time.Time) ([]silences.Window, bool, error) {
			if err := open(*r, true, now, nil); err != nil {
				return nil, false, err
			}
			sched := parse(*r).schedule
			if sched == nil {
				return nil, false, &Refused{Kind: Conflict, Code: codeUnreadable}
			}
			ws, err := silences.Extend(*sched, ws, minutes, now)
			if err != nil {
				return nil, false, refusal(err, "")
			}
			r.LastEnd = silences.LastEnd(ws)
			until := r.LastEnd.UnixMilli()
			if r.Schedule, err = json.Marshal(silences.Schedule{From: sched.From, Until: &until}); err != nil {
				return nil, false, fmt.Errorf("silenceapi: schedule: %w", err)
			}
			return ws, false, nil
		})
}

// amend changes the windows of a silence. fn returns them (nil: nothing changes) and whether the whole of it is ended.
func (s *Service) amend(ctx context.Context, rc *core.RequestCtx, uid string, ifMatch *int64, action string, more map[string]any,
	fn func(r *store.SilenceRow, ws []silences.Window, now time.Time) ([]silences.Window, bool, error)) (Changed, error) {
	if err := history.FullScope(rc); err != nil {
		return Changed{}, err
	}
	n := s.countNow(ctx, rc, uid)
	var out Changed
	err := s.o.DB.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.SetStatementTimeout(ctx, statementTimeout); err != nil {
			return err
		}
		now, err := lock(ctx, tx)
		if err != nil {
			return err
		}
		r, ok, err := tx.SilenceForUpdate(ctx, uid)
		switch {
		case err != nil:
			return err
		case !ok:
			return core.ErrNotFound
		case ifMatch != nil && *ifMatch != r.Etag:
			return &Refused{Kind: Conflict, Code: codeStale}
		}
		old, err := tx.SilenceWindows(ctx, r.ID)
		if err != nil {
			return err
		}
		ws, ended, err := fn(&r, old, now)
		if err != nil {
			return err
		}
		if ws != nil || ended {
			if ws == nil {
				ws = []silences.Window{} // not nil: those ahead go
			}
			r.UpdatedAt, r.UpdatedBy = now, rc.Actor
			if r.Etag, err = tx.UpdateSilence(ctx, r, ended, action == "silence.end", ws); err != nil {
				return err
			}
			if err := audit(ctx, tx, rc, action, r, now, n, more); err != nil {
				return err
			}
			out.Changed = true
		}
		it, _, err := find(ctx, tx, uid, now)
		out.UID, out.ETag, out.State, out.Window, out.Last = it.UID, etagText(it.Etag), state(it, now), window(it.Window), it.LastEnd.UnixMilli()
		return err
	})
	return out, s.done(ctx, rc, strings.TrimPrefix(action, "silence."), uid, out.Changed, err)
}

// countNow is what the silence covers now, for the audit log: an estimate that nothing waits for longer than a second, nil when there is none.
func (s *Service) countNow(ctx context.Context, rc *core.RequestCtx, uid string) *Counted {
	ctx, cancel := context.WithTimeout(ctx, countTimeout)
	defer cancel()
	var out *Counted
	err := s.o.DB.TxWith(ctx, rc.Org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		it, ok, err := find(ctx, tx, uid, time.Now())
		if err != nil || !ok {
			return err
		}
		cur := parse(it.SilenceRow)
		if cur.schedule == nil {
			return nil
		}
		out, err = countAll(ctx, tx, cur.matcher, cur.scope.Everything)
		return err
	})
	if err != nil {
		s.o.Logger.WarnContext(ctx, "silence_count_failed", "silence", uid, "error", err.Error())
		return nil
	}
	return out
}

// Counted is what a silence covered when it was changed, for the audit log: of all rules, whoever changed it. Unsure as in cover.
type Counted struct {
	Rules  int `json:"rules"`
	Unsure int `json:"unsure,omitempty"`
	Alerts int `json:"alerts"`
}

func counted(c cover) *Counted {
	return &Counted{Rules: len(c.rules), Unsure: len(c.unsure), Alerts: len(c.alerts)}
}

// countAll counts what m covers of all rules.
func countAll(ctx context.Context, tx *store.OrgTx, m silences.Matcher, everything bool) (*Counted, error) {
	f, err := loadRules(ctx, tx, core.AllRules)
	if err != nil {
		return nil, err
	}
	if err := f.loadAlerts(ctx, tx); err != nil {
		return nil, err
	}
	if err := f.loadPlaces(ctx, tx); err != nil {
		return nil, err
	}
	c, err := f.cover(m, everything)
	if err != nil {
		return nil, err
	}
	return counted(c), nil
}

// counts are those of a save.
func (s *Service) counts(ctx context.Context, tx *store.OrgTx, t target, read core.RuleSet) (*Counted, error) {
	if read.All {
		return counted(t.cover), nil
	}
	return countAll(ctx, tx, t.matcher, t.everything)
}

// audit records the change with the scope and the times as they are now, and what the silence covers.
func audit(ctx context.Context, tx *store.OrgTx, rc *core.RequestCtx, action string, r store.SilenceRow, now time.Time, n *Counted, more map[string]any) error {
	d := map[string]any{"scope": json.RawMessage(r.Scope), "schedule": json.RawMessage(r.Schedule), "reason": r.Reason, "until": r.LastEnd.UnixMilli()}
	if n != nil {
		d["covered"] = n
	}
	for k, v := range more {
		d[k] = v
	}
	diff, err := json.Marshal(d)
	if err != nil {
		return fmt.Errorf("silenceapi: audit diff: %w", err)
	}
	id, err := core.NewID()
	if err != nil {
		return fmt.Errorf("silenceapi: audit id: %w", err)
	}
	_, err = tx.AppendAudit(ctx, core.AuditEvent{ID: id, At: now, Actor: rc.Actor, Action: action, ResourceKind: "silence", ResourceID: r.UID,
		RequestID: rc.RequestID, Diff: diff})
	return err
}

// asked is err, or the refusal in it: the transaction's wrapping hides neither which it is nor why.
func asked(err error) error {
	var re *Refused
	if errors.As(err, &re) {
		return re
	}
	return err
}
