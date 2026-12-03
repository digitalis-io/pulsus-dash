package contacts

import (
	"encoding/json"
	"errors"
	"fmt"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The views of a stored contact point (#600 §4): the read view shows each present secret slot
// as its status, and the audit view as {"set": true} (no last4 or rotated_at, T11-004). No ref
// leaves either.

// slotView replaces each stored slot ({"ref"}) of each integration by view(field). A copy of the
// settings is changed; stored is not.
func slotView(stored []integ, view func(field string) any) ([]integ, error) {
	out := make([]integ, 0, len(stored))
	for _, s := range stored {
		raw, err := json.Marshal(s.Settings)
		if err != nil {
			return nil, err
		}
		settings, err := decodeTree(raw)
		if err != nil {
			return nil, err
		}
		if nt, ok := notify.Lookup(s.Kind); ok {
			slots, err := layoutOf(nt, settings)
			if err != nil {
				return nil, err
			}
			for _, sl := range slots {
				if _, present := pointerGet(settings, sl.Pointer); present {
					pointerSet(settings, sl.Pointer, view(s.UID+"."+sl.Key))
				}
			}
		}
		out = append(out, integ{UID: s.UID, Kind: s.Kind, Disabled: s.Disabled, Settings: settings})
	}
	return out, nil
}

// auditView is the canonical audit image of a contact point: uid, name, isDefault, delivery and
// integrations, each secret slot {"set": true}.
func auditView(uid, name string, isDefault bool, d core.ContactPointDelivery, integs []integ) ([]byte, error) {
	view, err := slotView(integs, func(string) any { return map[string]any{"set": true} })
	if err != nil {
		return nil, err
	}
	return spec.Canonical(map[string]any{"uid": uid, "name": name, "isDefault": isDefault, "delivery": d, "integrations": view})
}

// decodeDelivery of a stored row.
func storedDelivery(raw []byte) (core.ContactPointDelivery, error) {
	d := defaultDelivery
	if err := json.Unmarshal(raw, &d); err != nil {
		return core.ContactPointDelivery{}, fmt.Errorf("contacts: stored delivery: %w", err)
	}
	return d, nil
}

// readView is the API image of a stored row with its secrets' statuses.
func readView(row store.ContactPointRow, statuses map[string]secrets.Status) (core.ContactPoint, error) {
	stored, err := decodeStored(row.Integrations)
	if err != nil {
		return core.ContactPoint{}, err
	}
	d, err := storedDelivery(row.Delivery)
	if err != nil {
		return core.ContactPoint{}, err
	}
	view, err := slotView(stored, func(field string) any {
		if st, ok := statuses[field]; ok {
			return st
		}
		return secrets.Status{Set: false}
	})
	if err != nil {
		return core.ContactPoint{}, err
	}
	out := core.ContactPoint{UID: row.UID, Name: row.Name, IsDefault: row.IsDefault, Version: row.Version, CreatedAt: row.CreatedAt.UTC(),
		UpdatedAt: row.UpdatedAt.UTC(), Delivery: d, Integrations: make([]core.ContactPointIntegration, 0, len(view))}
	for _, v := range view {
		settings, err := spec.Canonical(v.Settings)
		if err != nil {
			return core.ContactPoint{}, err
		}
		out.Integrations = append(out.Integrations, core.ContactPointIntegration{UID: v.UID, Kind: v.Kind, Disabled: v.Disabled, Settings: settings})
	}
	return out, nil
}

// summaryOf is the list image of a stored row.
func summaryOf(row store.ContactPointRow) (core.ContactPointSummary, error) {
	stored, err := decodeStored(row.Integrations)
	if err != nil {
		return core.ContactPointSummary{}, err
	}
	out := core.ContactPointSummary{UID: row.UID, Name: row.Name, IsDefault: row.IsDefault, Version: row.Version, UpdatedAt: row.UpdatedAt.UTC(),
		Integrations: make([]core.ContactPointIntegrationSummary, 0, len(stored))}
	for _, s := range stored {
		out.Integrations = append(out.Integrations, core.ContactPointIntegrationSummary{UID: s.UID, Kind: s.Kind, Disabled: s.Disabled})
	}
	return out, nil
}

// errValueLeft: a resolved row still holds a secret value or a ref that is not the field's.
var errValueLeft = errors.New("contacts: a resolved setting is not a sealed reference")

// seal is step 5: each set slot gets its ref, and every integration's SecretRefs must equal the
// refs ApplyAll returned for its fields, with no {"value"} left anywhere.
func seal(p *prepared, refs map[string]uuid.UUID) error {
	for _, s := range p.sets {
		ref, ok := refs[s.field]
		if !ok {
			return errValueLeft
		}
		pointerSet(p.Integrations[s.idx].Settings, s.pointer, map[string]any{"ref": ref.String()})
	}
	for _, in := range p.Integrations {
		left := false
		walk(in.Settings, "", func(_ string, node any) bool {
			if m, ok := node.(map[string]any); ok && len(m) == 1 && m["value"] != nil {
				left = true
			}
			return !left
		})
		if left {
			return errValueLeft
		}
		nt, _ := notify.Lookup(in.Kind)
		sf, ok := nt.(notify.SecretFields)
		if !ok {
			continue
		}
		raw, err := json.Marshal(in.Settings)
		if err != nil {
			return err
		}
		got, err := sf.SecretRefs(raw)
		if err != nil {
			return fmt.Errorf("%w: %w", errValueLeft, err)
		}
		n := 0
		for f, ref := range refs {
			if len(f) > len(in.UID) && f[:len(in.UID)+1] == in.UID+"." {
				n++
				if got[f[len(in.UID)+1:]] != ref {
					return errValueLeft
				}
			}
		}
		if n != len(got) {
			return errValueLeft
		}
	}
	return nil
}

// canonicalIntegrations is the stored form of integrations.
func canonicalIntegrations(integs []integ) ([]byte, error) {
	if integs == nil {
		integs = []integ{}
	}
	return spec.Canonical(integs)
}
