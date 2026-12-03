package dispatch

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// ingest folds one batch of the organisation's outbox into episodes in one fenced transaction
// (#601 §4.2). The first ingest of an organisation records its enablement. A group gaining an
// episode is created with its first deadline at max(visible + GroupWait, enabled_at); an existing
// group keeps its deadline. Every event read is consumed, heartbeat and meta events too.
func (d *Dispatcher) ingest(ctx context.Context, w writer, org core.OrgID) error {
	now := d.o.Clock()
	fence := w.Fence()
	folded := 0
	err := w.Write(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
		folded = 0
		enabled, ok, err := tx.DispatchState(ctx)
		if err != nil {
			return err
		}
		if !ok {
			enabled = now
			if err := tx.CreateDispatchState(ctx, now); err != nil {
				return err
			}
		}
		evs, err := tx.PendingEvents(ctx, ingestBatch)
		if err != nil || len(evs) == 0 {
			return err
		}
		ids := make([]int64, 0, len(evs))
		var parsed []Event
		rules := map[[24]byte]uuid.UUID{}
		for _, e := range evs {
			ids = append(ids, e.ID)
			ev, ok, err := parseEvent(e)
			if err != nil {
				// A body this release cannot read is consumed, not retried forever.
				d.failed("decode", org, err)
				continue
			}
			if ok {
				parsed = append(parsed, ev)
				rules[ev.Key] = e.Rule
			}
		}
		if err := d.fold(ctx, tx, parsed, rules, enabled, now, fence.Token); err != nil {
			return err
		}
		if err := tx.ConsumeEvents(ctx, ids, now); err != nil {
			return err
		}
		if err := d.hooks.call(hookIngestBeforeCommit, ""); err != nil {
			return err
		}
		folded = len(evs)
		return nil
	})
	if err != nil {
		return err
	}
	if folded > 0 {
		_ = d.hooks.call(hookIngestCommitted, "")
	}
	return nil
}

// fold applies the events in id order to their fingerprints' episodes and writes the result.
func (d *Dispatcher) fold(ctx context.Context, tx *store.OrgTx, evs []Event, rules map[[24]byte]uuid.UUID, enabled, now time.Time,
	token int64) error {
	if len(evs) == 0 {
		return nil
	}
	keys := make([]store.EpisodeKey, 0, len(rules))
	for k, rule := range rules {
		keys = append(keys, store.EpisodeKey{GroupHash: groupHash(rule), Key: k})
	}
	rows, err := tx.Episodes(ctx, keys)
	if err != nil {
		return err
	}
	eps := map[[24]byte][]Episode{}
	for _, r := range rows {
		e, err := episodeFromRow(r)
		if err != nil {
			return err
		}
		eps[r.Key] = append(eps[r.Key], e)
	}
	first := map[uuid.UUID]time.Time{} // a group gaining an episode: its first deadline
	for _, ev := range evs {
		before := eps[ev.Key]
		after := Fold(before, ev)
		if len(after) > len(before) {
			rule := rules[ev.Key]
			if _, seen := first[rule]; !seen {
				first[rule] = maxTime(ev.Visible.Add(d.o.Timing.GroupWait), enabled)
			}
		}
		eps[ev.Key] = after
	}
	var out []store.EpisodeRow
	for k, list := range eps {
		gh := groupHash(rules[k])
		for _, e := range list {
			r, err := episodeRow(gh, rules[k], e)
			if err != nil {
				return err
			}
			out = append(out, r)
		}
	}
	if err := tx.UpsertEpisodes(ctx, out); err != nil {
		return err
	}
	for rule, next := range first {
		g := store.NotifyGroupRow{Hash: groupHash(rule), RouteID: routeID, GroupKey: GroupKey(rule), Rule: rule, NextFlushAt: next,
			CreatedAt: now, Fencing: token}
		if err := tx.EnsureNotifyGroup(ctx, g); err != nil {
			return err
		}
	}
	return nil
}

func episodeFromRow(r store.EpisodeRow) (Episode, error) {
	e := Episode{Member: Member{Key: r.Key, State: r.State, Start: r.Start.UTC()}, End: r.End, EventID: r.EventID, Origin: r.Origin}
	if e.End != nil {
		end := e.End.UTC()
		e.End = &end
	}
	if err := json.Unmarshal(r.Labels, &e.Labels); err != nil {
		return Episode{}, fmt.Errorf("dispatch: episode labels: %w", err)
	}
	return e, nil
}

func episodeRow(gh [32]byte, rule uuid.UUID, e Episode) (store.EpisodeRow, error) {
	labels := e.Labels
	if labels == nil {
		labels = map[string]string{}
	}
	b, err := json.Marshal(maps.Clone(labels))
	if err != nil {
		return store.EpisodeRow{}, fmt.Errorf("dispatch: episode labels: %w", err)
	}
	return store.EpisodeRow{GroupHash: gh, Key: e.Key, Start: e.Start, State: e.State, Rule: rule, Labels: b, End: e.End, EventID: e.EventID,
		Origin: e.Origin}, nil
}
