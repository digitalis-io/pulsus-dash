package redact

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// View is an organisation's policy as the API shows it: the canonical document and its version
// (0, with no author, without a row).
type View struct {
	Doc       Doc
	Version   int64
	UpdatedAt *time.Time
	UpdatedBy *core.Actor
}

// SaveResult is a save's outcome; Changed is false when the document equals the stored one.
type SaveResult struct {
	View    View
	Changed bool
}

// ConflictError is a save whose If-Match is not the stored version; Current is the stored policy.
type ConflictError struct{ Current View }

func (e *ConflictError) Error() string { return "redaction policy changed since it was read" }

// KV is one key and value of a test run.
type KV struct{ Key, Value string }

// Service reads, saves and tests organisation policies (§3.7).
type Service struct {
	db     *store.Db
	logger *slog.Logger
	now    func() time.Time
}

// NewService returns the policy service over db.
func NewService(db *store.Db, logger *slog.Logger) *Service {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	return &Service{db: db, logger: logger, now: time.Now}
}

// view is the View of a stored row. A stored document this server cannot parse (a newer schema
// or a hand edit) is shown as decoded, without the strict checks, so an admin can read its
// version and replace it.
func view(r store.RedactionPolicyRow) View {
	d, err := ParseStored(r.Doc)
	if err != nil {
		d = lenientDoc(r.Doc)
	}
	at, by := r.UpdatedAt.UTC(), r.UpdatedBy
	return View{Doc: d.canonicalized(), Version: r.Version, UpdatedAt: &at, UpdatedBy: &by}
}

// policyRow is the stored row with its author's name.
func policyRow(ctx context.Context, tx *store.OrgTx, forUpdate bool) (store.RedactionPolicyRow, bool, error) {
	r, found, err := tx.RedactionPolicy(ctx, forUpdate)
	if err != nil || !found {
		return r, found, err
	}
	return r, true, tx.NameActors(ctx, &r.UpdatedBy)
}

func defaultView() View { return View{Doc: DefaultDoc()} }

// Get returns the organisation's policy: the stored one, or the default document at version 0.
func (s *Service) Get(ctx context.Context, rc *core.RequestCtx) (View, error) {
	var v View
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		r, found, err := policyRow(ctx, tx, false)
		if err != nil {
			return err
		}
		v = defaultView()
		if found {
			v = view(r)
		}
		return nil
	})
	if err != nil {
		return View{}, fmt.Errorf("redact: get policy: %w", err)
	}
	return v, nil
}

// current reads the stored policy for a conflict answer.
func current(ctx context.Context, tx *store.OrgTx) (View, error) {
	r, found, err := policyRow(ctx, tx, false)
	if err != nil || !found {
		return defaultView(), err
	}
	return view(r), nil
}

// Save stores raw as the organisation's policy (§3.7). raw passes Parse and Validate first (a
// *ValidationError). Then, in one transaction with the row locked: ifMatch other than the stored
// version (0 = no row) is a *ConflictError; a document canonically equal to the stored one
// writes nothing (Changed false); otherwise version 1 is inserted or the next version written,
// with a redaction_policy.create or .update audit event (T11-017) whose diff names the changes.
func (s *Service) Save(ctx context.Context, rc *core.RequestCtx, ifMatch int64, raw []byte) (SaveResult, error) {
	d, err := Parse(raw)
	if err == nil {
		err = d.Validate()
	}
	if err != nil {
		return SaveResult{}, err
	}
	canon := d.Canonical()
	var res SaveResult
	err = s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		r, found, err := policyRow(ctx, tx, true)
		if err != nil {
			return err
		}
		var prev int64
		old := DefaultDoc()
		usable := true // the stored document passes Parse and Validate
		if found {
			prev = r.Version
			old = view(r).Doc
			strict, err := ParseStored(r.Doc)
			usable = err == nil && strict.Validate() == nil
		}
		if ifMatch != prev {
			cur := defaultView()
			if found {
				cur = view(r)
			}
			return &ConflictError{Current: cur}
		}
		// Only a usable stored document can be "unchanged": a PUT repairing an unusable one (its
		// lenient view may equal the request) writes a new version.
		if found && usable && string(old.Canonical()) == string(canon) {
			res = SaveResult{View: view(r)}
			return nil
		}
		row := store.RedactionPolicyRow{Version: prev + 1, SchemaVersion: SchemaVersion, Doc: canon, UpdatedAt: s.now().UTC(), UpdatedBy: rc.Actor}
		action := "redaction_policy.update"
		if !found {
			action = "redaction_policy.create"
			ok, err := tx.InsertRedactionPolicy(ctx, row)
			if err != nil {
				return err
			}
			if !ok {
				return conflict(ctx, tx)
			}
		} else {
			n, err := tx.UpdateRedactionPolicy(ctx, prev, row)
			if err != nil {
				return err
			}
			if n == 0 {
				return conflict(ctx, tx)
			}
		}
		diff, err := auditDiff(prev, row.Version, old, d)
		if err != nil {
			return err
		}
		id, err := core.NewID()
		if err != nil {
			return fmt.Errorf("redact: new audit id: %w", err)
		}
		if _, err := tx.AppendAudit(ctx, core.AuditEvent{ID: id, At: row.UpdatedAt, Actor: rc.Actor, Action: action,
			ResourceKind: "redaction_policy", ResourceID: rc.Org.String(), RequestID: rc.RequestID, Diff: diff}); err != nil {
			return err
		}
		res = SaveResult{View: view(row), Changed: true}
		return nil
	})
	var ce *ConflictError
	switch {
	case errors.As(err, &ce):
		return SaveResult{}, err
	case err != nil:
		return SaveResult{}, fmt.Errorf("redact: save policy: %w", err)
	}
	if res.Changed {
		s.logger.InfoContext(ctx, "redaction_policy_saved", "org", rc.Org.String(), "version", res.View.Version, "request_id", rc.RequestID)
	}
	return res, nil
}

// conflict is the ConflictError of a write that lost a race: the row committed meanwhile.
func conflict(ctx context.Context, tx *store.OrgTx) error {
	cur, err := current(ctx, tx)
	if err != nil {
		return err
	}
	return &ConflictError{Current: cur}
}

// The audit diff (§3.7): names only, never patterns' matches or values. Reordered lists the kept
// rules whose position among the kept rules changed, since order picks the mask at a shared start.
type (
	diffSet struct {
		Added   []string `json:"added"`
		Removed []string `json:"removed"`
	}
	diffRules struct {
		Added     []string `json:"added"`
		Removed   []string `json:"removed"`
		Changed   []string `json:"changed"`
		Reordered []string `json:"reordered"`
	}
	auditDiffJSON struct {
		From          int64              `json:"from"`
		To            int64              `json:"to"`
		ProtectedKeys diffSet            `json:"protectedKeys"`
		Rules         diffRules          `json:"rules"`
		Detectors     map[string][2]bool `json:"detectors"`
	}
)

func auditDiff(from, to int64, old, next Doc) ([]byte, error) {
	o, n := old.canonicalized(), next.canonicalized()
	out := auditDiffJSON{From: from, To: to, ProtectedKeys: diffSet{Added: []string{}, Removed: []string{}},
		Rules: diffRules{Added: []string{}, Removed: []string{}, Changed: []string{}, Reordered: []string{}}, Detectors: map[string][2]bool{}}
	for _, k := range n.ProtectedKeys {
		if !slices.Contains(o.ProtectedKeys, k) {
			out.ProtectedKeys.Added = append(out.ProtectedKeys.Added, k)
		}
	}
	for _, k := range o.ProtectedKeys {
		if !slices.Contains(n.ProtectedKeys, k) {
			out.ProtectedKeys.Removed = append(out.ProtectedKeys.Removed, k)
		}
	}
	byName := func(rs []Rule) map[string]Rule {
		m := make(map[string]Rule, len(rs))
		for _, r := range rs {
			m[r.Name] = r
		}
		return m
	}
	om, nm := byName(o.Rules), byName(n.Rules)
	for _, r := range n.Rules {
		prev, ok := om[r.Name]
		switch {
		case !ok:
			out.Rules.Added = append(out.Rules.Added, r.Name)
		case prev != r:
			out.Rules.Changed = append(out.Rules.Changed, r.Name)
		}
	}
	for _, r := range o.Rules {
		if _, ok := nm[r.Name]; !ok {
			out.Rules.Removed = append(out.Rules.Removed, r.Name)
		}
	}
	// Rule order decides the mask at a shared start: the rules kept in both versions whose
	// relative position changed are reordered (in the new order).
	var ko, kn []string
	for _, r := range o.Rules {
		if _, ok := nm[r.Name]; ok {
			ko = append(ko, r.Name)
		}
	}
	for _, r := range n.Rules {
		if _, ok := om[r.Name]; ok {
			kn = append(kn, r.Name)
		}
	}
	for i, name := range kn {
		if ko[i] != name {
			out.Rules.Reordered = append(out.Rules.Reordered, name)
		}
	}
	if o.Detectors.Phone != n.Detectors.Phone {
		out.Detectors[detectorPhone] = [2]bool{o.Detectors.Phone, n.Detectors.Phone}
	}
	if o.Detectors.IP != n.Detectors.IP {
		out.Detectors[detectorIP] = [2]bool{o.Detectors.IP, n.Detectors.IP}
	}
	b, err := json.Marshal(out)
	if err != nil {
		return nil, fmt.Errorf("redact: audit diff: %w", err)
	}
	return b, nil
}

// Test applies a policy to each key and value and returns the results (nothing is stored or
// audited): draft when given (Parse and Validate refusals are a *ValidationError), otherwise the
// saved policy (or the default). An unusable saved policy or an Apply failure wraps ErrPolicy.
func (s *Service) Test(ctx context.Context, rc *core.RequestCtx, draft []byte, kv []KV) ([]KV, error) {
	var p Policy
	if draft != nil {
		d, err := Parse(draft)
		if err == nil {
			err = d.Validate()
		}
		if err != nil {
			return nil, err
		}
		if p, err = Compile(d); err != nil {
			return nil, err
		}
	} else {
		var doc []byte
		var found bool
		err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
			r, ok, err := tx.RedactionPolicy(ctx, false)
			doc, found = r.Doc, ok
			return err
		})
		if err != nil {
			return nil, fmt.Errorf("redact: read policy: %w", err)
		}
		p = Default()
		if found {
			if p, err = compileDoc(doc); err != nil {
				return nil, fmt.Errorf("%w: the saved policy", ErrPolicy)
			}
		}
	}
	out := make([]KV, len(kv))
	for i, x := range kv {
		v, err := p.Apply(x.Key, x.Value)
		if err != nil {
			return nil, err
		}
		out[i] = KV{Key: x.Key, Value: v}
	}
	return out, nil
}

// lenientDoc is the repair view of a stored document that fails the strict parse. It reads only
// the exact property names, at every level, starting from the document defaults (an omitted
// field keeps its default, phone on). Where a name repeats, the view keeps the stricter result:
// every protected key and rule of every occurrence, and a detector on if any occurrence, or the
// default, has it on. A null is no setting (the default stands). Anything else (unknown or
// case-variant names, wrong types) is dropped, and the schema version is the current one, so a
// PUT of the view never protects less than the stored document did.
func lenientDoc(raw []byte) Doc {
	d := DefaultDoc()
	d.Detectors.Phone, d.Detectors.IP = false, false
	phoneSet := false
	for _, kv := range exactMembers(raw) {
		switch kv.name {
		case "schemaVersion":
			// The repair writes the current schema whatever the row says.
			continue
		case "detectors":
			for _, det := range exactMembers(kv.value) {
				// A null (or a non-boolean) is no setting: the default stands.
				var p *bool
				if json.Unmarshal(det.value, &p) != nil || p == nil {
					continue
				}
				on := *p
				switch det.name {
				case detectorPhone:
					d.Detectors.Phone, phoneSet = d.Detectors.Phone || on, true
				case detectorIP:
					d.Detectors.IP = d.Detectors.IP || on
				}
			}
		case "protectedKeys":
			var items []json.RawMessage
			_ = json.Unmarshal(kv.value, &items)
			for _, it := range items {
				var k *string
				if json.Unmarshal(it, &k) == nil && k != nil {
					d.ProtectedKeys = append(d.ProtectedKeys, *k)
				}
			}
		case "rules":
			var items []json.RawMessage
			_ = json.Unmarshal(kv.value, &items)
			for _, it := range items {
				var r Rule
				fields := map[string]*string{"name": &r.Name, "match": &r.Match, "pattern": &r.Pattern}
				for _, f := range exactMembers(it) {
					// A null or non-string leaves the field empty, which a save refuses at its
					// pointer: a repair never silently drops or weakens a rule.
					var p *string
					if dst := fields[f.name]; dst != nil && json.Unmarshal(f.value, &p) == nil && p != nil {
						*dst = *p
					}
				}
				d.Rules = append(d.Rules, r)
			}
		}
	}
	if !phoneSet {
		d.Detectors.Phone = true
	}
	return d
}

// member is one property of a JSON object, by its exact name.
type member struct {
	name  string
	value json.RawMessage
}

// exactMembers lists an object's properties in order, repeats included; nil for anything else.
func exactMembers(raw []byte) []member {
	dec := json.NewDecoder(bytes.NewReader(raw))
	if t, err := dec.Token(); err != nil || t != json.Delim('{') {
		return nil
	}
	var out []member
	for dec.More() {
		t, err := dec.Token()
		if err != nil {
			return out
		}
		name, _ := t.(string)
		var v json.RawMessage
		if dec.Decode(&v) != nil {
			return out
		}
		out = append(out, member{name: name, value: v})
	}
	return out
}
