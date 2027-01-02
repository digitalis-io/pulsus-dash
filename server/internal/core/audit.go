package core

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
)

// AuditEvent is one row of audit_events (T11-017). Diff is canonical JSON (an RFC 6902 patch) or nil.
type AuditEvent struct {
	ID                                          uuid.UUID
	At                                          time.Time
	Actor                                       Actor
	Action, ResourceKind, ResourceID, RequestID string
	Diff                                        []byte
	// Subject is the thing's own id, for the kinds whose uid can pass on to another thing: boards, folders, contact points and saved
	// queries. uuid.Nil for every other kind.
	Subject uuid.UUID
	// Version is the version of a board that the change made, 0 if it made none.
	Version int64
}

// AuditChange is what kind of change an action is.
type AuditChange string

// The kinds of change.
const (
	AuditCreate  AuditChange = "create"
	AuditUpdate  AuditChange = "change"
	AuditDelete  AuditChange = "delete"
	AuditRestore AuditChange = "restore"
	AuditAlert   AuditChange = "alert"
	AuditAccess  AuditChange = "access"
	AuditSystem  AuditChange = "system"
)

// AuditAction is an action of the audit log, the kind of resource it is about, and what kind of change it is.
type AuditAction struct {
	Name, Resource string
	Change         AuditChange
}

// AuditActions is every action that the audit log can have, the only list of them. The integration tests fail for an entry whose action
// isn't here (storetest).
var AuditActions = []AuditAction{
	{"board.create", "board", AuditCreate},
	{"board.update", "board", AuditUpdate},
	{"board.move", "board", AuditUpdate},
	{"board.uid.free", "board", AuditUpdate},
	{"board.delete", "board", AuditDelete},
	{"board.restore", "board", AuditRestore},
	{"board.undelete", "board", AuditRestore},
	{"folder.create", "folder", AuditCreate},
	{"folder.rename", "folder", AuditUpdate},
	{"folder.move", "folder", AuditUpdate},
	{"folder.uid.free", "folder", AuditUpdate},
	{"folder.delete", "folder", AuditDelete},
	{"alert_rule.create", "alert_rule", AuditCreate},
	{"alert_rule.import.create", "alert_rule", AuditCreate},
	{"alert_rule.update", "alert_rule", AuditUpdate},
	{"alert_rule.pause", "alert_rule", AuditUpdate},
	{"alert_rule.resume", "alert_rule", AuditUpdate},
	{"alert_rule.pin", "alert_rule", AuditUpdate},
	{"alert_rule.detach", "alert_rule", AuditUpdate},
	{"alert_rule.resync", "alert_rule", AuditUpdate},
	{"alert_rule.import.update", "alert_rule", AuditUpdate},
	{"alert_rule.delete", "alert_rule", AuditDelete},
	{"alert_rule.restore", "alert_rule", AuditRestore},
	{"alert_rule.import.restore", "alert_rule", AuditRestore},
	{"contact_point.create", "contact_point", AuditCreate},
	{"contact_point.update", "contact_point", AuditUpdate},
	{"contact_point.uid.free", "contact_point", AuditUpdate},
	{"contact_point.delete", "contact_point", AuditDelete},
	{"contact_point.restore", "contact_point", AuditRestore},
	{"contact_point.test", "contact_point", AuditAlert},
	{"notification_template.create", "notification_template", AuditCreate},
	{"notification_template.update", "notification_template", AuditUpdate},
	{"notification_template.delete", "notification_template", AuditDelete},
	{"notification_policy.create", "notification_policy", AuditCreate},
	{"notification_policy.update", "notification_policy", AuditUpdate},
	{"notification_policy.import", "notification_policy", AuditUpdate},
	{"redaction_policy.create", "redaction_policy", AuditCreate},
	{"redaction_policy.update", "redaction_policy", AuditUpdate},
	{"retention_policy.update", "retention_policy", AuditUpdate},
	{"retention_policy.converge", "retention_policy", AuditSystem},
	{"saved_query.create", "saved_query", AuditCreate},
	{"saved_query.update", "saved_query", AuditUpdate},
	{"saved_query.delete", "saved_query", AuditDelete},
	{"annotation.create", "annotation", AuditCreate},
	{"annotation.delete", "annotation", AuditDelete},
	{"silence.create", "silence", AuditAlert},
	{"silence.update", "silence", AuditAlert},
	{"silence.extend", "silence", AuditAlert},
	{"silence.end", "silence", AuditAlert},
	{"user.create", "user", AuditCreate},
	{"user.update", "user", AuditUpdate},
	{"user.password_reset", "user", AuditUpdate},
	{"user.password_change", "user", AuditUpdate},
	{"user.unlock", "user", AuditUpdate},
	{"user.boards_share", "user", AuditUpdate},
	{"user.boards_delete", "user", AuditDelete},
	{"service_account.create", "service_account", AuditCreate},
	{"service_account.update", "service_account", AuditUpdate},
	{"token.create", "token", AuditCreate},
	{"token.revoke", "token", AuditDelete},
	{"token.refused", "token", AuditAccess},
	{"secret.create", "secret", AuditCreate},
	{"secret.set", "secret", AuditCreate},
	{"secret.replace", "secret", AuditUpdate},
	{"secret.delete", "secret", AuditDelete},
	{"alert.ack", "alert_instance", AuditAlert},
	{"alert.unack", "alert_instance", AuditAlert},
	{"incident.ack", "incident", AuditAlert},
	{"incident.unack", "incident", AuditAlert},
	{"incident.resolve", "incident", AuditAlert},
	{"session.open", "user", AuditAccess},
	{"session.close", "user", AuditAccess},
	{"sign_in.refused", "user", AuditAccess},
	{"sign_in.on", "organisation", AuditAccess},
	{"sign_in.off", "organisation", AuditAccess},
	{"access.refused", "organisation", AuditAccess},
	{"audit.export", "organisation", AuditAccess},
	{"secret.kek_rewrap", "data_key", AuditSystem},
	{"secret.kek_relabel", "data_key", AuditSystem},
	{"secret.dek_retire", "data_key", AuditSystem},
}

// AuditResource names a thing by its kind and its uid, or its id for a kind without one.
type AuditResource struct{ Kind, ID string }

// AuditFilter says which entries of the audit log to read; what is zero leaves nothing out, and everything else must hold.
type AuditFilter struct {
	Actor, Token, Subject uuid.UUID
	Changes               []AuditChange
	Kinds                 []string // of resource
	// Resource: of a board, folder, contact point or saved query the thing that has the uid now, in whichever area, and not an earlier one.
	Resource         *AuditResource
	From, To, Before time.Time // at >= From, < To, < Before
}

// ErrAuditSlow is a read of the audit log that took too long; a narrower filter may help.
var ErrAuditSlow = errors.New("the audit log took too long to read")

// AuditView is an entry as it is answered. Everybody who may read the log gets the same.
type AuditView struct {
	AuditEvent // Actor with its names; Diff is masked, and there in AuditLog.AuditEntry alone
	Change     AuditChange
	// Name is the thing's name now, "" if it has none or nobody can tell. Exists: it isn't deleted, so that a link leads somewhere; nil for a kind that isn't
	// looked up, or of an old entry that could be about another, of which nobody can say.
	Name   string
	Exists *bool
	// Owner is whose Personal area the thing is in now, nil if it is in none.
	Owner *AuditOwner
	// Withheld: a silence, while the redaction policy that masks it can't be used. Then there is no Name, Facts, Values and Diff, and HasDiff is false.
	Withheld, HasDiff bool
	// Facts is what the version of a board changed, as BoardVersionInfo.Changes. Values is the members of the diff that AuditValues names. Both are JSON or nil.
	Facts, Values []byte
}

// AuditOwner is a person; Name is "" if nobody knows it.
type AuditOwner struct {
	ID   uuid.UUID
	Name string
}

// AuditLog reads the audit log for whoever holds PermAuditRead.
type AuditLog interface {
	// AuditEntries is a page, the newest entry first, and whether there are more. It may be ErrAuditSlow.
	AuditEntries(ctx context.Context, rc *RequestCtx, f AuditFilter, limit int) ([]AuditView, bool, error)
	// AuditEntry is the entry of a time with its diff, or ErrNotFound.
	AuditEntry(ctx context.Context, rc *RequestCtx, at time.Time) (AuditView, error)
	// AuditExport writes the entry audit.export, with the format and the filter, and gives all entries before it that f leaves. Resource is the thing that it means when the first page is read, whatever becomes of it.
	AuditExport(ctx context.Context, rc *RequestCtx, f AuditFilter, format string) (AuditPages, error)
	// AuditCheck follows the chain from the oldest entry, or on from the one that q names, for one part of it, up to the first fault. It may be ErrAuditSlow or ErrAuditAfter.
	AuditCheck(ctx context.Context, rc *RequestCtx, q AuditCheckQuery) (AuditCheck, error)
	// AuditCopy is how the copy of the log at a PulsusDB goes. It may be ErrAuditSlow.
	AuditCopy(ctx context.Context, rc *RequestCtx) (AuditCopy, error)
}

// ErrAuditAfter is a check that should go on after an entry that isn't there.
var ErrAuditAfter = errors.New("there is no entry to go on after")

// AuditStart is what the oldest entry that is left follows on from.
type AuditStart string

// The starts: it is the very first of the log, or follows on from one that isn't kept any more.
const (
	AuditFirst     AuditStart = "first"
	AuditContinues AuditStart = "continues"
)

// AuditFault is why the chain of the audit log is broken.
type AuditFault string

// The faults: an entry isn't as it was written; it doesn't follow on from the one before; the last one isn't the last that was written.
const (
	AuditChanged AuditFault = "changed"
	AuditGap     AuditFault = "gap"
	AuditEnd     AuditFault = "end"
)

// AuditBreak is the first fault. At is the time of the entry where it shows, zero if none is left; After that of the sound one before it, zero if there is none.
type AuditBreak struct {
	Why       AuditFault
	At, After time.Time
}

// AuditCheckQuery is what part to check: after the entry of a time, zero from the oldest on. Expect is a hash that somebody kept, nil for none: which entry has it?
type AuditCheckQuery struct {
	After  time.Time
	Expect []byte
}

// AuditSome is how many entries there are of a kind, and the times of the first MaxAuditSome.
type AuditSome struct {
	Count int
	At    []time.Time
}

// MaxAuditSome is how many entries an AuditSome names.
const MaxAuditSome = 20

// Add counts one more.
func (s *AuditSome) Add(at time.Time) {
	if s.Count++; len(s.At) < MaxAuditSome {
		s.At = append(s.At, at)
	}
}

// AuditCheck is what a part of the audit log is like: From to To are the entries that were looked at without a fault, Checked is how many. Next is the time of the entry after which to go on, zero when
// all is done. Start is there only for a part that begins with the oldest entry. Hash is that of the last of them, hidden ones too, if there is any.
// Of the entries in Unclear, of a release before, nobody can tell whether they are as they were written. Those in Late have a hash as that release wrote it, long after this one began to write. Expected is the
// time of the entry with the hash that was asked for, zero if it isn't in this part.
type AuditCheck struct {
	From, To, Next time.Time
	Checked        int
	Start          AuditStart
	Hash           []byte
	Broken         *AuditBreak
	Unclear, Late  AuditSome
	Expected       time.Time
}

// AuditPages gives the next entries of an export with their diffs, the newest first, with the names of that moment, and whether there are more. It holds
// none of the entries that it gave, and nothing open between two calls.
type AuditPages func(ctx context.Context) ([]AuditView, bool, error)

// AuditValues is what a sentence about an action needs of its diff: these members of it, and no others.
var AuditValues = map[string][]string{
	"user.update":             {"role", "active", "name"},
	"service_account.update":  {"role", "active", "name"},
	"silence.create":          {"until", "minutes"},
	"silence.update":          {"until", "minutes"},
	"silence.extend":          {"until", "minutes"},
	"silence.end":             {"until", "minutes"},
	"session.close":           {"everywhere"},
	"retention_policy.update": {"from", "to"},
	"sign_in.refused":         auditRefused,
	"token.refused":           auditRefused,
	"access.refused":          auditRefused,
	"audit.export":            {"format", "filter"},
}

var auditRefused = []string{"count", "from", "to", "reasons", "addresses", "moreAddresses", "others"}

// ChangeOf is the kind of change of an action; one that isn't in the list is AuditSystem.
func ChangeOf(action string) AuditChange {
	for _, a := range AuditActions {
		if a.Name == action {
			return a.Change
		}
	}
	return AuditSystem
}

// AuditKindHasSubject reports whether entries of the kind carry the thing's own id, since its uid can pass on.
func AuditKindHasSubject(kind string) bool {
	switch kind {
	case "board", "folder", "contact_point", "saved_query":
		return true
	}
	return false
}

// Actions is the actions that Changes and Kinds leave, and false if the two leave everything, as all kinds of change together do.
func (f AuditFilter) Actions() ([]string, bool) {
	if len(f.Changes) == 0 && len(f.Kinds) == 0 {
		return nil, false
	}
	out, left := []string{}, 0
	for _, a := range AuditActions {
		if (len(f.Changes) == 0 || slices.Contains(f.Changes, a.Change)) && (len(f.Kinds) == 0 || slices.Contains(f.Kinds, a.Resource)) {
			out = append(out, a.Name)
		} else {
			left++
		}
	}
	return out, left > 0
}

// EmailPattern matches an e-mail address anywhere in a text (#572's pattern), and MaskedEmail is what stands in its place. redact goes by
// the same two.
const (
	EmailPattern = `[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`
	MaskedEmail  = "[redacted-email]"
)

// MaskedHash stands for a hash that an address or an account is part of: whoever guesses that could confirm it.
const MaskedHash = "[redacted-hash]"

var emailPattern = regexp.MustCompile(EmailPattern)

// MaskEmails puts MaskedEmail for what EmailPattern finds in a text.
func MaskEmails(s string) string { return emailPattern.ReplaceAllLiteralString(s, MaskedEmail) }

// MaskAuditDiff puts MaskedEmail for the e-mail addresses of an entry's diff: of a contact point for every string in the places that hold
// one, whatever it looks like, and for the hashes of them (maskAt), and in every kind for what EmailPattern finds. Numbers stay as they are written. What is masked
// already stays as it is.
func MaskAuditDiff(resourceKind string, diff []byte) ([]byte, error) {
	places := resourceKind == "contact_point"
	if len(diff) == 0 || !places && !bytes.ContainsRune(diff, '@') && !bytes.Contains(diff, []byte(`\u0040`)) {
		return diff, nil
	}
	dec := json.NewDecoder(bytes.NewReader(diff))
	dec.UseNumber()
	var doc any
	if err := dec.Decode(&doc); err != nil {
		return nil, fmt.Errorf("audit: mask diff: %w", err)
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return nil, errors.New("audit: mask diff: more than one JSON value")
	}
	if ops, ok := doc.([]any); ok {
		for i, op := range ops {
			ops[i] = maskOp(op, places)
		}
	} else {
		doc = maskValue(doc, nil, places)
	}
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(doc); err != nil {
		return nil, fmt.Errorf("audit: mask diff: %w", err)
	}
	return bytes.TrimSuffix(out.Bytes(), []byte("\n")), nil
}

// maskOp masks an operation of a patch: its value stands at its path.
func maskOp(op any, places bool) any {
	m, ok := op.(map[string]any)
	if !ok {
		return maskValue(op, nil, places)
	}
	path, _ := m["path"].(string)
	value, ok := m["value"]
	delete(m, "value")
	out := maskValue(m, nil, false).(map[string]any) //nolint:forcetypeassert // a map stays one
	if ok {
		var at []string
		if path != "" {
			at = strings.Split(path, "/")[1:]
		}
		out["value"] = maskValue(value, at, places)
	}
	return out
}

// maskValue masks a value that stands at a place in the document.
func maskValue(v any, at []string, places bool) any {
	switch x := v.(type) {
	case string:
		if places {
			if mask := maskAt(at); mask != "" {
				return mask
			}
		}
		return MaskEmails(x)
	case []any:
		for i, e := range x {
			x[i] = maskValue(e, append(slices.Clip(at), "-"), places)
		}
	case map[string]any:
		out := make(map[string]any, len(x))
		for _, k := range slices.Sorted(maps.Keys(x)) {
			name := MaskEmails(k)
			if name != k { // two names must not become one
				masked := name
				for n := 2; ; n++ {
					if _, taken := out[name]; !taken {
						break
					}
					name = masked + " " + strconv.Itoa(n)
				}
			}
			out[name] = maskValue(x[k], append(slices.Clip(at), k), places)
		}
		return out
	}
	return v
}

// maskAt is what stands for a string at a place in a contact point, "" if the place holds no address. At or below one of the settings that hold
// an address or an account, those of e-mail (from, to, cc, auth.username) and of Jira (email), it is MaskedEmail; for what a secret is bound
// to, MaskedHash: a hash over the account (auth.relay of e-mail, binding of Jira). The binding of a webhook, over its token's URL and
// certificates, goes with them, since the place alone doesn't tell the kind.
func maskAt(at []string) string {
	if len(at) < 4 || at[0] != "integrations" || at[2] != "settings" {
		return ""
	}
	for _, k := range at[3:] {
		switch k {
		case "to", "cc", "from", "email", "username":
			return MaskedEmail
		case "relay", "binding":
			return MaskedHash
		}
	}
	return ""
}
