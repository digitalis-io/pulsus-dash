//go:build itest

package history_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/history"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestPreparedEncodeSame (T16-019, T18-030, #670 §3.3): ids made under K in the View, then the
// rows redacted and encoded outside it on 4 workers, equal the reference row by row and in order;
// the ids are the View's; a cancelled context ends Encode with its error.
func TestPreparedEncodeSame(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			e.setPolicy(t, e.tdb.SuperURL, `{"schemaVersion":1,"detectors":{"phone":true,"ip":true},"protectedKeys":["tier"],`+
				`"rules":[{"name":"mail","match":"value","pattern":"[a-z]+@corp\\.test"}]}`)
			var rules []uuid.UUID
			for i := range 3 {
				id, _ := e.createRule(t, spec(fmt.Sprintf("prepared-%d", i)))
				rules = append(rules, id)
			}
			var ruleIDs, labelTexts []string
			var hashes [][]byte
			var values []float64
			var flags []int
			for i := range 2000 {
				labels := map[string]string{"job": fmt.Sprintf("j%d", i), "instance": fmt.Sprintf("10.0.%d.%d:9100", i%200, i%250),
					"tier": "gold", "owner": fmt.Sprintf("ops%d@corp.test", i%9), "note": "<b>&</b> \u2028"}
				if i%3 == 0 {
					labels["a@b.io"], labels["c@d.io"] = "x", "y"
				}
				if i%5 == 0 {
					labels = map[string]string{}
				}
				b, _ := json.Marshal(labels)
				h := lh(uint64(i))
				ruleIDs, labelTexts = append(ruleIDs, rules[i%3].String()), append(labelTexts, string(b))
				hashes, values, flags = append(hashes, h[:]), append(values, float64(i)/8), append(flags, i%4)
			}
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since,
				last_eval_at, last_value, flags, fencing, eval_state, history_since)
				SELECT r.org_id, r.id, u.h, u.l::jsonb, u.l::jsonb, 'firing', now(), now(), u.v, u.f, 1, '{}'::jsonb, now()
				FROM unnest($1::uuid[], $2::bytea[], $3::text[], $4::float8[], $5::int[]) AS u(r, h, l, v, f)
				JOIN alert_rules r ON r.id = u.r`, ruleIDs, hashes, labelTexts, values, flags)
			var prep *history.Prepared
			var recs []store.InstanceRecord
			var want []json.RawMessage
			var ids []string
			err := e.svc.View(itestCtx(t), e.org, true, func(ctx context.Context, v *history.View) error {
				var err error
				if recs, err = v.Tx.FeedLiveInstances(ctx, nil, uuid.UUID{}, nil, 5000); err != nil {
					return err
				}
				heads, err := v.Tx.RuleDisplays(ctx, rules)
				if err != nil {
					return err
				}
				sev := map[uuid.UUID]string{}
				for id, h := range heads {
					sev[id] = h.Severity
				}
				prep = v.Prepare(recs, sev)
				for _, r := range recs {
					b, err := history.ReferenceFeedRow(v, r, sev[r.Rule])
					if err != nil {
						return err
					}
					want = append(want, b)
					ids = append(ids, v.InstanceID(r.Rule, r.LabelsHash))
				}
				return nil
			})
			if err != nil {
				t.Fatalf("view: %v", err)
			}
			if len(recs) != 2000 {
				t.Fatalf("%d records, want 2000", len(recs))
			}
			got, err := prep.Encode(itestCtx(t), 4)
			if err != nil {
				t.Fatalf("Encode: %v", err)
			}
			if len(got) != len(want) {
				t.Fatalf("%d rows, want %d", len(got), len(want))
			}
			for i := range got {
				if !bytes.Equal(got[i], want[i]) {
					t.Fatalf("row %d:\n got %s\nwant %s", i, got[i], want[i])
				}
				var row struct {
					Instance string `json:"instance"`
				}
				if err := json.Unmarshal(got[i], &row); err != nil || row.Instance != ids[i] {
					t.Fatalf("row %d: instance %q, %v; View.InstanceID %q", i, row.Instance, err, ids[i])
				}
			}
			ctx, cancel := context.WithCancel(context.Background())
			cancel()
			if rows, err := prep.Encode(ctx, 4); !errors.Is(err, context.Canceled) || rows != nil {
				t.Errorf("Encode with a cancelled context = %d rows, %v; want nil, context.Canceled", len(rows), err)
			}
		})
	}
}
