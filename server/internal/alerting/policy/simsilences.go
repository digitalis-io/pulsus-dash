package policy

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/silences"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// SimSilence is a silence of a simulation, and when its present window ends.
type SimSilence struct {
	UID, Reason string
	Until       time.Time
}

// simSilences are the silences in effect now, by the database's time, that cover an alert with the labels. Its rule is the one that
// pulsus_rule_uid names: without it a silence of rules, folders or boards covers it only through the root folder, and one of single alerts never.
// A rule outside read (nil: every rule) is as one that doesn't exist (T16-036).
func simSilences(ctx context.Context, tx *store.OrgTx, labels map[string]string, read *core.RuleSet) ([]SimSilence, error) {
	now, err := tx.SilenceClock(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := tx.ActiveSilences(ctx, now)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	active, _ := silences.Load(rows) // one that can't be read mutes nothing
	a := silences.Alert{Labels: labels}
	if uid := labels["pulsus_rule_uid"]; ruleUID.MatchString(uid) {
		id, ok, err := tx.RuleIDAnyByUID(ctx, uid)
		if err != nil {
			return nil, err
		}
		if ok && read != nil && !read.All {
			readable, err := tx.UsedByRules(ctx, *read)
			if err != nil {
				return nil, err
			}
			ok = slices.ContainsFunc(readable, func(r store.UsedByRule) bool { return r.ID == id })
		}
		if ok {
			places, err := tx.RulePlaces(ctx, []uuid.UUID{id})
			if err != nil {
				return nil, err
			}
			a.RuleUID, a.FolderPath, a.Boards = uid, places[id].Path, places[id].Boards
			if a.Key, err = sameAlert(ctx, tx, id, labels); err != nil {
				return nil, err
			}
		}
	}
	var out []SimSilence
	for _, s := range active {
		if s.Match(a) {
			out = append(out, SimSilence{UID: s.UID, Reason: s.Reason, Until: s.End})
		}
	}
	slices.SortFunc(out, func(a, b SimSilence) int { return cmp.Or(b.Until.Compare(a.Until), cmp.Compare(a.UID, b.UID)) })
	return out, nil
}

// sameAlert is the key of the rule's instance that has all of its labels among the given ones, and all of the given ones among those that it
// is routed by; the zero key when there is none.
func sameAlert(ctx context.Context, tx *store.OrgTx, id uuid.UUID, given map[string]string) (silences.Key, error) {
	alerts, err := tx.SilenceAlerts(ctx, &id)
	if err != nil || len(alerts) == 0 {
		return silences.Key{}, err
	}
	heads, err := tx.RuleHeads(ctx, []uuid.UUID{id})
	if err != nil {
		return silences.Key{}, err
	}
	within := func(a, b map[string]string) bool {
		for k, v := range a {
			if w, ok := b[k]; !ok || v != w {
				return false
			}
		}
		return true
	}
	for _, x := range alerts {
		var own map[string]string
		if err := json.Unmarshal(x.Labels, &own); err != nil {
			return silences.Key{}, fmt.Errorf("policy: the labels of an alert: %w", err)
		}
		state := given["pulsus_state"]
		if state == "" {
			state = x.State
		}
		if h := heads[id]; within(own, given) && within(given, RoutingLabels(own, h.UID, h.Title, h.Sev, state)) {
			return silences.AlertKey(id, x.LabelsHash), nil
		}
	}
	return silences.Key{}, nil
}
