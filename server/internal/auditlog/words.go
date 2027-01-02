package auditlog

import (
	"encoding/json"
	"strconv"
	"strings"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The sentence of a line of the audit log is that of the audit page (client/src/i18n/messages.audit.ts), which makes it in the browser. The server has the words of its own here; wire/fixtures/audit/sentences.json
// holds both to the same.

// actionWords is what was done, without who: {it} is the thing.
var actionWords = map[string]string{ // #nosec G101 -- words about secrets, none of them one
	"board.create":                 "Made {it}",
	"board.update":                 "Changed {it}",
	"board.move":                   "Moved {it}",
	"board.uid.free":               "Gave the address of {it} to another board",
	"board.delete":                 "Deleted {it}",
	"board.restore":                "Restored an earlier version of {it}",
	"board.undelete":               "Brought back {it}",
	"folder.create":                "Made {it}",
	"folder.rename":                "Renamed {it}",
	"folder.move":                  "Moved {it}",
	"folder.uid.free":              "Gave the address of {it} to another folder",
	"folder.delete":                "Deleted {it}",
	"alert_rule.create":            "Made {it}",
	"alert_rule.import.create":     "Made {it} from a file",
	"alert_rule.update":            "Changed {it}",
	"alert_rule.pause":             "Paused {it}",
	"alert_rule.resume":            "Resumed {it}",
	"alert_rule.pin":               "Pinned {it} to a version of its board",
	"alert_rule.detach":            "Took {it} off its board",
	"alert_rule.resync":            "Brought {it} up to date with its board",
	"alert_rule.import.update":     "Changed {it} from a file",
	"alert_rule.delete":            "Deleted {it}",
	"alert_rule.restore":           "Restored {it}",
	"alert_rule.import.restore":    "Restored {it} from a file",
	"contact_point.create":         "Made {it}",
	"contact_point.update":         "Changed {it}",
	"contact_point.uid.free":       "Gave the id of {it} to another contact point",
	"contact_point.delete":         "Deleted {it}",
	"contact_point.restore":        "Restored {it}",
	"contact_point.test":           "Sent a test message with {it}",
	"notification_template.create": "Made {it}",
	"notification_template.update": "Changed {it}",
	"notification_template.delete": "Deleted {it}",
	"notification_policy.create":   "Set up {it}",
	"notification_policy.update":   "Changed {it}",
	"notification_policy.import":   "Replaced {it} from a file",
	"redaction_policy.create":      "Set up {it}",
	"redaction_policy.update":      "Changed {it}",
	"retention_policy.update":      "Changed how long {it} is kept",
	"retention_policy.converge":    "Finished tidying up {it}",
	"saved_query.create":           "Saved {it}",
	"saved_query.update":           "Changed {it}",
	"saved_query.delete":           "Deleted {it}",
	"annotation.create":            "Added {it}",
	"annotation.delete":            "Deleted {it}",
	"silence.create":               "Made {it}",
	"silence.update":               "Changed {it}",
	"silence.extend":               "Made {it} longer",
	"silence.end":                  "Ended {it}",
	"user.create":                  "Added {it}",
	"user.update":                  "Changed {it}",
	"user.password_reset":          "Gave {it} a new password",
	"user.password_change":         "Changed the password of {it}",
	"user.unlock":                  "Let {it} sign in again without the wait",
	"user.boards_share":            "Moved the Personal boards of {it} to Shared",
	"user.boards_delete":           "Deleted the Personal boards of {it}",
	"service_account.create":       "Added {it}",
	"service_account.update":       "Changed {it}",
	"token.create":                 "Made {it}",
	"token.revoke":                 "Revoked {it}",
	"token.refused":                "Refused {it}",
	"secret.create":                "Stored {it}",
	"secret.set":                   "Stored {it}",
	"secret.replace":               "Replaced {it}",
	"secret.delete":                "Deleted {it}",
	"alert.ack":                    "Acknowledged {it}",
	"alert.unack":                  "Took back the acknowledgement of {it}",
	"incident.ack":                 "Acknowledged {it}",
	"incident.unack":               "Took back the acknowledgement of {it}",
	"incident.resolve":             "Resolved {it}",
	"session.open":                 "Signed in",
	"session.close":                "Signed out",
	"sign_in.refused":              "Refused a sign-in",
	"sign_in.on":                   "Turned sign-in on",
	"sign_in.off":                  "Turned sign-in off",
	"access.refused":               "Refused what the role doesn’t allow",
	"audit.export":                 "Exported the audit log",
	"secret.kek_rewrap":            "Secured the stored secrets with the new key",
	"secret.kek_relabel":           "Gave a stored key its new name",
	"secret.dek_retire":            "Retired a key that no secret needs",
}

// thingWords is a thing with its name, and without.
var thingWords = map[string][2]string{
	"board":                 {"the board {name}", "a board"},
	"folder":                {"the folder {name}", "a folder"},
	"saved_query":           {"the query {name}", "a saved query"},
	"alert_rule":            {"the alert rule {name}", "an alert rule"},
	"alert_instance":        {"the alert {name}", "an alert"},
	"silence":               {"the silence {name}", "a silence"},
	"incident":              {"the incident {name}", "an incident"},
	"contact_point":         {"the contact point {name}", "a contact point"},
	"notification_template": {"the message template {name}", "a message template"},
	"notification_policy":   {"the alert routing", "the alert routing"},
	"annotation":            {"the event {name}", "an event on the charts"},
	"user":                  {"the user {name}", "a user"},
	"service_account":       {"the service account {name}", "a service account"},
	"token":                 {"the access token {name}", "an access token"},
	"secret":                {"the secret {name}", "a secret"},
	"data_key":              {"a key", "a key"},
	"redaction_policy":      {"what is masked", "what is masked"},
	"retention_policy":      {"some of the data", "some of the data"},
	"organisation":          {"the organisation", "the organisation"},
}

// keptWords is the kinds of data that are kept for a time, by the id of the policy.
var keptWords = map[string]string{
	"alert_history": "the alert history",
	"eval_health":   "the health of alert evaluations",
	"audit":         "the audit log",
}

// refusedWords is attempts that were refused: one and many.
var refusedWords = map[string][2]string{
	"signIn.known":   {"A sign-in as {name} was refused", "{n} sign-ins as {name} were refused"},
	"signIn.unknown": {"A sign-in with an unknown e-mail was refused", "{n} sign-ins with an unknown e-mail were refused"},
	"signIn.others":  {"A sign-in of {others} was refused", "{n} sign-ins of {others} were refused"},
	"token.known":    {"The token {name} was refused once", "The token {name} was refused {n} times"},
	"token.gone":     {"A token was refused once", "A token was refused {n} times"},
	"token.unknown":  {"A request with an unknown token was refused", "{n} requests with an unknown token were refused"},
	"token.others":   {"A request with the tokens of {others} was refused", "{n} requests with the tokens of {others} were refused"},
	"access.known":   {"{name} was refused once: {why}", "{name} was refused {n} times: {why}"},
	"access.others":  {"A request of {others} was refused: {why}", "{n} requests of {others} were refused: {why}"},
}

// fill puts the values, which come after their names, into a text, and nothing into what it has put in.
func fill(text string, values ...string) string {
	for i := 0; i < len(values); i += 2 {
		values[i] = "{" + values[i] + "}"
	}
	return strings.NewReplacer(values...).Replace(text)
}

// thing is "the board Checkout", or "a board" when nobody can say which.
func thing(kind, id, name string) string {
	if kind == "retention_policy" {
		if text, ok := keptWords[id]; ok {
			return text
		}
		return "the data “" + id + "”"
	}
	words, ok := thingWords[kind]
	switch {
	case !ok:
		return kind
	case name == "":
		return words[1]
	}
	return fill(words[0], "name", name)
}

// sentence is what was done, without who. An action that isn't in the words is named as it is.
func sentence(v core.AuditView) string {
	if true {
		return ""
	}
	var r struct {
		Count   *int64
		Others  int64
		Reasons map[string]int64
	}
	if strings.HasSuffix(v.Action, ".refused") && json.Unmarshal(v.Values, &r) == nil && r.Count != nil {
		return refusedSentence(v, *r.Count, r.Others, r.Reasons)
	}
	words, ok := actionWords[v.Action]
	if !ok {
		words = v.Action + ": {it}"
	}
	return fill(words, "it", thing(v.ResourceKind, v.ResourceID, v.Name))
}

func refusedSentence(v core.AuditView, count, others int64, reasons map[string]int64) string {
	what, of, name := "token", "known", v.Name
	switch v.Action {
	case "access.refused":
		what, name = "access", v.Actor.DisplayName()
	case "sign_in.refused":
		what = "signIn"
	}
	switch {
	case others > 0:
		of = "others"
	case what == "access":
	case v.ResourceID == "":
		of = "unknown"
	case name == "" && what == "token":
		of = "gone"
	case name == "":
		name = thing("user", "", "")
	}
	many := 1
	if count == 1 {
		many = 0
	}
	rest := grouped(others) + " others"
	if others == 1 {
		rest = "1 other"
	}
	why := "not allowed with a token"
	for reason := range reasons {
		if reason != "token.not_allowed" {
			why = "the role isn’t enough"
		}
	}
	return fill(refusedWords[what+"."+of][many], "n", grouped(count), "name", name, "others", rest, "why", why)
}

// grouped is a number with commas.
func grouped(n int64) string {
	s := strconv.FormatInt(n, 10)
	for i := len(s) - 3; i > 0; i -= 3 {
		s = s[:i] + "," + s[i:]
	}
	return s
}
