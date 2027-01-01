//go:build itest

package store

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestOpenOutside (T16-003): what a page of 200 rules has open outside, when 4,000 alerts of them ended unseen in one group: where its messages were
// delivered, not what its contact point has now; nothing of a group whose message never arrived. The members of a message are read once: it takes
// well under a second, and not one reading per alert. The same of 200 groups, one for each rule, with 20,000 deliveries at one contact point: these
// are read once, not once for each group.
func TestOpenOutside(t *testing.T) {
	const rules, each = 200, 20
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org, cp := newOrg(t, db, "org-o"), uuid.New()
			exec := func(sql string, args ...any) { t.Helper(); storetest.Exec(t, db.SuperURL, sql, args...) }
			ids := make([]uuid.UUID, rules+1)
			for i := range ids {
				ids[i] = uuid.New()
			}
			exec("INSERT INTO folders (org_id, id, uid, title, path) VALUES ($1, gen_random_uuid(), 'root', 'Root', '/') ON CONFLICT (org_id, uid) DO NOTHING", uuid.UUID(org))
			exec(`INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
				SELECT $1, r, 'r' || n, f.id, gen_random_uuid(), 'r', 'threshold', 1, 1, 0 FROM unnest($2::uuid[]) WITH ORDINALITY u(r, n), folders f
				WHERE f.org_id = $1 AND f.uid = 'root'`, uuid.UUID(org), ids)
			// Jira was told; PagerDuty was added later, and incident.io refused the message.
			exec(`INSERT INTO contact_points (org_id, id, uid, name, integrations, delivery, version, created_at, updated_at) VALUES ($1, $2, 'cp', 'cp',
				'[{"uid":"a","kind":"webhook"},{"uid":"b","kind":"jira"},{"uid":"c","kind":"pagerduty"},{"uid":"d","kind":"incidentio"}]', '{}', 1, now(), now())`, uuid.UUID(org), cp)
			group := func(key string, rules []uuid.UUID, each int, told map[string]string) {
				t.Helper()
				lin := uuid.New()
				exec(`INSERT INTO notify_alerts (org_id, group_hash, alert_key, starts_at, state, rule_id, labels, ends_at, event_id, origin, unseen)
					SELECT $1, sha256(convert_to($2, 'UTF8')), uuid_send(r) || int8send(n), now() - interval '2 hours', 'firing', r, '{}', now() - interval '5 minutes', 1, now(), 'open'
					FROM unnest($3::uuid[]) r, generate_series(1, $4::int) n`, uuid.UUID(org), key, rules, each)
				exec("INSERT INTO nflog_lineages (org_id, id, receiver, group_hash, last_seq) VALUES ($1, $2, $3, sha256(convert_to($4, 'UTF8')), 2)", uuid.UUID(org), lin, cp, key)
				exec(`INSERT INTO nflog (org_id, lineage_id, seq, idem_key, route_id, group_key, firing, resolved, firing_set_hash, resolved_set_hash, reason, jobs, window_start, sent_at, fence, carried)
					SELECT $1, $2, 2, sha256(uuid_send($2)), 'r', $3, '[]', '[]', '', '', 'some_resolved', 0, now(), now(), 1,
						(SELECT jsonb_agg(jsonb_build_object('k', encode(alert_key, 'hex'), 's', 'firing', 't', 1)) FROM notify_alerts WHERE group_hash = sha256(convert_to($3, 'UTF8')))`,
					uuid.UUID(org), lin, key)
				for kind, status := range told {
					exec(`INSERT INTO notification_deliveries (org_id, rclass, at, id, group_key, route_id, route_path, contact_point_id, integration_kind, attempt, status, job_id, fencing)
						VALUES ($1, 13, now() - interval '2 hours', gen_random_uuid(), sha256(convert_to($2, 'UTF8')), 'r', '{}', $3, $4, 1, $5, gen_random_uuid(), 1)`,
						uuid.UUID(org), key, cp, kind, status)
				}
			}
			group("told", ids[:rules], each, map[string]string{"webhook": "delivered", "jira": "delivered", "incidentio": "failed"})
			group("not told", ids[rules:], 1, map[string]string{"webhook": "delivered"})
			exec(`INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since, fencing, eval_state, history_since)
				SELECT org_id, rule_id, substr(alert_key, 17), '{}', '{}', 'normal', now(), 1,
					jsonb_build_object('noDataSince', (extract(epoch FROM now() - interval '65 minutes') * 1000)::bigint), now() FROM notify_alerts`)
			exec("ANALYZE")
			read := func(what string, ids []uuid.UUID) (got map[uuid.UUID]*core.OpenOutside) {
				t.Helper()
				best := time.Hour
				for range 3 {
					start := time.Now()
					if err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) (err error) {
						got, err = tx.OpenOutside(ctx, ids)
						return err
					}); err != nil {
						t.Fatal(err)
					}
					best = min(best, time.Since(start))
				}
				t.Logf("%s: %s", what, best)
				if best > time.Second {
					t.Errorf("%s take %s", what, best)
				}
				return got
			}
			got := read("4,000 alerts in one group", ids)
			if len(got) != rules || got[ids[rules]] != nil {
				t.Errorf("%d rules have something open, want the %d whose message arrived", len(got), rules)
			}
			for _, id := range ids[:rules] {
				if o := got[id]; o == nil || o.Count != each || o.Since == nil || !slices.Equal(o.At, []string{"jira"}) {
					t.Fatalf("%s: %+v, want %d at jira", id, o, each)
				}
			}

			// Every rule its own group, whose alert began 20 hours ago, or 2 for every fourth: 100 messages to each in between, which reached Jira
			// but for every second group, where they failed; those of every fourth are all older than its alert.
			const began = "now() - CASE n % 4 WHEN 3 THEN interval '2 hours' ELSE interval '20 hours' END"
			own := make([]uuid.UUID, rules)
			for i := range own {
				own[i] = uuid.New()
			}
			exec(`INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
				SELECT $1, r, 'o' || n, f.id, gen_random_uuid(), 'o', 'threshold', 1, 1, 0 FROM unnest($2::uuid[]) WITH ORDINALITY u(r, n), folders f
				WHERE f.org_id = $1 AND f.uid = 'root'`, uuid.UUID(org), own)
			exec(`INSERT INTO notify_alerts (org_id, group_hash, alert_key, starts_at, state, rule_id, labels, ends_at, event_id, origin, unseen)
				SELECT $1, sha256(convert_to('own ' || n, 'UTF8')), uuid_send(r) || int8send(1), `+began+`, 'firing', r, '{}', now() - interval '5 minutes', 1, now(), 'open'
				FROM unnest($2::uuid[]) WITH ORDINALITY u(r, n)`, uuid.UUID(org), own)
			exec(`INSERT INTO nflog_lineages (org_id, id, receiver, group_hash, last_seq)
				SELECT $1, r, $3, sha256(convert_to('own ' || n, 'UTF8')), 2 FROM unnest($2::uuid[]) WITH ORDINALITY u(r, n)`, uuid.UUID(org), own, cp)
			exec(`INSERT INTO nflog (org_id, lineage_id, seq, idem_key, route_id, group_key, firing, resolved, firing_set_hash, resolved_set_hash, reason, jobs, window_start, sent_at, fence, carried)
				SELECT $1, r, 2, sha256(uuid_send(r)), 'r', 'own ' || n, '[]', '[]', '', '', 'some_resolved', 0, now(), now(), 1,
					jsonb_build_array(jsonb_build_object('k', encode(uuid_send(r) || int8send(1), 'hex'), 's', 'firing', 't', 1))
				FROM unnest($2::uuid[]) WITH ORDINALITY u(r, n)`, uuid.UUID(org), own)
			exec(`INSERT INTO notification_deliveries (org_id, rclass, at, id, group_key, route_id, route_path, contact_point_id, integration_kind, attempt, status, job_id, fencing)
				SELECT $1, 13, now() - interval '20 hours' + m * interval '9 minutes', gen_random_uuid(), sha256(convert_to('own ' || n, 'UTF8')), 'r', '{}', $2, 'jira', 1,
					CASE WHEN n % 2 = 0 THEN 'failed' ELSE 'delivered' END, gen_random_uuid(), 1 FROM generate_series(1, $3::int) n, generate_series(1, 100) m`,
				uuid.UUID(org), cp, rules)
			exec("ANALYZE")
			got = read("200 groups with 20,000 deliveries", own)
			for i, id := range own {
				if o, want := got[id], (i+1)%4 == 1; (o != nil) != want || want && (o.Count != 1 || !slices.Equal(o.At, []string{"jira"})) {
					t.Fatalf("group %d: %+v, want it open at jira: %v", i+1, o, want)
				}
			}
		})
	}
}
