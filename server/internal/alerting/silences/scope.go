package silences

import (
	"encoding/hex"
	"errors"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The limits of a scope.
const (
	MaxConditions = 20
	MaxValues     = 100 // of one condition
	MaxEntries    = 200 // of every other part
)

// Op compares an alert's label with a condition's values.
type Op string

// The operators. A label that an alert lacks, or has empty, satisfies none of them.
const (
	OpIs         Op = "is"
	OpIsNot      Op = "isNot"
	OpStartsWith Op = "startsWith"
)

// Scope is what a silence matches. An alert satisfies every part that is given; in a part any entry will do, but every
// condition must hold.
type Scope struct {
	Everything bool        `json:"everything,omitempty"`
	Alerts     []AlertRef  `json:"alerts,omitempty"`
	Rules      []string    `json:"rules,omitempty"`
	Folders    []string    `json:"folders,omitempty"`
	Boards     []string    `json:"boards,omitempty"`
	Conditions []Condition `json:"conditions,omitempty"`
}

// AlertRef names one alert: its rule's uid and its instance, the labels hash in hex.
type AlertRef struct {
	Rule     string `json:"rule"`
	Instance string `json:"instance"`
}

// Condition compares one label. No label name has a meaning of its own.
type Condition struct {
	Label  string   `json:"label"`
	Op     Op       `json:"op"`
	Values []string `json:"values"`
}

// Key is an alert as the dispatcher names it: rule id ‖ labels hash.
type Key [24]byte

// AlertKey is the key of the rule's alert with the labels hash.
func AlertKey(rule uuid.UUID, hash [8]byte) Key {
	var k Key
	copy(k[:16], rule[:])
	copy(k[16:], hash[:])
	return k
}

// Alert is what a scope is compared with. FolderPath is the rule's folder and those above it, as folders.path has them
// ("/" is the root); Boards are the boards that the rule is linked to; Labels are its routing labels, never masked ones.
type Alert struct {
	Key        Key
	RuleUID    string
	FolderPath string
	Boards     []string
	Labels     map[string]string
}

var scopeShape = &redact.Shape{Keys: map[string]*redact.Shape{
	"everything": nil,
	"alerts":     {Array: true, Elem: &redact.Shape{Keys: map[string]*redact.Shape{"rule": nil, "instance": nil}}},
	"rules":      {Array: true},
	"folders":    {Array: true},
	"boards":     {Array: true},
	"conditions": {Array: true, Elem: &redact.Shape{Keys: map[string]*redact.Shape{"label": nil, "op": nil, "values": {Array: true}}}},
}}

// ParseScope reads a scope as it is sent, and as it is stored. A scope without a part is refused, and so is a part without
// an entry: neither is ever read as "all".
func ParseScope(raw []byte) (Scope, error) {
	var s Scope
	if err := decode(raw, scopeShape, &s); err != nil {
		return Scope{}, err
	}
	parts := []struct {
		name  string
		n, at int  // its entries, and the most there may be
		given bool // false: absent
	}{
		{"alerts", len(s.Alerts), MaxEntries, s.Alerts != nil}, {"rules", len(s.Rules), MaxEntries, s.Rules != nil},
		{"folders", len(s.Folders), MaxEntries, s.Folders != nil}, {"boards", len(s.Boards), MaxEntries, s.Boards != nil},
		{"conditions", len(s.Conditions), MaxConditions, s.Conditions != nil},
	}
	any := s.Everything
	for _, p := range parts {
		if !p.given {
			continue
		}
		switch {
		case s.Everything:
			return Scope{}, refuse(CodeSchema, "/"+p.name)
		case p.n == 0:
			return Scope{}, refuse(CodeEmpty, "/"+p.name)
		case p.n > p.at:
			return Scope{}, refuse(CodeSchema, "/"+p.name)
		}
		any = true
	}
	if !any {
		return Scope{}, refuse(CodeEmpty, "")
	}
	for name, uids := range map[string][]string{"rules": s.Rules, "folders": s.Folders, "boards": s.Boards} {
		if i := slices.Index(uids, ""); i >= 0 {
			return Scope{}, refuse(CodeSchema, "/"+name+"/"+strconv.Itoa(i))
		}
	}
	for i, a := range s.Alerts {
		if _, ok := a.hash(); !ok || a.Rule == "" {
			return Scope{}, refuse(CodeSchema, "/alerts/"+strconv.Itoa(i))
		}
	}
	for i, c := range s.Conditions {
		p := "/conditions/" + strconv.Itoa(i)
		switch {
		case c.Label == "":
			return Scope{}, refuse(CodeSchema, p+"/label")
		case c.Op != OpIs && c.Op != OpIsNot && c.Op != OpStartsWith:
			return Scope{}, refuse(CodeSchema, p+"/op")
		case len(c.Values) == 0:
			return Scope{}, refuse(CodeEmpty, p+"/values")
		case len(c.Values) > MaxValues || slices.Contains(c.Values, ""):
			return Scope{}, refuse(CodeSchema, p+"/values")
		}
	}
	return s, nil
}

// hash is the labels hash that the instance names.
func (a AlertRef) hash() (h [8]byte, ok bool) {
	b, err := hex.DecodeString(a.Instance)
	if err != nil || len(b) != len(h) || a.Instance != strings.ToLower(a.Instance) {
		return h, false
	}
	copy(h[:], b)
	return h, true
}

// CheckMasked refuses a condition on a label that masking changes: its name, a value that an alert has now, or a value
// of the condition. Otherwise the count of a preview would tell, letter by letter, what the mask hides. alerts are the
// labels of the live alerts. Such an alert is silenced by naming it.
//
// It refuses a mask as a label or a value too, whether or not an alert has the label: it was shown in place of the real one,
// and "isNot" the mask would cover the very alerts that the real value leaves out.
func (s Scope) CheckMasked(alerts []map[string]string, p redact.Policy) error {
	for i, c := range s.Conditions {
		check := func(key, v string) error {
			out, err := p.Apply(key, v)
			if err != nil {
				return err
			}
			if out != v {
				return refuse(CodeMasked, "/conditions/"+strconv.Itoa(i)+"/label")
			}
			return nil
		}
		if err := check("", c.Label); err != nil {
			return err
		}
		if err := check(c.Label, ""); err != nil { // the policy hides whatever the label has
			return err
		}
		if redact.HasMask(c.Label) {
			return refuse(CodeMasked, "/conditions/"+strconv.Itoa(i)+"/label")
		}
		for n, v := range c.Values {
			if redact.HasMask(v) {
				return refuse(CodeMasked, "/conditions/"+strconv.Itoa(i)+"/values/"+strconv.Itoa(n))
			}
			if err := check(c.Label, v); err != nil {
				return err
			}
		}
		seen := map[string]bool{}
		for _, labels := range alerts {
			v, ok := labels[c.Label]
			if !ok || seen[v] {
				continue
			}
			seen[v] = true
			if err := check(c.Label, v); err != nil {
				return err
			}
		}
	}
	return nil
}

// Masked is the scope with its conditions as people may see them: each label and value masked by the policy. Its alerts stay as they are.
func (s Scope) Masked(p redact.Policy) (Scope, error) {
	conditions := s.Conditions
	s.Conditions = nil
	for _, c := range conditions {
		label, err := p.Apply("", c.Label)
		if err != nil {
			return Scope{}, err
		}
		values := make([]string, len(c.Values))
		for i, v := range c.Values {
			if values[i], err = p.Apply(c.Label, v); err != nil {
				return Scope{}, err
			}
		}
		s.Conditions = append(s.Conditions, Condition{Label: label, Op: c.Op, Values: values})
	}
	return s, nil
}

// Matcher is a scope made ready for many alerts.
type Matcher struct {
	scope                  Scope
	keys                   map[Key]bool
	rules, folders, boards map[string]bool
}

func set(ss []string) map[string]bool {
	out := make(map[string]bool, len(ss))
	for _, s := range ss {
		out[s] = true
	}
	return out
}

// Matcher compiles the scope; keys are what its alerts stand for, resolved when the silence was saved.
func (s Scope) Matcher(keys []Key) Matcher {
	m := Matcher{scope: s, keys: make(map[Key]bool, len(keys)), rules: set(s.Rules), folders: set(s.Folders), boards: set(s.Boards)}
	for _, k := range keys {
		m.keys[k] = true
	}
	return m
}

// NeedsPlaces is whether the scope asks for the rule's folder or boards.
func (m Matcher) NeedsPlaces() bool { return len(m.folders) > 0 || len(m.boards) > 0 }

// Match is whether the scope covers a. In doubt it doesn't, and the alert is sent.
func (m Matcher) Match(a Alert) bool {
	return m.match(a, func() bool { return m.keys[a.Key] }, func(c Condition) bool { return c.holds(a.Labels) })
}

// match is Match with the answers for the alerts that the scope names and for its conditions (nil: they aren't asked).
func (m Matcher) match(a Alert, named func() bool, holds func(Condition) bool) bool {
	s := m.scope
	if s.Everything {
		return true
	}
	given := false
	if len(s.Alerts) > 0 {
		if given = true; !named() {
			return false
		}
	}
	if len(s.Rules) > 0 {
		if given = true; !m.rules[a.RuleUID] {
			return false
		}
	}
	if len(s.Folders) > 0 {
		if given = true; !m.inFolder(a.FolderPath) {
			return false
		}
	}
	if len(s.Boards) > 0 {
		if given = true; !slices.ContainsFunc(a.Boards, func(b string) bool { return m.boards[b] }) {
			return false
		}
	}
	for _, c := range s.Conditions {
		if given = true; holds != nil && !holds(c) {
			return false
		}
	}
	return given
}

// inFolder is whether path is one of the folders or below it. Every rule is below the root, which no path names.
func (m Matcher) inFolder(path string) bool {
	if m.folders[core.RootFolder] {
		return true
	}
	for uid := range strings.SplitSeq(path, "/") {
		if uid != "" && m.folders[uid] {
			return true
		}
	}
	return false
}

func (c Condition) holds(labels map[string]string) bool {
	v := labels[c.Label]
	if v == "" {
		return false
	}
	switch c.Op {
	case OpIs:
		return slices.Contains(c.Values, v)
	case OpIsNot:
		return !slices.Contains(c.Values, v)
	case OpStartsWith:
		return slices.ContainsFunc(c.Values, func(p string) bool { return strings.HasPrefix(v, p) })
	}
	return false
}

// Active is a silence with a window now, which ends at End. Since is when it began to hold as it is now.
type Active struct {
	ID         uuid.UUID
	UID        string
	Etag       int64
	Reason     string
	By         core.Actor
	End, Since time.Time
	Matcher
}

// Unreadable is a stored silence that this release can't read: it mutes nothing.
type Unreadable struct {
	ID   uuid.UUID
	UID  string
	Etag int64
	Err  error
}

var errKeys = errors.New("silences: the stored alert keys don't fit the scope")

// Load reads the active silences row by row. One that can't be read is left out and reported, and never stops the others.
func Load(rows []store.ActiveSilence) (active []Active, bad []Unreadable) {
	return new(Cache).Load(rows)
}

// Cache keeps the silences of an organisation as they were read last, by id and version, so that a silence is read once and not at
// each decision. The zero value is ready. It is not for use by several goroutines.
type Cache struct{ read map[uuid.UUID]cached }

type cached struct {
	Active
	err error
}

// Load is the package's Load. What isn't among rows is forgotten.
func (c *Cache) Load(rows []store.ActiveSilence) (active []Active, bad []Unreadable) {
	read := make(map[uuid.UUID]cached, len(rows))
	for _, r := range rows {
		e, ok := c.read[r.ID]
		if !ok || e.Etag != r.Etag {
			e.Active, e.err = load(r)
			e.Etag = r.Etag
		}
		read[r.ID] = e
		if e.err != nil {
			bad = append(bad, Unreadable{ID: r.ID, UID: r.UID, Etag: r.Etag, Err: e.err})
			continue
		}
		a := e.Active
		a.End, a.Since = r.End, r.Since
		active = append(active, a)
	}
	c.read = read
	return active, bad
}

func load(r store.ActiveSilence) (Active, error) {
	s, err := ParseScope(r.Scope)
	if err != nil {
		return Active{}, err
	}
	if _, err := ParseSchedule(r.Schedule); err != nil {
		return Active{}, err
	}
	if (len(s.Alerts) > 0) != (len(r.AlertKeys) > 0) {
		return Active{}, errKeys
	}
	keys := make([]Key, 0, len(r.AlertKeys))
	for _, b := range r.AlertKeys {
		var k Key
		if len(b) != len(k) {
			return Active{}, errKeys
		}
		copy(k[:], b)
		keys = append(keys, k)
	}
	return Active{ID: r.ID, UID: r.UID, Etag: r.Etag, Reason: r.Reason, By: r.By, End: r.End, Since: r.Since, Matcher: s.Matcher(keys)}, nil
}

// Covering is the silence that mutes a: of those that match, the one whose window ends last, then the lowest uid.
func Covering(active []Active, a Alert) (Active, bool) {
	var best Active
	found := false
	for _, s := range active {
		if s.Match(a) && (!found || s.End.After(best.End) || (s.End.Equal(best.End) && s.UID < best.UID)) {
			best, found = s, true
		}
	}
	return best, found
}
