package auditlog

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strconv"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// copied is a line of the copy, as docs/operations/audit-copy.md has it. It is a struct of its own, so that nothing gets into the copy that isn't named here; what is empty is left out. Whoever
// reads the raw line has what matters first.
type copied struct {
	At           string           `json:"at"`
	Who          string           `json:"who,omitempty"`
	Text         string           `json:"text"`
	Owner        string           `json:"owner,omitempty"`
	Action       string           `json:"action"`
	Change       core.AuditChange `json:"change"`
	WhoKind      core.ActorKind   `json:"who_kind"`
	WhoID        string           `json:"who_id,omitempty"`
	Token        string           `json:"token,omitempty"`
	TokenID      string           `json:"token_id,omitempty"`
	Address      string           `json:"address,omitempty"`
	Kind         string           `json:"kind,omitempty"`
	Name         string           `json:"name,omitempty"`
	Resource     string           `json:"resource,omitempty"`
	Subject      string           `json:"subject,omitempty"`
	Version      int64            `json:"version,omitempty"`
	Values       json.RawMessage  `json:"values,omitempty"`
	Count        json.Number      `json:"count,omitempty"` // that of Values again, where a rule can add it up
	Facts        json.RawMessage  `json:"facts,omitempty"`
	FactsLeftOut bool             `json:"facts_left_out,omitempty"`
	HasDiff      bool             `json:"has_diff,omitempty"`
	RequestID    string           `json:"request_id,omitempty"`
	ID           string           `json:"id"`
	Org          string           `json:"org"`
	Hash         string           `json:"hash"`
}

// Of the facts of a board so many at most, and none that take more bytes.
const (
	copyFacts     = 50
	copyFactBytes = 4 << 10
)

// entryID is an entry's id, as in the API.
func entryID(at time.Time) string { return strconv.FormatInt(at.UnixMicro(), 10) }

// copyTime is the time of an entry, with all that is stored of it.
const copyTime = "2006-01-02T15:04:05.000000Z"

// copyLine is the line of an entry with its stored hash.
func copyLine(v core.AuditView, org core.OrgID, hash []byte) (string, error) {
	id := func(u uuid.UUID) string {
		if u == uuid.Nil {
			return ""
		}
		return u.String()
	}
	l := copied{ID: entryID(v.At), At: v.At.UTC().Format(copyTime), Org: org.String(), Action: v.Action, Change: v.Change, Text: sentence(v), Who: v.Actor.Name, WhoKind: v.Actor.Kind, WhoID: id(v.Actor.ID),
		Token: v.Actor.TokenName, TokenID: id(v.Actor.Token), Kind: v.ResourceKind, Name: v.Name, Resource: v.ResourceID, Subject: id(v.Subject), Version: v.Version, Values: v.Values, HasDiff: v.HasDiff,
		RequestID: v.RequestID, Hash: hex.EncodeToString(hash)}
	if l.Who == "" && (v.Actor.Kind == core.ActorLocal || v.Actor.Kind == core.ActorSystem) {
		l.Who = v.Actor.DisplayName()
	}
	if v.Actor.Address.IsValid() {
		l.Address = v.Actor.Address.String()
	}
	if v.Owner != nil {
		l.Owner = v.Owner.Name
	}
	if v.Values != nil {
		var some struct{ Count json.Number }
		if err := json.Unmarshal(v.Values, &some); err != nil {
			return "", fmt.Errorf("auditlog: values of %s: %w", v.Action, err)
		}
		l.Count = some.Count
	}
	if v.Facts != nil {
		var facts struct {
			Items []json.RawMessage `json:"items"`
			More  int               `json:"more"`
		}
		if err := json.Unmarshal(v.Facts, &facts); err != nil {
			return "", fmt.Errorf("auditlog: facts of %s: %w", v.Action, err)
		}
		if more := len(facts.Items) - copyFacts; more > 0 {
			facts.Items, facts.More = facts.Items[:copyFacts], facts.More+more
		}
		raw, err := json.Marshal(facts)
		if err != nil {
			return "", fmt.Errorf("auditlog: facts of %s: %w", v.Action, err)
		}
		if l.Facts = raw; len(raw) > copyFactBytes {
			l.Facts, l.FactsLeftOut = nil, true
		}
	}
	// The page masks no names; here every text is masked. Each by itself, so that the order stays.
	for _, text := range []*string{&l.Text, &l.Action, &l.Who, &l.Token, &l.Kind, &l.Name, &l.Resource, &l.Owner, &l.RequestID} {
		*text = core.MaskEmails(*text)
	}
	for _, raw := range []*json.RawMessage{&l.Values, &l.Facts} {
		masked, err := core.MaskAuditDiff("", *raw)
		if err != nil {
			return "", fmt.Errorf("auditlog: line of %s: %w", v.Action, err)
		}
		*raw = masked
	}
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(l); err != nil {
		return "", fmt.Errorf("auditlog: line of %s: %w", v.Action, err)
	}
	return string(bytes.TrimSuffix(out.Bytes(), []byte("\n"))), nil
}
