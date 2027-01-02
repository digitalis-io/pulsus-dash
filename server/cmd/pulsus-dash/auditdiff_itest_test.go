//go:build itest

package main

import (
	"encoding/json"
	"fmt"
	"maps"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// auditRow is a row that a step changed: as it was before it and as it is after it, however often it changed meanwhile.
type auditRow struct {
	op, table, name, key, tx string
	was, now                 map[string]any
}

// auditTable is where a table's columns are told. Each column is in exactly one of the three, so a new one has to be entered.
type auditTable struct {
	kind  string            // the kind of resource that its rows are
	tells map[string]string // column: the member of the diff that has it
	acts  map[string]string // column: the actions that say by themselves what becomes of it
	rest  string            // columns that nobody decides about, or that what is told settles
}

// auditTables is the tables whose rows entries are about.
var auditTables = map[string]auditTable{
	"boards": {kind: "board", tells: map[string]string{"folder_id": "folder", "uid": "uid"}, acts: map[string]string{"deleted_at": "board.delete board.undelete"},
		rest: "org_id id etag title tags head_version tags_version shared_version links_gone delete_event"}, // the spec has the title and the tags
	// The entry has the version, and that has the message and where it came from.
	"board_versions": {kind: "board", tells: map[string]string{"spec": ""}, rest: "org_id board_id version schema_version content_hash author_id author_kind created_at source source_ref message changes private restored_from"},
	"folders": {kind: "folder", tells: map[string]string{"title": "title", "parent_id": "parent", "owner_id": "area", "uid": "uid"}, acts: map[string]string{"deleted_at": "folder.delete"},
		rest: "org_id id path managed_by owner_team_id"},
	"saved_queries": {kind: "saved_query", tells: map[string]string{"title": "title", "spec": "spec", "owner_id": "area"}, rest: "org_id id uid etag lang created_by created_by_kind updated_at updated_by updated_by_kind"},
	"annotations":   {kind: "annotation", tells: map[string]string{"id": "id", "at": "at", "end_at": "end_at", "kind": "kind", "text": "text", "tags": "tags", "entity": "entity"}, rest: "org_id entity_key author_id author_kind created_at"},
	"alert_rules": {kind: "alert_rule", tells: map[string]string{"paused": "paused", "folder_id": "folder"}, acts: map[string]string{"deleted_at": "alert_rule.delete alert_rule.restore alert_rule.import.restore"},
		rest: "org_id id uid owner_sa_id owner_team_id title kind head_version etag shard managed_by last_eval_at last_eval_status eval_epoch starts_fresh notify_revision"},
	"alert_rule_versions": {kind: "alert_rule", tells: map[string]string{"spec": ""}, rest: "org_id rule_id version schema_version content_hash author_id author_kind author_name created_at source effective_at"},
	"contact_points": {kind: "contact_point", tells: map[string]string{"uid": "uid", "name": "name", "integrations": "integrations", "delivery": "delivery", "templates": "templates", "is_default": "isDefault", "is_fallback": "isFallback", "is_heartbeat": "isHeartbeat"},
		acts: map[string]string{"deleted_at": "contact_point.delete"}, rest: "org_id id version created_at updated_at managed_by counts_since receiver_revision fallback_generation"},
	"notification_templates": {kind: "notification_template", tells: map[string]string{"name": "name", "body": "body"}, rest: "org_id id version created_at updated_at"},
	// Every version is kept, and the entry has its number; routes are named by their ids.
	"notification_policies": {kind: "notification_policy", tells: map[string]string{"version": "to"}, rest: "org_id tree created_at created_by created_by_kind"},
	// What its rules look for isn't told on purpose, only which were changed.
	"redaction_policies": {kind: "redaction_policy", tells: map[string]string{"version": "to", "doc": "protectedKeys"}, rest: "org_id schema_version updated_at updated_by updated_by_kind"},
	"retention_policies": {kind: "retention_policy", tells: map[string]string{"rclass": "to"}, rest: "org_id domain converged_at changed_at changed_by floor_min moved_rows purged_rows back_until back_floor"},
	"silences": {kind: "silence", tells: map[string]string{"scope": "scope", "reason": "reason", "schedule": "schedule", "last_end": "until"}, acts: map[string]string{"ended_at": "silence.end"},
		rest: "org_id id uid etag alert_keys created_at created_by created_by_kind updated_at updated_by updated_by_kind ended_by ended_by_kind wake_pending"},
	// A person's name and address aren't in the log on purpose: that they changed is, and the page looks up what they are now.
	"users":            {kind: "user", tells: map[string]string{"role": "role", "active": "active", "display_name": "name"}, acts: map[string]string{"email": "user.create"}, rest: "org_id id etag created_at last_sign_in_at"},
	"user_passwords":   {kind: "user", tells: map[string]string{"temporary_until": "temporary"}, acts: map[string]string{"hash": "user.create user.password_reset user.password_change"}, rest: "org_id user_id version changed_at"},
	"service_accounts": {kind: "service_account", tells: map[string]string{"role": "role", "active": "active", "name": "name"}, rest: "org_id id etag kind name_key created_at"},
	"api_tokens": {kind: "token", tells: map[string]string{"role": "role", "expires_at": "expires_at", "user_id": "owner_id", "service_account_id": "owner_id"}, acts: map[string]string{"revoked_at": "token.revoke", "name": "token.create", "secret_hash": "token.create"},
		rest: "org_id id kind last4 created_at created_by created_by_kind last_used_at last_used_ip"},
	"secrets": {kind: "secret", tells: map[string]string{"kind": "kind", "field": "field", "owner_table": "owner_table", "owner_id": "owner_id", "dek_id": "dek_id"}, acts: map[string]string{"ciphertext": "secret.set secret.create secret.replace", "ref": "secret.set secret.create secret.replace"},
		rest: "org_id id aad nonce last4 created_at rotated_at"},
	"data_keys":       {kind: "data_key", tells: map[string]string{"kek_ref": "to"}, acts: map[string]string{"retired_at": "secret.dek_retire"}, rest: "org_id id wrapped_dek created_at"},
	"alert_instances": {kind: "alert_instance", acts: map[string]string{"acked_at": "alert.ack alert.unack alert_rule.restore alert_rule.import.restore"}, rest: "*"},
	"incidents":       {kind: "incident", acts: map[string]string{"acked_at": "incident.ack incident.unack", "acked_by": "incident.ack incident.unack", "unacked_at": "incident.unack incident.ack", "resolved_at": "incident.resolve", "resolved_by": "incident.resolve", "status": "incident.resolve"}, rest: "*"},
	"install_state":   {kind: "organisation", acts: map[string]string{"sign_in_since": "sign_in.on sign_in.off"}, rest: "*"},
}

// auditFollows is the tables whose rows follow from what is told, and how. What changes in them is among the rows of a step all the same.
var auditFollows = map[string]string{
	"board_events": "the board's history, of the entry itself", "board_imports": "which file a version came from", "known_devices": "devices that signed in", "sessions": "a sign-in, or its end with the user's password or access",
	"alert_rule_links": "the links in the rule's spec, and whether they still fit", "alert_rule_deletions": "when a rule was gone", "rule_pause_spans": "when a rule was paused", "silence_windows": "the schedule of the silence",
	"alert_ack_log": "the acknowledgement", "alert_ack_seq": "its number", "alert_events": "what the server works off", "alert_transitions": "the history of the alert", "incident_alerts": "the alerts of the incident",
	"notify_integration_hosts": "the hosts in a contact point", "notify_route_state": "a counter for the servers", "delivery_jobs": "the test message",
}

// auditCarries is what an entry does to other things than the one it is about: table.column, and the member of its diff that names them, or "" if it says it by itself.
var auditCarries = map[string]map[string]string{
	"folder.delete": {"boards.folder_id": "boards", "folders.parent_id": "folders"},
	"secret.set":    {"data_keys.kek_ref": ""}, // the first secret makes the key that it is sealed with
	// How many, and in which folder they are now. The boards have it in their histories.
	"user.boards_share":  {"boards.shared_version": "", "folders.owner_id": "", "folders.parent_id": "", "folders.title": ""},
	"user.boards_delete": {"boards.deleted_at": "", "folders.deleted_at": ""},
	"folder.create":      {"folders.title": "", "folders.parent_id": "", "folders.owner_id": "", "folders.uid": ""}, // the first of somebody makes their Personal area
}

// auditAlso is the members of a diff that no column has, and what they have to be; nil if this test can't say.
var auditAlso = map[string]func(c *auditDone) any{
	"user.create.temporary":         func(c *auditDone) any { return c.now("user_passwords", "temporary_until") != nil },
	"user.password_reset.temporary": func(c *auditDone) any { return c.now("user_passwords", "temporary_until") != nil },
	"user.boards_share.boards":      func(c *auditDone) any { return c.count("+board_events") },
	"user.boards_delete.boards":     func(c *auditDone) any { return c.count("~boards") },
	"user.boards_share.folder":      func(c *auditDone) any { return c.uid("folders", c.e.vars["home"]) },
	"sign_in.on.sessions":           func(c *auditDone) any { return c.count("-sessions") },
	"sign_in.off.sessions":          func(c *auditDone) any { return c.count("-sessions") },
	"incident.ack.acked":            func(*auditDone) any { return true },
	"incident.unack.acked":          func(*auditDone) any { return false },
	"incident.resolve.members":      func(c *auditDone) any { return c.count("~incident_alerts") },
	"alert.ack.seq":                 func(c *auditDone) any { return c.now("alert_ack_log", "seq") },
	"alert.unack.seq":               func(c *auditDone) any { return c.now("alert_ack_log", "seq") },
	"alert.ack.state":               func(c *auditDone) any { return c.now("alert_instances", "state") },
	"alert.unack.state":             func(c *auditDone) any { return c.now("alert_instances", "state") },
	"token.create.owner_kind": func(c *auditDone) any {
		if c.now("api_tokens", "user_id") != nil {
			return "user"
		}
		return "service_account"
	},
	"contact_point.test.job":         func(c *auditDone) any { return c.now("delivery_jobs", "id") },
	"contact_point.test.kind":        func(*auditDone) any { return "webhook" },
	"contact_point.test.integration": func(*auditDone) any { return "other" },
	"retention_policy.update.from":   func(c *auditDone) any { return c.was("retention_policies", "rclass") },
	"retention_policy.converge.class": func(c *auditDone) any {
		return c.now("retention_policies", "rclass")
	},
	"retention_policy.converge.moved": nil, "retention_policy.converge.purged": nil, // of all runs since the change
	"secret.kek_rewrap.from":      func(c *auditDone) any { return c.was("data_keys", "kek_ref") },
	"secret.kek_rewrap.data_keys": func(c *auditDone) any { return c.count("~data_keys") },
	"secret.dek_retire.dek_id":    func(c *auditDone) any { return c.now("data_keys", "id") },
	"secret.dek_retire.kek_ref":   func(c *auditDone) any { return c.now("data_keys", "kek_ref") },
	"silence.create.covered":      nil, "silence.update.covered": nil, "silence.extend.covered": nil, "silence.end.covered": nil, // how many rules and alerts the scope met
	"silence.extend.minutes":          func(*auditDone) any { return 30 },
	"silence.end.which":               nil, // all or this window: of a silence with one window the rows are the same
	"session.close.everywhere":        func(*auditDone) any { return true },
	"audit.export.format":             func(*auditDone) any { return "jsonl" },
	"audit.export.filter":             func(c *auditDone) any { return map[string]any{"from": c.number("now")} },
	"notification_policy.create.from": func(c *auditDone) any { return c.before("notification_policies") }, "notification_policy.update.from": func(c *auditDone) any { return c.before("notification_policies") }, "notification_policy.import.from": func(c *auditDone) any { return c.before("notification_policies") },
	"notification_policy.create.routes": nil, "notification_policy.update.routes": nil, "notification_policy.import.routes": nil, "notification_policy.create.inhibitRules": nil, "notification_policy.update.inhibitRules": nil, "notification_policy.import.inhibitRules": nil,
	"redaction_policy.create.from": func(c *auditDone) any { return c.before("redaction_policies") }, "redaction_policy.update.from": func(c *auditDone) any { return c.before("redaction_policies") },
	"redaction_policy.create.rules": nil, "redaction_policy.update.rules": nil, "redaction_policy.create.detectors": nil, "redaction_policy.update.detectors": nil,
}

// auditDone is what a step has done: its rows and its entries.
type auditDone struct {
	e       *auditEnv
	name    string
	rows    []auditRow
	entries [][]string // as auditEnv.entries
	private bool
}

func (c *auditDone) row(table string) auditRow {
	for _, r := range c.rows {
		if r.table == table {
			return r
		}
	}
	return auditRow{}
}
func (c *auditDone) now(table, column string) any { return c.row(table).now[column] }
func (c *auditDone) was(table, column string) any {
	if r := c.row(table); r.was != nil {
		return r.was[column]
	}
	return float64(13) // the first change of a class makes its row with the default
}
func (c *auditDone) before(table string) any { v, _ := c.now(table, "version").(float64); return v - 1 }
func (c *auditDone) number(name string) any  { n, _ := strconv.Atoi(c.e.vars[name]); return n }
func (c *auditDone) count(what string) any {
	n := 0
	for _, r := range c.rows {
		if r.op+r.table == what {
			n++
		}
	}
	return n
}

// uid is what the log calls a row of the table that has the id.
func (c *auditDone) uid(table string, id any) any {
	if id == nil {
		return nil
	}
	return storetest.QueryString(c.e.t, c.e.db.SuperURL, "SELECT coalesce((SELECT CASE WHEN managed_by = 'system' AND owner_id IS NULL THEN 'root' ELSE uid END FROM "+table+" WHERE id = $1::text::uuid), '?')", fmt.Sprint(id))
}

// area is where a folder is.
func (c *auditDone) area(folder any) any {
	if folder == nil {
		return nil
	}
	return storetest.QueryString(c.e.t, c.e.db.SuperURL, "SELECT CASE WHEN owner_id IS NULL THEN 'shared' ELSE 'personal' END FROM folders WHERE id = $1::text::uuid", folder)
}

// changed is the columns of the row that the step changed, or that its new or gone row has, without those that are nothing.
func (r auditRow) changed() (out []string) {
	for _, c := range slices.Sorted(maps.Keys(map[bool]map[string]any{true: r.was, false: r.now}[r.now == nil])) {
		if nothing(r.was[c]) && nothing(r.now[c]) || reflect.DeepEqual(r.was[c], r.now[c]) {
			continue
		}
		out = append(out, c)
	}
	return out
}

// decided is the changed columns that people decide about.
func (r auditRow) decided() (out []string) {
	t, ok := auditTables[r.table]
	if !ok && auditFollows[r.table] != "" {
		return nil
	}
	for _, c := range r.changed() {
		_, tells := t.tells[c]
		if acts := t.acts[c] != ""; tells || acts || t.rest != "*" && !slices.Contains(strings.Fields(t.rest), c) {
			out = append(out, c)
		}
	}
	return out
}

// String is the row as steps name it: with its columns if it was changed.
func (r auditRow) String() string {
	out := r.op + r.table + ":" + r.name
	if cols := r.decided(); r.op == "~" && len(cols) > 0 {
		out += "(" + strings.Join(cols, ",") + ")"
	}
	return out
}

// is compares the row with one that a step names, by its name or its id, which may be a star for one that the server makes.
func (r auditRow) is(want string) bool {
	by, _, _ := strings.Cut(strings.TrimPrefix(want, r.op+r.table+":"), "(")
	if by == "*" || by == r.key && by != "" {
		r.name = by
	}
	return r.String() == want
}

func nothing(v any) bool {
	switch x := v.(type) {
	case nil:
		return true
	case bool:
		return !x
	case string:
		return x == ""
	case []any:
		return len(x) == 0
	case map[string]any:
		return len(x) == 0
	}
	return false
}

// value is a column as diffs have it.
func (c *auditDone) value(table, column string, v any) any {
	switch table + "." + column {
	case "boards.folder_id", "alert_rules.folder_id", "folders.parent_id":
		return c.uid("folders", v)
	case "folders.owner_id", "saved_queries.owner_id":
		if v == nil {
			return "shared"
		}
		return "personal"
	case "annotations.at", "annotations.end_at", "silences.last_end":
		if s, ok := v.(string); ok {
			at, _ := time.Parse(time.RFC3339Nano, s)
			return float64(at.UnixMilli())
		}
	case "api_tokens.expires_at":
		at, _ := time.Parse(time.RFC3339Nano, fmt.Sprint(v))
		return at.UTC().Format(time.RFC3339)
	case "contact_points.integrations":
		list, _ := v.([]any)
		for _, x := range list {
			settings, _ := x.(map[string]any)["settings"].(map[string]any)
			for k, s := range settings {
				if m, ok := s.(map[string]any); ok && m["ref"] != nil {
					settings[k] = map[string]any{"set": true} // which secret it is has an entry of its own
				}
			}
		}
	}
	return v
}

// about is whether the entry is about the thing that the row is, or is a part of.
func (r auditRow) about(entry []string) bool {
	kind, id, _ := strings.Cut(entry[1], ":")
	t := auditTables[r.table]
	if t.kind != kind {
		return false
	}
	j := r.now
	if j == nil {
		j = r.was
	}
	if entry[8] != "" {
		return j["id"] == entry[8] || j["board_id"] == entry[8]
	}
	switch kind {
	case "organisation", "data_key", "notification_policy", "redaction_policy":
		return true // there is one, and a key that is wrapped anew is named by the new wrapping
	case "alert_instance":
		id, _, _ = strings.Cut(id, "/")
	}
	return id == r.name || id == j["id"] || id == j["user_id"]
}

// told compares what the entries of a step say with what its rows became: every column that somebody decides about is told, and nothing else is.
func (c *auditDone) told() {
	tell := func(format string, args ...any) {
		c.e.t.Helper()
		c.e.errorf("%s: %s", c.name, fmt.Sprintf(format, args...))
	}
	for _, r := range c.rows {
		if _, ok := auditTables[r.table]; !ok && auditFollows[r.table] == "" {
			tell("%s is a row of a table that is neither in auditTables nor in auditFollows", r)
		}
	}
	for i, r := range c.rows { // a version is told as what it changed of the one before
		id := map[string]string{"board_versions": "board_id", "alert_rule_versions": "rule_id"}[r.table]
		if n, _ := r.now["version"].(float64); id != "" && n > 1 {
			raw := storetest.QueryString(c.e.t, c.e.db.SuperURL, "SELECT json_build_object('spec', spec)::text FROM "+r.table+" WHERE "+id+"::text = $1 AND version = $2::text::bigint", r.now[id], fmt.Sprint(n-1))
			if err := json.Unmarshal([]byte(raw), &c.rows[i].was); err != nil {
				c.e.t.Fatal(err)
			}
		}
	}
	c.settled(tell)
	diffs := make([]any, len(c.entries))
	for i, en := range c.entries {
		if err := json.Unmarshal([]byte(en[10]), &diffs[i]); err != nil {
			diffs[i] = nil
		}
	}
	for _, r := range c.rows {
		t := auditTables[r.table]
		for _, col := range r.decided() {
			member, tells := t.tells[col]
			ok := r.op == "-" && !tells
			for i, en := range c.entries {
				carried, carries := auditCarries[en[0]][r.table+"."+col]
				switch {
				case r.about(en) && slices.Contains(strings.Fields(t.acts[col]), en[0]),
					r.about(en) && tells && (hasMember(diffs[i], member) || diffs[i] == nil && (c.private || slices.Contains(noDiff, en[0]))),
					r.about(en) && (member == "folder" || member == "parent") && hasMember(diffs[i], "area"),                                                                           // from one area to the other: not where there, on purpose
					r.about(en) && r.op == "+" && col == "uid",                                                                                                                         // the entry has it as what it is about
					r.about(en) && r.op == "+" && member == "area" && diffs[i] != nil,                                                                                                  // only what is in Shared is told
					r.about(en) && r.op == "+" && slices.Contains([]string{"users.display_name", "users.active", "service_accounts.name", "service_accounts.active"}, r.table+"."+col), // being active goes without saying
					r.table == "alert_rules" && r.op == "+" && col == "folder_id" && c.value(r.table, col, r.now[col]) == "root",                                                       // only files have another
					carries && (carried == "" || diffs[i] == nil):
					ok = true
				case carries:
					list, _ := patched(nil, diffs[i], true)[carried].([]any)
					ok = ok || slices.Contains(list, any(r.name)) || r.now["deleted_at"] != nil
				}
			}
			if !ok && (r.op != "+" || col != "parent_id" || r.now["owner_id"] == nil) {
				tell("%s: no entry tells of %s, which was %v and is %v", r, col, c.value(r.table, col, r.was[col]), c.value(r.table, col, r.now[col]))
			}
		}
	}
	for i, en := range c.entries {
		if patch, ok := diffs[i].([]any); ok {
			c.patch(en, patch, tell)
		} else if m, ok := diffs[i].(map[string]any); ok {
			c.object(en, m, tell)
		}
	}
}

// settled: what lists show of a board or a rule is that of the spec of its newest version, so a change of it alone is told.
func (c *auditDone) settled(tell func(string, ...any)) {
	for _, r := range c.rows {
		versions := map[string]string{"boards": "board_versions WHERE board_id", "alert_rules": "alert_rule_versions WHERE rule_id"}[r.table]
		if versions == "" || r.now == nil {
			continue
		}
		var spec map[string]any
		raw := storetest.QueryString(c.e.t, c.e.db.SuperURL, "SELECT spec::text FROM "+versions+" = $1::text::uuid AND version = $2::text::bigint", r.now["id"], fmt.Sprint(r.now["head_version"]))
		if err := json.Unmarshal([]byte(raw), &spec); err != nil {
			c.e.t.Fatal(err)
		}
		for _, col := range []string{"title", "tags", "kind"} {
			if v, ok := r.now[col]; ok && !same(v, spec[col]) && (!nothing(v) || !nothing(spec[col])) {
				tell("%s: its %s is %v, and its newest version says %v", r, col, v, spec[col])
			}
		}
	}
}

// things is a thing as its rows were and are, by the members of diffs.
func (c *auditDone) things(en []string) (was, now map[string]any) {
	was, now = map[string]any{}, map[string]any{}
	for _, r := range c.rows {
		if !r.about(en) {
			continue
		}
		t := auditTables[r.table]
		if r.table == "boards" { // a board is in the area of its folder
			was["area"], now["area"] = c.area(r.was["folder_id"]), c.area(r.now["folder_id"])
		}
		for doc, j := range map[*map[string]any]map[string]any{&was: r.was, &now: r.now} {
			for col, member := range t.tells {
				if v, ok := j[col]; ok && member == "" {
					m, _ := v.(map[string]any)
					maps.Copy(*doc, m)
				} else if ok && (v != nil || (*doc)[member] == nil) {
					(*doc)[member] = c.value(r.table, col, v)
				}
			}
		}
	}
	return was, now
}

// patch: applied to what was, it gives what is.
func (c *auditDone) patch(en []string, ops []any, tell func(string, ...any)) {
	was, now := c.things(en)
	if strings.HasSuffix(en[0], ".create") {
		was = map[string]any{}
	}
	var what []string // the members that it is about
	for _, x := range ops {
		op, _ := x.(map[string]any)
		path, _ := op["path"].(string)
		member, _, deeper := strings.Cut(strings.TrimPrefix(path, "/"), "/")
		if op["op"] == "test" {
			if v, ok := op["value"].(map[string]any); ok && member == "" {
				for k, x := range v {
					if _, known := was[k]; known && !same(was[k], x) {
						tell("the diff of %s says that %s was %v, and it was %v", en[0], k, x, was[k])
					}
				}
			} else if !deeper && !same(was[member], op["value"]) {
				tell("the diff of %s says that %s was %v, and it was %v", en[0], member, op["value"], was[member])
			}
			continue
		}
		if op["op"] == "remove" && now["area"] == "personal" {
			continue // what it says there isn't told
		}
		if v, ok := op["value"].(map[string]any); ok && member == "" {
			what = slices.AppendSeq(what, maps.Keys(v))
		} else if member != "" {
			what = append(what, member)
		}
	}
	if strings.HasSuffix(en[0], ".delete") {
		return
	}
	got := patched(was, ops, false)
	for _, k := range slices.Compact(slices.Sorted(maps.Keys(got))) {
		if !nothing(got[k]) && !same(got[k], now[k]) && slices.Contains(what, k) {
			tell("the diff of %s says that %s is %v, and it is %v", en[0], k, got[k], now[k])
		}
	}
	for k, v := range now { // what the spec has, and what is gone
		if slices.Contains(what, k) && !same(got[k], v) && (!nothing(got[k]) || !nothing(v)) {
			tell("the diff of %s says that %s is %v, and it is %v", en[0], k, got[k], v)
		}
	}
	var columns []string // told has these
	for _, t := range auditTables {
		if kind, _, _ := strings.Cut(en[1], ":"); t.kind == kind {
			columns = slices.AppendSeq(columns, maps.Values(t.tells))
		}
	}
	for k, v := range now {
		if len(c.about(en)) == 1 && !slices.Contains(what, k) && !same(was[k], v) && (!nothing(was[k]) || !nothing(v)) && k != "uid" && k != "area" && !slices.Contains(columns, k) {
			tell("the diff of %s doesn't say that %s is %v", en[0], k, v)
		}
	}
}

// about is the entries about the same thing as this one.
func (c *auditDone) about(en []string) (out [][]string) {
	for _, x := range c.entries {
		if x[1] == en[1] && x[8] == en[8] {
			out = append(out, x)
		}
	}
	return out
}

// object: each member is as the thing is now, or [as it was, as it is], or true for what isn't told further.
func (c *auditDone) object(en []string, m map[string]any, tell func(string, ...any)) {
	was, now := c.things(en)
	if auditTables["secrets"].kind == strings.Split(en[1], ":")[0] && len(now) == 0 {
		now = was
	}
	for _, k := range slices.Sorted(maps.Keys(m)) {
		v := m[k]
		if also, ok := auditAlso[en[0]+"."+k]; ok {
			if also != nil && !same(also(c), v) {
				tell("the diff of %s says that %s is %v, and it is %v", en[0], k, v, also(c))
			}
			continue
		}
		if k == "protectedKeys" {
			v = map[string]any{k: v}
			before, _ := was[k].(map[string]any)
			after, _ := now[k].(map[string]any)
			if !same(v, map[string]any{k: map[string]any{"added": without(after[k], before[k]), "removed": without(before[k], after[k])}}) {
				tell("the diff of %s says %v, and they were %v and are %v", en[0], v, before[k], after[k])
			}
			continue
		}
		pair, _ := v.([]any)
		hidden := k == "name" && v == true && !same(was[k], now[k]) // that it changed is told, and not to what
		both := len(pair) == 2 && same(pair[0], was[k]) && same(pair[1], now[k])
		if _, known := now[k]; !known || !hidden && !both && !same(v, now[k]) {
			tell("the diff of %s says that %s is %v, and it was %v and is %v", en[0], k, v, was[k], now[k])
		}
	}
}

func without(a, b any) []any {
	out := []any{}
	x, _ := a.([]any)
	y, _ := b.([]any)
	for _, v := range x {
		if !slices.Contains(y, v) {
			out = append(out, v)
		}
	}
	return out
}

// same compares two values as JSON.
func same(a, b any) bool {
	norm := func(v any) (out any) {
		raw, _ := json.Marshal(v)
		_ = json.Unmarshal(raw, &out)
		return out
	}
	return reflect.DeepEqual(norm(a), norm(b))
}

// hasMember is whether a diff tells of the member: a patch at its path, or as a part of the whole; "" is the whole.
func hasMember(diff any, member string) bool {
	if m, ok := diff.(map[string]any); ok {
		_, ok = m[member]
		return ok
	}
	ops, _ := diff.([]any)
	for _, x := range ops {
		op, _ := x.(map[string]any)
		path, _ := op["path"].(string)
		if at, _, _ := strings.Cut(strings.TrimPrefix(path, "/"), "/"); op["op"] != "test" && (member == "" || at == member) {
			return true
		}
		whole, _ := op["value"].(map[string]any)
		if _, ok := whole[member]; ok && path == "" {
			return true
		}
	}
	return false
}

// patched is the document after an RFC 6902 patch; with tests what these say counts as put there. What can't be applied is told by what is missing then.
func patched(doc map[string]any, diff any, tests bool) map[string]any {
	var root any
	raw, _ := json.Marshal(doc)
	_ = json.Unmarshal(raw, &root)
	ops, _ := diff.([]any)
	for _, x := range ops {
		op, _ := x.(map[string]any)
		path, _ := op["path"].(string)
		what, _ := op["op"].(string)
		if what == "test" && !tests || what == "remove" && tests {
			continue
		}
		if path == "" {
			root = op["value"]
			continue
		}
		root = setAt(root, strings.Split(path[1:], "/"), what, op["value"])
	}
	out, _ := root.(map[string]any)
	if out == nil {
		out = map[string]any{}
	}
	return out
}

func setAt(at any, path []string, what string, v any) any {
	key := strings.NewReplacer("~1", "/", "~0", "~").Replace(path[0])
	switch c := at.(type) {
	case map[string]any:
		switch {
		case len(path) > 1:
			c[key] = setAt(c[key], path[1:], what, v)
		case what == "remove":
			delete(c, key)
		default:
			c[key] = v
		}
		return c
	case []any:
		n, err := strconv.Atoi(key)
		switch {
		case err != nil || n < 0 || n > len(c) || n == len(c) && (len(path) > 1 || what != "add"):
			return c
		case len(path) > 1:
			c[n] = setAt(c[n], path[1:], what, v)
		case what == "remove":
			return slices.Delete(c, n, n+1)
		case what == "add":
			return slices.Insert(c, n, v)
		default:
			c[n] = v
		}
		return c
	}
	return at
}

// columns holds auditTables against the database: each column of its tables is in one place.
func (e *auditEnv) columns() {
	for name, t := range auditTables {
		have := map[string]bool{}
		for _, r := range storetest.QueryRows(e.t, e.db.SuperURL, "SELECT column_name::text FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1::text", name) {
			have[r[0]] = true
			_, tells := t.tells[r[0]]
			n := 0
			for _, in := range []bool{tells, t.acts[r[0]] != "", slices.Contains(strings.Fields(t.rest), r[0])} {
				if in {
					n++
				}
			}
			if n > 1 || n == 0 && t.rest != "*" {
				e.errorf("%s.%s: does somebody decide about it? Enter it in auditTables, in one of the three places (docs/server/audit-log.md#a-new-route)", name, r[0])
			}
		}
		for _, c := range slices.Concat(slices.Collect(maps.Keys(t.tells)), slices.Collect(maps.Keys(t.acts)), strings.Fields(t.rest)) {
			if c != "*" && !have[c] {
				e.errorf("auditTables has %s.%s, and there is no such column", name, c)
			}
		}
	}
}
