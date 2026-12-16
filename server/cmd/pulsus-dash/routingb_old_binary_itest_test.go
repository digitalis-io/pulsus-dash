//go:build itest

package main

import (
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// routingBMigration is the schema version of routing part B (#635): inhibition sources, the
// chunked cut and the guard's '3'.
const routingBMigration = 39

// emitAt writes an outbox event of rule's series lh moving to to at "at" with the series labels.
func (p *policyEnv) emitAt(t *testing.T, rule uuid.UUID, lh byte, to string, at time.Time, labels map[string]string) {
	t.Helper()
	body, _ := json.Marshal(map[string]any{"v": 1, "rule": "r", "ruleId": rule.String(), "version": 1, "placeholder": false,
		"labels": labels, "from": "pending", "to": to, "flags": []string{}, "data": "ok",
		"t": at.UTC().Format("2006-01-02T15:04:05.000Z"), "value": 1, "severity": "SEV2", "notify": true})
	idem := make([]byte, 32)
	_, _ = rand.Read(idem)
	storetest.Exec(t, p.db.SuperURL, `INSERT INTO alert_events (org_id, rule_id, labels_hash, kind, idem_key, fencing, body, visible_at)
		VALUES ($1, $2, $3, 'transition', $4, 1, $5::jsonb, now())`, uuid.UUID(p.org), rule, []byte{0, 0, 0, 0, 0, 0, 0, lh}, idem, string(body))
}

// waitCond polls cond every 200 ms for at most within.
func waitCond(t *testing.T, within time.Duration, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(within)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("%s: not within %v", what, within)
		}
		time.Sleep(200 * time.Millisecond)
	}
}

// TestInhibitSourcesUpgradeOldBinary (plan review r2 #1): the previous release folds a source that
// ends at t5 and a target whose deadline W comes before t5, without inhibition sources; after the
// upgrade (a version with an inhibition rule saved) this release backfills the sources at its
// first ingest, before any flush, and the target is inhibited at W.
func TestInhibitSourcesUpgradeOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= routingBMigration {
		t.Skip("the sources' backfill needs a previous release before migration 39")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			p := newPolicyEnv(t, c)
			old := startOldLeader(t, bin, p.db, p.org.String(), p.kek)
			cp := []byte(`{"uid":"cp-a","name":"cp-a","isDefault":true,"delivery":{"retries":2,"timeoutSeconds":5,"sendResolved":true},
				"integrations":[{"uid":"hook","kind":"webhook","settings":{"url":{"value":"` + p.rc.URL + `/a"}}}]}`)
			if code, _, b := doAt(t, old.addr, "POST", "/api/dash/v1/alerting/contact-points", cp); code != 201 {
				t.Fatalf("old create contact point = %d %s", code, b)
			}
			s, tg := p.quietRule(t, old.addr, "S"), p.quietRule(t, old.addr, "T")
			const tree = `{"groupBy":["severity"],"groupWait":"40s","groupInterval":"10m","repeatInterval":"1h","routes":[]`
			p.save(t, tree+`}`)
			waitCond(t, 60*time.Second, "the previous release's switch", func() bool {
				return storetest.QueryInt(t, p.db.SuperURL, "SELECT coalesce((SELECT policy_version FROM dispatch_state WHERE org_id = $1), 0)", uuid.UUID(p.org)) == 1
			})
			t0 := time.Now().UTC()
			p.emitAt(t, s, 1, "firing", t0, map[string]string{"severity": "critical", "cluster": "a"})
			p.emitAt(t, tg, 1, "firing", t0, map[string]string{"severity": "warning", "cluster": "a"})
			p.emitAt(t, s, 1, "resolved", t0.Add(70*time.Second), map[string]string{"severity": "critical", "cluster": "a"})
			waitCond(t, 30*time.Second, "the previous release's fold", func() bool {
				return storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM alert_events WHERE org_id = $1 AND consumed_at IS NULL AND kind = 'transition'", uuid.UUID(p.org)) == 0
			})
			old.stop()
			if n := storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM inhibit_sources"); n != 0 {
				t.Fatalf("the previous release wrote %d sources", n)
			}
			p.save(t, tree+`,"inhibitRules":[{"name":"R1","sourceMatchers":[{"name":"severity","op":"=","value":"critical"}],`+
				`"targetMatchers":[{"name":"severity","op":"=","value":"warning"}],"equal":["cluster"]}]}`)
			cur := p.startLeader(t)
			defer cur.stop(t)
			waitCond(t, 30*time.Second, "the backfill", func() bool {
				return storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM inhibit_sources WHERE org_id = $1 AND rule_id = $2 AND effective_to IS NOT NULL",
					uuid.UUID(p.org), s) == 1
			})
			if n := storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM nflog WHERE org_id = $1", uuid.UUID(p.org)); n != 0 {
				t.Fatalf("a deadline was decided before the backfill (%d nflog rows)", n)
			}
			if storetest.QueryString(t, p.db.SuperURL, "SELECT sources_ready::text FROM dispatch_state WHERE org_id = $1", uuid.UUID(p.org)) != "true" {
				t.Errorf("sources_ready is false after the backfill")
			}
			// W = t0 + 40 s: the source's group pages (critical), the target is inhibited.
			p.rc.Wait(t, 1, 90*time.Second)
			time.Sleep(5 * time.Second)
			for _, x := range p.rc.Posts() {
				if strings.Contains(string(x.Body), `"severity":"warning"`) {
					t.Errorf("the target was paged at W, want inhibited by the backfilled source: %s", x.Body)
				}
			}
		})
	}
}

// TestChunkedSwitchOldLeaderOldBinary (D8): the previous release leading an organisation in the
// middle of a chunked switch (its cut row set after the first chunk) changes nothing of it: each of
// its writes is refused (P0001); this release then resumes and completes the cut.
func TestChunkedSwitchOldLeaderOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= routingBMigration {
		t.Skip("the chunked cut needs a previous release before migration 39")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			p := newPolicyEnv(t, c)
			cur := p.startLeader(t)
			cp := []byte(`{"uid":"cp-a","name":"cp-a","isDefault":true,"delivery":{"retries":2,"timeoutSeconds":5,"sendResolved":true},
				"integrations":[{"uid":"hook","kind":"webhook","settings":{"url":{"value":"` + p.rc.URL + `/a"}}}]}`)
			if code, _, b := doAt(t, cur.addr, "POST", "/api/dash/v1/alerting/contact-points", cp); code != 201 {
				t.Fatalf("create contact point = %d %s", code, b)
			}
			r := p.quietRule(t, cur.addr, "R")
			p.save(t, `{"groupBy":["shard"],"groupWait":"1h","routes":[]}`)
			waitCond(t, 60*time.Second, "the first switch", func() bool {
				return storetest.QueryInt(t, p.db.SuperURL, "SELECT coalesce((SELECT policy_version FROM dispatch_state WHERE org_id = $1), 0)", uuid.UUID(p.org)) == 1
			})
			cur.stop(t)
			// 2 500 open keys, and a cut to version 2 stopped after its first chunk of 2 000.
			root := mustRoot(t, `{"groupBy":["shard"],"groupWait":"1h","routes":[]}`)
			key := func(i int) []byte {
				k := make([]byte, 24)
				copy(k, r[:])
				binary.BigEndian.PutUint64(k[16:], uint64(i)) //nolint:gosec // small
				return k
			}
			p.exec(t, "SELECT set_config('pulsus.dispatcher', '3', false), set_config('pulsus.dispatch_writer', 'sources_v1', false)")
			for s := range 25 {
				labels := `{"shard":"` + string(rune('a'+s)) + `"}`
				gk := policy.GroupKey(policy.DefaultRef, map[string]string{"shard": string(rune('a' + s))})
				h := policy.GroupHash(gk)
				p.exec(t, `INSERT INTO notify_groups (org_id, group_hash, route_id, group_key, next_flush_at, created_at, fencing, receiver_ref, group_labels, decided)
					VALUES ($1, $2, $3, $4, now() + interval '1 hour', now(), 0, '@default', $5::jsonb, true)`, uuid.UUID(p.org), h[:], root, gk, labels)
				var keys [][]byte
				for i := s * 100; i < (s+1)*100; i++ {
					keys = append(keys, key(i))
				}
				p.exec(t, `INSERT INTO notify_alerts (org_id, group_hash, alert_key, starts_at, state, rule_id, labels, event_id, origin, route_ids)
					SELECT $1, $2, k, now(), 'firing', $3, $4::jsonb, 1, now(), ARRAY[$5] FROM unnest($6::bytea[]) AS k`, uuid.UUID(p.org), h[:], r, labels, root, keys)
			}
			p.save(t, `{"groupBy":["shard"],"groupWait":"1h","routes":[{"name":"x","matchers":[{"name":"shard","op":"=","value":"z"}],"receiver":"cp-a"}]}`)
			// A cut not yet planned (#635 A1-3): this release plans it when it resumes.
			p.exec(t, `UPDATE dispatch_state SET cut_target = 2, cut_b = now(), cut_eb = (SELECT coalesce(max(id), 0) FROM alert_events WHERE org_id = $1),
				cut_cursor = NULL, cut_planned = false WHERE org_id = $1`, uuid.UUID(p.org))
			p.emitEvent(t, r, 200)
			// The dispatcher's tables only: the previous release's evaluator may append outbox events.
			dispatcherState := func() string {
				st := p.state(t)
				return st[:strings.LastIndex(st, "|")]
			}
			before := dispatcherState()
			pending := func() int64 {
				return storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM alert_events WHERE org_id = $1 AND rule_id = $2 AND labels_hash = $3 AND consumed_at IS NULL",
					uuid.UUID(p.org), r, []byte{0, 0, 0, 0, 0, 0, 0, 200})
			}
			old := startOldLeader(t, bin, p.db, p.org.String(), p.kek)
			waitCond(t, 60*time.Second, "the previous release's refusal", func() bool {
				return strings.Contains(old.out.String(), "chunked policy switch")
			})
			time.Sleep(5 * time.Second)
			if after := dispatcherState(); after != before || pending() != 1 {
				t.Fatalf("the previous release changed the organisation mid-cut (event pending %d):\n%s\n%s", pending(), before, after)
			}
			old.stop()
			cur = p.startLeader(t)
			defer cur.stop(t)
			waitCond(t, 60*time.Second, "the resumed cut", func() bool {
				return storetest.QueryInt(t, p.db.SuperURL, "SELECT policy_version FROM dispatch_state WHERE org_id = $1", uuid.UUID(p.org)) == 2
			})
			if n := storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM dispatch_state WHERE org_id = $1 AND cut_target IS NULL", uuid.UUID(p.org)); n != 1 {
				t.Errorf("the cut row is still set")
			}
			waitCond(t, 30*time.Second, "the event's fold", func() bool { return pending() == 0 })
		})
	}
}

// mustRoot is the root route id of tree.
func mustRoot(t *testing.T, tree string) string {
	t.Helper()
	tr, fe := policy.ParseTree([]byte(tree))
	if fe != nil {
		t.Fatal(fe)
	}
	c, fe := policy.Compile(tr, 1)
	if fe != nil {
		t.Fatal(fe)
	}
	return c.Root().ID
}

// TestSourcesGuardOldLeaderOldBinary (#635 A1-1): once this release has backfilled an
// organisation's inhibition sources (sources_ready), the previous release's leader cannot write
// its source-bearing state: its fold of a source's event and its flush of a deleted rule's episode
// (the end and the cleanup) are refused (P0001), logged, and change nothing; an organisation this
// release never routed runs normally under it. After the handback, the inhibition is that of a run
// that was always this release's: the source folded late inhibits its target under inhibition
// rules saved after it (the previous release refuses a policy with inhibition rules, so its leader
// routes only an organisation without them).
func TestSourcesGuardOldLeaderOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= routingBMigration {
		t.Skip("the sources guard needs a previous release before migration 39")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			p := newPolicyEnv(t, c)
			cur := p.startLeader(t)
			cp := []byte(`{"uid":"cp-a","name":"cp-a","isDefault":true,"delivery":{"retries":2,"timeoutSeconds":5,"sendResolved":true},
				"integrations":[{"uid":"hook","kind":"webhook","settings":{"url":{"value":"` + p.rc.URL + `/a"}}}]}`)
			if code, _, b := doAt(t, cur.addr, "POST", "/api/dash/v1/alerting/contact-points", cp); code != 201 {
				t.Fatalf("create contact point = %d %s", code, b)
			}
			s, tg, del := p.quietRule(t, cur.addr, "S"), p.quietRule(t, cur.addr, "T"), p.quietRule(t, cur.addr, "D")
			const base = `{"groupBy":["severity"],"groupWait":"2s","groupInterval":"10m","repeatInterval":"1h","routes":[]`
			p.save(t, base+`}`)
			ready := func() bool {
				return storetest.QueryString(t, p.db.SuperURL, "SELECT coalesce((SELECT sources_ready::text FROM dispatch_state WHERE org_id = $1), '-')", uuid.UUID(p.org)) == "true"
			}
			p.emitAt(t, del, 1, "firing", time.Now().UTC(), map[string]string{"severity": "info"})
			waitCond(t, 60*time.Second, "the routed ingest backfills the sources", ready)
			waitCond(t, 30*time.Second, "D's fold", func() bool {
				return storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM alert_events WHERE org_id = $1 AND consumed_at IS NULL AND kind = 'transition'", uuid.UUID(p.org)) == 0
			})
			cur.stop(t)
			// An organisation this release never routed, with a rule and an event.
			other := uuid.New()
			storetest.Exec(t, p.db.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'other', 'Other')", other)
			storetest.Exec(t, p.db.SuperURL, "INSERT INTO folders (org_id, id, uid, title, path) VALUES ($1, gen_random_uuid(), 'root', 'Root', '/')", other)
			orule := uuid.New()
			storetest.Exec(t, p.db.SuperURL, `INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
				SELECT $1, $2, 'o', f.id, gen_random_uuid(), 'O', 'threshold', 1, 1, 0 FROM folders f WHERE f.org_id = $1`, other, orule)
			storetest.Exec(t, p.db.SuperURL, `INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, source)
				VALUES ($1, $2, 1, '{"title":"O","severity":"SEV2"}', 1, sha256('o'::bytea), 'local', 'ui')`, other, orule)
			idem := make([]byte, 32)
			_, _ = rand.Read(idem)
			body := `{"v":1,"rule":"r","ruleId":"` + orule.String() + `","version":1,"placeholder":false,"labels":{},"from":"pending","to":"firing",` +
				`"flags":[],"data":"ok","t":"` + time.Now().UTC().Format("2006-01-02T15:04:05.000Z") + `","value":1,"severity":"SEV2","notify":true}`
			storetest.Exec(t, p.db.SuperURL, `INSERT INTO alert_events (org_id, rule_id, labels_hash, kind, idem_key, fencing, body, visible_at)
				VALUES ($1, $2, '\x0000000000000001', 'transition', $3, 1, $4::jsonb, now())`, other, orule, idem, body)

			old := startOldLeader(t, bin, p.db, p.org.String(), p.kek)
			// The source fires (its fold is refused) and D is deleted (its flush is refused).
			t0 := time.Now().UTC()
			p.emitAt(t, s, 1, "firing", t0, map[string]string{"severity": "critical", "cluster": "a"})
			storetest.Exec(t, p.db.SuperURL, "UPDATE alert_rules SET deleted_at = now() WHERE id = $1", del)
			p.exec(t, "UPDATE notify_groups SET next_flush_at = now() WHERE org_id = $1", uuid.UUID(p.org)) // D's group is due
			for deadline := time.Now().Add(60 * time.Second); !strings.Contains(old.out.String(), "sources are tracked"); time.Sleep(200 * time.Millisecond) {
				if time.Now().After(deadline) {
					t.Fatalf("the previous release's refusal not logged within 60 s; output:\n%s", old.out.String())
				}
			}
			waitCond(t, 30*time.Second, "the other organisation's fold", func() bool {
				return storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM alert_events WHERE org_id = $1 AND consumed_at IS NULL", other) == 0
			})
			time.Sleep(5 * time.Second)
			if n := storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM alert_events WHERE org_id = $1 AND rule_id = $2 AND consumed_at IS NOT NULL", uuid.UUID(p.org), s); n != 0 {
				t.Errorf("the previous release consumed %d of the source's events", n)
			}
			if n := storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM alert_events WHERE org_id = $1 AND rule_id = $2 AND consumed_at IS NULL", uuid.UUID(p.org), s); n == 0 {
				t.Error("the source's events are missing")
			}
			if n := storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM notify_alerts WHERE org_id = $1 AND rule_id = $2 AND ends_at IS NULL", uuid.UUID(p.org), del); n != 1 {
				t.Errorf("the previous release ended or cleaned D's episode (%d open copies)", n)
			}
			// D is restored (its deletion recorded, as a restore does).
			storetest.Exec(t, p.db.SuperURL, `INSERT INTO alert_rule_deletions (org_id, rule_id, deleted_at, restored_at)
				SELECT org_id, id, deleted_at, now() FROM alert_rules WHERE id = $1`, del)
			storetest.Exec(t, p.db.SuperURL, "UPDATE alert_rules SET deleted_at = NULL WHERE id = $1", del)
			old.stop()

			// The handback: the source is folded late; inhibition rules are saved and switched to;
			// the target fires and its source inhibits it.
			cur = p.startLeader(t)
			defer cur.stop(t)
			waitCond(t, 60*time.Second, "the source's late fold", func() bool {
				return storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM alert_events WHERE org_id = $1 AND consumed_at IS NULL", uuid.UUID(p.org)) == 0
			})
			p.save(t, base+`,"inhibitRules":[`+
				`{"name":"R1","sourceMatchers":[{"name":"severity","op":"=","value":"critical"}],"targetMatchers":[{"name":"severity","op":"=","value":"warning"}],"equal":["cluster"]}]}`)
			waitCond(t, 60*time.Second, "the switch to the inhibition rules", func() bool {
				return storetest.QueryInt(t, p.db.SuperURL, "SELECT policy_version FROM dispatch_state WHERE org_id = $1", uuid.UUID(p.org)) == 2
			})
			p.emitAt(t, tg, 1, "firing", time.Now().UTC(), map[string]string{"severity": "warning", "cluster": "a"})
			p.rc.Wait(t, 1, 60*time.Second) // the source's critical group pages
			time.Sleep(8 * time.Second)
			for _, x := range p.rc.Posts() {
				if strings.Contains(string(x.Body), `"severity":"warning"`) && strings.Contains(string(x.Body), `"alertname":"T"`) {
					t.Errorf("the target was paged after the handback, want inhibited by the source: %s", x.Body)
				}
			}
			if n := storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM inhibit_sources WHERE org_id = $1 AND rule_id = $2", uuid.UUID(p.org), s); n != 1 {
				t.Errorf("%d source versions of S after the handback, want 1", n)
			}
		})
	}
}
