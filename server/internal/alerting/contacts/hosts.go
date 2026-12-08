package contacts

import (
	"context"
	"encoding/json"
	"slices"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// destinations are a save's integration hosts (#633 §4.6): the host of each integration whose
// destination the request writes (a url secret it sets, or an email relay in its settings), and
// the integrations whose url secret it keeps.
type destinations struct {
	written map[string]string // integration uid → host
	kept    []string
}

// destinationsOf reads the hosts of p's resolved integrations before their secrets are sealed (a
// set url slot still holds {"value"}).
func destinationsOf(p *prepared) destinations {
	out := destinations{written: map[string]string{}}
	setURL := map[int]string{}
	for _, s := range p.sets {
		if s.pointer != "/url" {
			continue
		}
		node, _ := pointerGet(p.Integrations[s.idx].Settings, s.pointer)
		m, _ := node.(map[string]any)
		v, _ := m["value"].(string)
		setURL[s.idx] = v
	}
	for i, in := range p.Integrations {
		nt, ok := notify.Lookup(in.Kind)
		if !ok || in.UID == "" {
			continue
		}
		hf, ok := nt.(notify.HostOf)
		if !ok {
			continue
		}
		slots, err := layoutOf(nt, in.Settings)
		if err != nil {
			continue
		}
		if slices.ContainsFunc(slots, func(s notify.SecretSlot) bool { return s.Key == "url" }) {
			v, set := setURL[i]
			switch {
			case !set:
				out.kept = append(out.kept, in.UID)
			case hf.HostOf(nil, map[string][]byte{"url": []byte(v)}) != "":
				out.written[in.UID] = hf.HostOf(nil, map[string][]byte{"url": []byte(v)})
			}
			continue
		}
		raw, err := json.Marshal(in.Settings)
		if err != nil {
			continue
		}
		if h := hf.HostOf(raw, nil); h != "" {
			out.written[in.UID] = h
		}
	}
	return out
}

// recordHosts writes a save's host rows in its transaction: the written hosts at the contact
// point's new version, the kept ones moved from the version it replaced (old; 0 for a create), and
// no row for an integration it no longer has.
func recordHosts(ctx context.Context, tx *store.OrgTx, cp uuid.UUID, d destinations, integs []integ, old, version int64) error {
	for uid, host := range d.written {
		if err := tx.PutIntegrationHost(ctx, cp, uid, host, version); err != nil {
			return err
		}
	}
	if old > 0 {
		if err := tx.RestampIntegrationHosts(ctx, cp, d.kept, old, version); err != nil {
			return err
		}
	}
	live := make([]string, 0, len(integs))
	for _, in := range integs {
		live = append(live, in.UID)
	}
	return tx.DeleteIntegrationHosts(ctx, cp, live)
}
