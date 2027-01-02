package auditlog

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/telemetry"
)

// copied is a line, as docs/operations/audit-lines.md has it. It is a struct of its own, so that nothing gets into a line that isn't named here; what is empty is left out. Whoever reads the raw line has
// what matters first. Time, Level and Msg are those of the server's other lines, and no other line has lineMark for Msg.
type copied struct {
	Time      string           `json:"time"`
	Who       string           `json:"who,omitempty"`
	Text      string           `json:"text"`
	Owner     string           `json:"owner,omitempty"`
	Level     string           `json:"level"`
	Msg       string           `json:"msg"`
	Action    string           `json:"action"`
	Change    core.AuditChange `json:"change"`
	WhoKind   core.ActorKind   `json:"who_kind"`
	WhoID     string           `json:"who_id,omitempty"`
	Token     string           `json:"token,omitempty"`
	TokenID   string           `json:"token_id,omitempty"`
	Address   string           `json:"address,omitempty"`
	Kind      string           `json:"kind,omitempty"`
	Name      string           `json:"name,omitempty"`
	Resource  string           `json:"resource,omitempty"`
	Subject   string           `json:"subject,omitempty"`
	Version   int64            `json:"version,omitempty"`
	Values    json.RawMessage  `json:"values,omitempty"`
	Count     json.Number      `json:"count,omitempty"` // that of Values again, where a rule can add it up
	Facts     json.RawMessage  `json:"facts,omitempty"`
	LeftOut   bool             `json:"left_out,omitempty"` // Values or Facts are, or a text is cut, as the line would be too long
	Withheld  bool             `json:"withheld,omitempty"` // something of it can't be masked, and isn't there
	HasDiff   bool             `json:"has_diff,omitempty"`
	RequestID string           `json:"request_id,omitempty"`
	ID        string           `json:"id"`
	Org       string           `json:"org"`
	Hash      string           `json:"hash"`
}

// Of the facts of a board so many at most, and none that take more bytes.
const (
	copyFacts     = 50
	copyFactBytes = 4 << 10
)

// lineMark tells a line of the audit log from the server's others.
const lineMark = "audit"

// lineMost is how long a line may be: container runtimes cut one of a stream after 16 KB, and journald after 48 KB.
const lineMost = 15 << 10

// entryID is an entry's id, as in the API.
func entryID(at time.Time) string { return strconv.FormatInt(at.UnixMicro(), 10) }

// copyTime is the time of an entry, with all that is stored of it.
const copyTime = "2006-01-02T15:04:05.000000Z"

// copyLine is the line of an entry with its stored hash and a line break: JSON, or logfmt if text is set.
func copyLine(v core.AuditView, org core.OrgID, hash []byte, text bool) ([]byte, error) {
	id := func(u uuid.UUID) string {
		if u == uuid.Nil {
			return ""
		}
		return u.String()
	}
	l := copied{ID: entryID(v.At), Level: slog.LevelInfo.String(), Msg: lineMark, Withheld: v.Withheld, Time: v.At.UTC().Format(copyTime), Org: org.String(), Action: v.Action, Change: v.Change, Text: sentence(v), Who: v.Actor.Name, WhoKind: v.Actor.Kind, WhoID: id(v.Actor.ID),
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
		if json.Unmarshal(v.Values, &some) == nil {
			l.Count = some.Count
		}
	}
	if v.Facts != nil {
		var facts struct {
			Items []json.RawMessage `json:"items"`
			More  int               `json:"more"`
		}
		if err := json.Unmarshal(v.Facts, &facts); err != nil {
			return nil, fmt.Errorf("auditlog: facts of %s: %w", v.Action, err)
		}
		if more := len(facts.Items) - copyFacts; more > 0 {
			facts.Items, facts.More = facts.Items[:copyFacts], facts.More+more
		}
		raw, err := json.Marshal(facts)
		if err != nil {
			return nil, fmt.Errorf("auditlog: facts of %s: %w", v.Action, err)
		}
		if l.Facts = raw; len(raw) > copyFactBytes {
			l.Facts, l.LeftOut = nil, true
		}
	}
	// The page masks no names; here every text is masked, and loses what the server's log takes out of any line. Each by itself, so that the order stays.
	texts := []*string{&l.Text, &l.Action, &l.Who, &l.Token, &l.Kind, &l.Name, &l.Resource, &l.Owner, &l.RequestID}
	for _, t := range texts {
		*t = core.MaskEmails(telemetry.ScrubText(*t))
	}
	for _, raw := range []*json.RawMessage{&l.Values, &l.Facts} {
		masked, err := core.MaskAuditDiff("", scrubStrings(*raw))
		if err != nil {
			return nil, fmt.Errorf("auditlog: line of %s: %w", v.Action, err)
		}
		*raw = masked
	}
	line, err := l.encode(text)
	for step := 0; err == nil && len(line) > lineMost; step++ {
		switch l.LeftOut = true; step {
		case 0:
			l.Facts = nil
		case 1:
			l.Values = nil
		default:
			for _, t := range texts {
				if most := 4096 >> step; len(*t) > most {
					*t = strings.ToValidUTF8((*t)[:most], "") + "…"
				}
			}
		}
		line, err = l.encode(text)
	}
	if err != nil {
		return nil, fmt.Errorf("auditlog: line of %s: %w", v.Action, err)
	}
	return line, nil
}

// jsonString finds the strings of a JSON text.
var jsonString = regexp.MustCompile(`"(?:[^"\\]|\\.)*"`)

// scrubStrings is a JSON text whose strings went through telemetry.ScrubText, each by itself.
func scrubStrings(raw json.RawMessage) json.RawMessage {
	return jsonString.ReplaceAllFunc(raw, func(quoted []byte) []byte {
		var s string
		if json.Unmarshal(quoted, &s) != nil {
			return quoted
		}
		clean := telemetry.ScrubText(s)
		if clean == s {
			return quoted
		}
		out, err := json.Marshal(clean)
		if err != nil {
			return []byte(`""`)
		}
		return out
	})
}

func (l copied) encode(text bool) ([]byte, error) {
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(l); err != nil || !text {
		return out.Bytes(), err
	}
	// The same fields in the same order, as the server's logger writes them. It would put its own time, level and message first: those are dropped.
	var rec slog.Record
	dec := json.NewDecoder(&out)
	_, err := dec.Token()
	for err == nil && dec.More() {
		var name json.Token
		var raw json.RawMessage
		if name, err = dec.Token(); err == nil {
			err = dec.Decode(&raw)
		}
		value := string(raw)
		if strings.HasPrefix(value, `"`) {
			err = errors.Join(err, json.Unmarshal(raw, &value))
		}
		rec.AddAttrs(slog.String(fmt.Sprint(name), value))
	}
	if err != nil {
		return nil, err
	}
	var line bytes.Buffer
	err = slog.NewTextHandler(&line, &slog.HandlerOptions{ReplaceAttr: func(_ []string, a slog.Attr) slog.Attr {
		if a.Key == slog.LevelKey && a.Value.Kind() != slog.KindString || a.Key == slog.MessageKey && a.Value.String() == "" {
			return slog.Attr{}
		}
		return a
	}}).Handle(context.Background(), rec)
	return line.Bytes(), err
}
