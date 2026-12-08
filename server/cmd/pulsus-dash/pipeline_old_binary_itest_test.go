//go:build itest

package main

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/watchdog"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// pipelineMigration is the schema version that added the pipeline watchdog's tables (#577).
const pipelineMigration = 19

// TestPipelineOldBinary (T11-012, plan #577 review r1 #12): the previous release runs on this
// schema during a roll. Its contact-point PUT, which knows no fallback flag, keeps it; its worker
// delivers a meta job (no pause check); the outcome trigger records that delivery and copies it
// to the lane; and it reads a job this release expired (ExpireOverdue) as an ordinary expiry.
func TestPipelineOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= pipelineMigration {
		t.Skip("the pipeline watchdog needs a previous release before its migration")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			if _, err := store.Migrate(itestCtx(t), db.OwnerURL, store.MigrateOptions{Seed: staticSeed}); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			orgS := storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")
			rc := notifytest.NewReceiver(t)
			kek, _ := kekFile(t, t.TempDir(), "kek")
			extra := "kek:\n  provider: file\n  key_ref: file:" + kek + "\negress:\n  allow_http: true\n  exceptions: [{org: " + orgS + ", cidr: 127.0.0.0/8}]\n"
			old, stopOld := startOldStoppable(t, bin, db, extra)
			cp := []byte(`{"uid":"fb","name":"Fallback","delivery":{"retries":2,"timeoutSeconds":5,"sendResolved":true},
				"integrations":[{"uid":"hook","kind":"webhook","settings":{"url":{"value":"` + rc.URL + `/fb"}}}]}`)
			if code, _, b := doAt(t, old, "POST", "/api/dash/v1/alerting/contact-points", cp); code != 201 {
				t.Fatalf("old create = %d %s", code, b)
			}
			storetest.Exec(t, db.SuperURL, "UPDATE contact_points SET is_fallback = true WHERE uid = 'fb'")
			renamed := []byte(`{"uid":"fb","name":"Fallback renamed","delivery":{"retries":2,"timeoutSeconds":5,"sendResolved":true},
				"integrations":[{"uid":"hook","kind":"webhook","settings":{"url":{"value":"` + rc.URL + `/fb"}}}]}`)
			if code, _, b := doAt(t, old, "PUT", "/api/dash/v1/alerting/contact-points/fb", renamed, "If-Match", `"1"`); code != 200 {
				t.Fatalf("old PUT = %d %s", code, b)
			}
			if f := storetest.QueryString(t, db.SuperURL, "SELECT is_fallback::text FROM contact_points WHERE uid = 'fb'"); f != "true" {
				t.Errorf("is_fallback after the old PUT = %s, want true", f)
			}
			storetest.Exec(t, db.SuperURL, "INSERT INTO folders (org_id, id, uid, title, path) VALUES ($1, gen_random_uuid(), 'root', 'Root', '/') ON CONFLICT (org_id, uid) DO NOTHING", orgS)
			storetest.Exec(t, db.SuperURL, `INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard, last_eval_at)
				SELECT $1, gen_random_uuid(), 'lag', f.id, gen_random_uuid(), 'Lag', 'threshold', 1, 1, 0, now() - interval '10 minutes' FROM folders f WHERE f.org_id = $1 AND f.uid = 'root'`, orgS)
			storetest.Exec(t, db.SuperURL, `INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, source, created_at)
				SELECT $1, id, 1, '{"title":"Lag","interval":"30s"}', 1, sha256('x'), 'local', 'ui', now() - interval '1 hour' FROM alert_rules WHERE uid = 'lag'`, orgS)
			app, err := store.Open(itestCtx(t), db.AppURL, 4)
			if err != nil {
				t.Fatal(err)
			}
			defer app.Close()
			org := core.OrgID(uuid.MustParse(orgS))
			w, err := watchdog.New(watchdog.Options{DB: app, Bootstrap: org, DeliveryEnabled: true, MinRevisit: time.Nanosecond,
				Registerer: prometheus.NewRegistry()})
			if err != nil {
				t.Fatal(err)
			}
			pass := func() {
				t.Helper()
				if err := w.Pass(itestCtx(t)); err != nil {
					t.Fatalf("pass: %v", err)
				}
			}
			pass()
			posts := rc.Wait(t, 1, 60*time.Second)
			var body struct {
				Alerts []struct {
					Labels map[string]string `json:"labels"`
				} `json:"alerts"`
			}
			if err := json.Unmarshal(posts[0].Body, &body); err != nil || len(body.Alerts) != 1 || body.Alerts[0].Labels["pulsus_meta"] != "rule_not_evaluating" {
				t.Errorf("the old worker's delivery %s, want the meta notification", posts[0].Body)
			}
			job := storetest.QueryString(t, db.SuperURL, "SELECT id::text FROM delivery_jobs WHERE payload->>'groupKey' = '@meta'")
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			for ctx.Err() == nil && storetest.QueryString(t, db.SuperURL, "SELECT status FROM delivery_jobs WHERE id = $1", job) == "pending" {
				time.Sleep(100 * time.Millisecond)
			}
			if o := storetest.QueryString(t, db.SuperURL, "SELECT coalesce((SELECT outcome FROM pipeline_integration_outcomes WHERE job_id = $1), 'none')", job); o != "delivered" {
				t.Errorf("the outcome of the old worker's delivery is %s, want delivered", o)
			}
			if o := storetest.QueryString(t, db.SuperURL, "SELECT coalesce(job_outcome, 'none') FROM pipeline_lanes WHERE job_id = $1", job); o != "delivered" {
				t.Errorf("the lane's copy of the outcome is %s, want delivered", o)
			}
			// #576: a meta job carries no alert keys, so the previous release's freeze records no
			// per-alert notification of it.
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM alert_notifications"); n != 0 {
				t.Errorf("%d alert_notifications for the meta job, want 0", n)
			}
			// ExpireOverdue, with no worker running: the old release then reads an ordinary expiry.
			stopOld()
			storetest.Exec(t, db.SuperURL, "UPDATE alert_rules SET last_eval_at = now() WHERE uid = 'lag'")
			pass()
			storetest.Exec(t, db.SuperURL, "UPDATE pipeline_lanes SET last_sent_at = last_sent_at - interval '6 minutes'")
			pass()
			job2 := storetest.QueryString(t, db.SuperURL, "SELECT id::text FROM delivery_jobs WHERE payload->>'groupKey' = '@meta' AND done_at IS NULL")
			storetest.Exec(t, db.SuperURL, "UPDATE delivery_jobs SET expires_at = now() - interval '1 second' WHERE id = $1", job2)
			pass()
			if st := storetest.QueryString(t, db.SuperURL, "SELECT status FROM delivery_jobs WHERE id = $1", job2); st != "expired" {
				t.Fatalf("the overdue job is %s, want expired", st)
			}
			old, _ = startOldStoppable(t, bin, db, extra)
			code, _, b := doAt(t, old, "GET", "/api/dash/v1/alerting/contact-points/fb", nil)
			var got struct {
				Health struct {
					Failed int64 `json:"failed"`
				} `json:"health"`
			}
			if code != 200 || json.Unmarshal(b, &got) != nil || got.Health.Failed < 1 {
				t.Errorf("old GET fb = %d %s, want the expiry counted as a failure", code, b)
			}
			if code, _, b := doAt(t, old, "GET", "/api/dash/v1/alerting/status", nil); code != 200 {
				t.Errorf("old status = %d %s", code, b)
			}
		})
	}
}

// pipelineRule inserts a threshold rule uid last evaluated 10 minutes ago (superuser SQL): a
// rule_not_evaluating finding at the watchdog's next pass.
func pipelineRule(t *testing.T, db *storetest.TestDB, org, uid string) {
	t.Helper()
	storetest.Exec(t, db.SuperURL, "INSERT INTO folders (org_id, id, uid, title, path) VALUES ($1, gen_random_uuid(), 'root', 'Root', '/') ON CONFLICT (org_id, uid) DO NOTHING", org)
	storetest.Exec(t, db.SuperURL, `INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard, last_eval_at)
		SELECT $1, gen_random_uuid(), $2, f.id, gen_random_uuid(), $2, 'threshold', 1, 1, 0, now() - interval '10 minutes' FROM folders f WHERE f.org_id = $1 AND f.uid = 'root'`, org, uid)
	storetest.Exec(t, db.SuperURL, `INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, source, created_at)
		SELECT $1, id, 1, jsonb_build_object('title', uid, 'interval', '30s'), 1, sha256(convert_to(uid, 'UTF8')), 'local', 'ui', now() - interval '1 hour'
		FROM alert_rules WHERE org_id = $1 AND uid = $2`, org, uid)
}

// TestPipelineMaxAlertsOldBinary (T11-012, #577 review r1 #1): the previous release's worker
// delivers the meta jobs of a fallback webhook whose maxAlerts is lowered to 1 after a job with
// two findings was enqueued. Its body carries one alert; the lane records no member as delivered,
// and the receiver still gets both firings and both resolutions, each later body whole.
func TestPipelineMaxAlertsOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= pipelineMigration {
		t.Skip("the pipeline watchdog needs a previous release before its migration")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			if _, err := store.Migrate(itestCtx(t), db.OwnerURL, store.MigrateOptions{Seed: staticSeed}); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			orgS := storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")
			rc := notifytest.NewReceiver(t)
			kek, _ := kekFile(t, t.TempDir(), "kek")
			extra := "kek:\n  provider: file\n  key_ref: file:" + kek + "\negress:\n  allow_http: true\n  exceptions: [{org: " + orgS + ", cidr: 127.0.0.0/8}]\n"
			old, stopOld := startOldStoppable(t, bin, db, extra)
			cp := []byte(`{"uid":"fb","name":"Fallback","delivery":{"retries":2,"timeoutSeconds":5,"sendResolved":true},
				"integrations":[{"uid":"hook","kind":"webhook","settings":{"url":{"value":"` + rc.URL + `/fb"}}}]}`)
			if code, _, b := doAt(t, old, "POST", "/api/dash/v1/alerting/contact-points", cp); code != 201 {
				t.Fatalf("old create = %d %s", code, b)
			}
			stopOld()
			storetest.Exec(t, db.SuperURL, "UPDATE contact_points SET is_fallback = true WHERE uid = 'fb'")
			pipelineRule(t, db, orgS, "lag-1")
			pipelineRule(t, db, orgS, "lag-2")
			app, err := store.Open(itestCtx(t), db.AppURL, 4)
			if err != nil {
				t.Fatal(err)
			}
			defer app.Close()
			w, err := watchdog.New(watchdog.Options{DB: app, Bootstrap: core.OrgID(uuid.MustParse(orgS)), DeliveryEnabled: true,
				MinRevisit: time.Nanosecond, Registerer: prometheus.NewRegistry()})
			if err != nil {
				t.Fatal(err)
			}
			pass := func() {
				t.Helper()
				if err := w.Pass(itestCtx(t)); err != nil {
					t.Fatalf("pass: %v", err)
				}
			}
			settled := func() {
				t.Helper()
				ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
				defer cancel()
				for storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM delivery_jobs WHERE payload->>'groupKey' = '@meta' AND done_at IS NULL") > 0 {
					if ctx.Err() != nil {
						t.Fatal("the meta jobs did not finish")
					}
					time.Sleep(100 * time.Millisecond)
				}
			}
			pass()
			job := storetest.QueryString(t, db.SuperURL, "SELECT id::text FROM delivery_jobs WHERE payload->>'groupKey' = '@meta'")
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT jsonb_array_length(payload->'alerts') FROM delivery_jobs WHERE id = $1", job); n != 2 {
				t.Fatalf("the first meta job carries %d alerts, want 2", n)
			}
			// maxAlerts lowered to 1 between the enqueue and the old worker's render.
			storetest.Exec(t, db.SuperURL, `UPDATE contact_points SET integrations = jsonb_set(integrations, '{0,settings,maxAlerts}', '1') WHERE uid = 'fb'`)
			startOldStoppable(t, bin, db, extra)
			settled()
			if u := storetest.QueryString(t, db.SuperURL, "SELECT coalesce((SELECT job_unknown::text FROM pipeline_lanes WHERE job_id = $1), 'none')", job); u != "true" {
				t.Errorf("the lane's job_unknown after the old worker's truncated body is %s, want true", u)
			}
			cycle := func(n int) {
				t.Helper()
				for range n {
					pass()
					settled()
					storetest.Exec(t, db.SuperURL, "UPDATE pipeline_lanes SET last_sent_at = last_sent_at - interval '6 minutes'")
				}
			}
			cycle(5)
			storetest.Exec(t, db.SuperURL, "UPDATE alert_rules SET last_eval_at = now() WHERE uid IN ('lag-1', 'lag-2')")
			cycle(6)
			got := map[string]int{}
			for i, p := range rc.Posts() {
				var body struct {
					Alerts []struct {
						Status string            `json:"status"`
						Labels map[string]string `json:"labels"`
					} `json:"alerts"`
					TruncatedAlerts int `json:"truncatedAlerts"`
				}
				if err := json.Unmarshal(p.Body, &body); err != nil {
					t.Fatalf("body %d: %v", i, err)
				}
				if i > 0 && (len(body.Alerts) != 1 || body.TruncatedAlerts != 0) {
					t.Errorf("body %d carries %d alerts (%d truncated), want exactly 1: %s", i, len(body.Alerts), body.TruncatedAlerts, p.Body)
				}
				for _, a := range body.Alerts {
					got[a.Labels["rule_uid"]+" "+a.Status]++
				}
			}
			for _, want := range []string{"lag-1 firing", "lag-2 firing", "lag-1 resolved", "lag-2 resolved"} {
				if got[want] < 1 {
					t.Errorf("%s never received (all %v)", want, got)
				}
			}
			if st := storetest.QueryString(t, db.SuperURL, "SELECT string_agg(DISTINCT sent_state, ',') FROM pipeline_member_sent"); st != "resolved" {
				t.Errorf("the receiver holds %q, want every finding resolved", st)
			}
		})
	}
}
