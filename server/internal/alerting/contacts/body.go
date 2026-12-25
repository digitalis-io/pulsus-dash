package contacts

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
)

// The body rules (#600 §3.4) and steps 2 and 3 of a write (§4): a ContactPointWrite body is
// decoded strictly, every secret input is resolved to what the notifier's Validate expects, and
// every failure is returned in one *core.FieldsError. Nothing here touches the database.

// The limits of §3.4.
const (
	maxName         = 100
	maxIntegrations = 20
	maxRetries      = 10
	minTimeout      = 1
	maxTimeout      = 30
	integrationUIDs = 8 // characters of a generated integration uid
	// The integration limit's bounds (#633 §3.3).
	maxLimitCount    = 1000
	maxLimitInterval = 3600
)

// The delivery defaults.
var defaultDelivery = core.ContactPointDelivery{Retries: 5, TimeoutSeconds: 10, SendResolved: true}

var (
	uidPattern            = regexp.MustCompile(`^[a-z0-9-]{1,40}$`)
	integrationUIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,19}$`)
)

// integ is one element of contact_points.integrations; Settings is a decoded JSON tree.
type integ struct {
	UID      string `json:"uid"`
	Kind     string `json:"kind"`
	Disabled bool   `json:"disabled"`
	Settings any    `json:"settings"`
	// Unsupported marks a view of an integration shown without settings (never stored).
	Unsupported bool `json:"unsupported,omitempty"`
}

// setSlot is a slot whose input sets a value: integration index, pointer and owner field.
type setSlot struct {
	idx            int
	pointer, field string
}

// prepared is a body after steps 2 and 3: its resolved integrations (a set slot holds
// {"value"}, a kept one {"ref"}, a cleared one is absent), the secret inputs by owner field, the
// set slots, and the stored refs by owner field.
type prepared struct {
	UID       string // "" when a create names none
	Name      string
	IsDefault bool
	// IsFallback is the body's isFallback (#577); nil when absent: a create takes false, a save
	// keeps the stored flag (an older client never clears it).
	IsFallback *bool
	// IsHeartbeat is the body's isHeartbeat (#645), with IsFallback's absent-means-keep rule.
	IsHeartbeat  *bool
	Delivery     core.ContactPointDelivery
	Integrations []integ
	// Templates are the overrides (#573); nil members are the defaults.
	Templates  core.ContactPointTemplates
	Inputs     map[string]secrets.Input
	sets       []setSlot
	storedRefs map[string]uuid.UUID
	// storedFields are the owner fields that hold a secret before the write: the stored refs and,
	// from the secret store's owner metadata, any other row of the owner (clearFields).
	storedFields map[string]bool
	// badUTF8 are the pointers of the body's strings whose raw bytes are not UTF-8.
	badUTF8 []string
}

// clearFields clears every given owner field the request has no input for: a secret row the
// stored integrations do not reference (an unsupported kind's, or an orphan) is removed with them.
func (p *prepared) clearFields(fields []string) {
	for _, f := range fields {
		p.storedFields[f] = true
		if _, ok := p.Inputs[f]; !ok {
			p.Inputs[f] = clearInput()
		}
	}
}

// issues collects field failures; the first one at a pointer wins.
type issues struct {
	list []core.FieldIssue
	at   map[string]bool
}

// full reports whether the issue cap is reached: no more diagnostics are built.
func (is *issues) full() bool { return len(is.list) >= maxIssues }

func (is *issues) add(pointer, key string) {
	if is.at == nil {
		is.at = map[string]bool{}
	}
	if len(pointer) > maxPointer {
		pointer = pointer[:maxPointer]
	}
	if is.at[pointer] || len(is.list) >= maxIssues {
		return
	}
	is.at[pointer] = true
	is.list = append(is.list, core.FieldIssue{Pointer: pointer, Key: key})
}

func (is *issues) err() error {
	if len(is.list) == 0 {
		return nil
	}
	sort.SliceStable(is.list, func(i, j int) bool { return is.list[i].Pointer < is.list[j].Pointer })
	return &core.FieldsError{Fields: is.list}
}

// clearInput is a SecretInput null.
func clearInput() secrets.Input {
	var in secrets.Input
	_ = json.Unmarshal([]byte("null"), &in)
	return in
}

// integer returns v as an int when it is a JSON integer within [lo, hi].
func integer(v any, lo, hi int64) (int, bool) {
	n, ok := v.(json.Number)
	if !ok {
		return 0, false
	}
	i, err := strconv.ParseInt(string(n), 10, 64)
	if err != nil || i < lo || i > hi {
		return 0, false
	}
	return int(i), true
}

// validName: 1 to 100 runes of UTF-8 without a control character (Cc).
func validName(s string) bool {
	n := utf8.RuneCountInString(s)
	if n < 1 || n > maxName || !utf8.ValidString(s) {
		return false
	}
	for _, r := range s {
		if unicode.Is(unicode.Cc, r) {
			return false
		}
	}
	return true
}

// decodeStored decodes a stored integrations column.
func decodeStored(raw []byte) ([]integ, error) {
	t, err := decodeTree(raw)
	if err != nil {
		return nil, fmt.Errorf("contacts: stored integrations: %w", err)
	}
	arr, ok := t.([]any)
	if !ok {
		return nil, errors.New("contacts: stored integrations are not an array")
	}
	out := make([]integ, 0, len(arr))
	for _, x := range arr {
		m, _ := x.(map[string]any)
		uid, _ := m["uid"].(string)
		kind, _ := m["kind"].(string)
		disabled, _ := m["disabled"].(bool)
		out = append(out, integ{UID: uid, Kind: kind, Disabled: disabled, Settings: m["settings"]})
	}
	return out, nil
}

// layoutOf returns the notifier's secret slots of settings (none for a notifier without secrets).
func layoutOf(nt notify.Notifier, settings any) ([]notify.SecretSlot, error) {
	l, ok := nt.(notify.SecretLayout)
	if !ok {
		if _, secret := nt.(notify.SecretFields); secret {
			return nil, fmt.Errorf("contacts: kind %s has secret fields but no layout", nt.Kind())
		}
		return nil, nil
	}
	raw, err := json.Marshal(settings)
	if err != nil {
		return nil, err
	}
	return l.SecretSlots(raw)
}

// refsOf maps each slot key of a stored integration to its {"ref"} (slots without one are
// skipped).
func refsOf(s integ) map[string]uuid.UUID {
	out := map[string]uuid.UUID{}
	nt, ok := notify.Lookup(s.Kind)
	if !ok {
		return out
	}
	slots, err := layoutOf(nt, s.Settings)
	if err != nil {
		return out
	}
	for _, sl := range slots {
		node, _ := pointerGet(s.Settings, sl.Pointer)
		m, _ := node.(map[string]any)
		str, _ := m["ref"].(string)
		if ref, err := uuid.Parse(str); err == nil && len(m) == 1 {
			out[sl.Key] = ref
		}
	}
	return out
}

// storedRefs maps every owner field of the stored integrations to its ref.
func storedRefs(stored []integ) map[string]uuid.UUID {
	out := map[string]uuid.UUID{}
	for _, s := range stored {
		for k, ref := range refsOf(s) {
			out[s.UID+"."+k] = ref
		}
	}
	return out
}

// prepare runs the body rules and steps 2 and 3 of a write over raw: pathUID is the uid of a
// save ("" for a create) and stored the integrations it replaces.
func prepare(raw []byte, pathUID string, stored []integ) (*prepared, error) {
	t, badUTF8, err := decodeBody(raw)
	var be *bodyError
	if errors.As(err, &be) {
		return nil, &core.FieldsError{Fields: []core.FieldIssue{{Pointer: be.pointer, Key: be.key}}}
	}
	body, ok := t.(map[string]any)
	if err != nil || !ok {
		return nil, &core.FieldsError{Fields: []core.FieldIssue{{Pointer: "", Key: "contact.body.invalid"}}}
	}
	is := &issues{}
	p := &prepared{UID: pathUID, Delivery: defaultDelivery, Inputs: map[string]secrets.Input{}, storedRefs: storedRefs(stored),
		storedFields: map[string]bool{}, badUTF8: badUTF8}
	for f := range p.storedRefs {
		p.storedFields[f] = true
	}
	var rawIntegs []any
	haveIntegs := false
	for k, v := range body {
		ptr := pointerOf([]string{k})
		switch k {
		case "uid":
			s, ok := v.(string)
			if !ok || !uidPattern.MatchString(s) || (pathUID != "" && s != pathUID) {
				is.add(ptr, "contact.uid.invalid")
				continue
			}
			p.UID = s
		case "name":
			s, ok := v.(string)
			if !ok || !validName(s) {
				is.add(ptr, "contact.name.invalid")
				continue
			}
			p.Name = s
		case "isDefault":
			b, ok := v.(bool)
			if !ok {
				is.add(ptr, "contact.isDefault.invalid")
			}
			p.IsDefault = b
		case "isFallback":
			b, ok := v.(bool)
			if !ok {
				is.add(ptr, "contact.isFallback.invalid")
				continue
			}
			p.IsFallback = &b
		case "isHeartbeat":
			b, ok := v.(bool)
			if !ok {
				is.add(ptr, "contact.isHeartbeat.invalid")
				continue
			}
			p.IsHeartbeat = &b
		case "delivery":
			decodeDelivery(v, &p.Delivery, is)
		case "templates":
			decodeTemplates(v, &p.Templates, is)
		case "integrations":
			arr, ok := v.([]any)
			if !ok || len(arr) > maxIntegrations {
				is.add(ptr, "contact.integrations.invalid")
				continue
			}
			rawIntegs, haveIntegs = arr, true
		case "version":
			if _, ok := integer(v, 0, 1<<62); !ok {
				is.add(ptr, "contact.version.invalid")
			}
		case "etag":
			if _, ok := v.(string); !ok {
				is.add(ptr, "contact.etag.invalid")
			}
		case "health": // read-only (#615): a GET body is a valid PUT body
			if _, ok := v.(map[string]any); !ok {
				is.add(ptr, "contact.health.invalid")
			}
		case "limitsState", "managedBy": // read-only (#633, #763), ignored
			if _, ok := v.(string); !ok {
				is.add(ptr, "contact."+k+".invalid")
			}
		case "createdAt", "updatedAt":
			s, _ := v.(string)
			if _, err := time.Parse(time.RFC3339Nano, s); err != nil {
				is.add(ptr, "contact."+k+".invalid")
			}
		default:
			is.add(ptr, "contact.body.unknown")
		}
	}
	if p.Name == "" {
		is.add("/name", "contact.name.invalid")
	}
	if !haveIntegs {
		is.add("/integrations", "contact.integrations.invalid")
	}
	p.Integrations = decodeIntegrations(rawIntegs, is)
	immutableKinds(p.Integrations, stored, is)
	for i := range p.Integrations {
		p.resolve(i, stored, is)
	}
	// What an ordered kind opened is closed only by a resolve (#754, #756): its contact point always
	// sends resolved notifications.
	if kind := incidentKind(p.Integrations); kind != "" && !p.Delivery.SendResolved {
		is.add("/delivery/sendResolved", "contact.delivery.sendResolved."+kind)
	}
	// Stored fields the request drops (a removed integration, header or signing, a kind change)
	// are cleared.
	for f := range p.storedRefs {
		if _, ok := p.Inputs[f]; !ok {
			p.Inputs[f] = clearInput()
		}
	}
	// A string that is not UTF-8 outside a secret slot (those are secret.not_utf8 at the slot).
	for _, ptr := range p.badUTF8 {
		is.add(ptr, "contact.body.not_utf8")
	}
	if err := is.err(); err != nil {
		return nil, err
	}
	return p, nil
}

// incidentKind is the kind of the first integration, enabled or not, that keeps an incident or an
// alert open until its resolve (notify.IsOrdered: pagerduty, incidentio, jira); "" when there is none.
func incidentKind(integs []integ) string {
	for _, in := range integs {
		if notify.IsOrdered(in.Kind) {
			return in.Kind
		}
	}
	return ""
}

// decodeTemplates checks the templates object (#573 §3.3): null or an object whose members
// title and text are absent, null or strings of 1 to 16384 bytes. Their templates are checked by
// the engine afterwards (Service.checkTemplates).
func decodeTemplates(v any, t *core.ContactPointTemplates, is *issues) {
	if v == nil {
		return
	}
	m, ok := v.(map[string]any)
	if !ok {
		is.add("/templates", "contact.templates.invalid")
		return
	}
	for k, x := range m {
		ptr := pointerOf([]string{"templates", k})
		switch k {
		case "title", "text":
			if x == nil {
				continue
			}
			str, ok := x.(string)
			if !ok || len(str) < 1 || len(str) > templates.MaxTemplateBytes {
				is.add(ptr, "contact.templates."+k+".invalid")
				continue
			}
			if k == "title" {
				t.Title = &str
			} else {
				t.Text = &str
			}
		default:
			is.add(ptr, "contact.body.unknown")
		}
	}
}

// templatesJSON is the stored form of overrides: canonical JSON, nil when none is set.
func templatesJSON(t core.ContactPointTemplates) ([]byte, error) {
	if t.IsZero() {
		return nil, nil
	}
	return spec.Canonical(t)
}

// storedTemplates decodes a stored templates column (nil: none).
func storedTemplates(raw []byte) (core.ContactPointTemplates, error) {
	var t core.ContactPointTemplates
	if len(raw) == 0 {
		return t, nil
	}
	if err := json.Unmarshal(raw, &t); err != nil {
		return t, fmt.Errorf("contacts: stored templates: %w", err)
	}
	return t, nil
}

// decodeDelivery checks the delivery object and fills d over its defaults.
func decodeDelivery(v any, d *core.ContactPointDelivery, is *issues) {
	m, ok := v.(map[string]any)
	if !ok {
		is.add("/delivery", "contact.delivery.invalid")
		return
	}
	for k, x := range m {
		ptr := pointerOf([]string{"delivery", k})
		switch k {
		case "retries":
			n, ok := integer(x, 0, maxRetries)
			if !ok {
				is.add(ptr, "contact.delivery.retries.invalid")
			}
			d.Retries = n
		case "timeoutSeconds":
			n, ok := integer(x, minTimeout, maxTimeout)
			if !ok {
				is.add(ptr, "contact.delivery.timeoutSeconds.invalid")
			}
			d.TimeoutSeconds = n
		case "sendResolved":
			b, ok := x.(bool)
			if !ok {
				is.add(ptr, "contact.delivery.sendResolved.invalid")
			}
			d.SendResolved = b
		case "rateLimit":
			d.RateLimit = decodeRateLimit(x, is)
		default:
			is.add(ptr, "contact.body.unknown")
		}
	}
}

// decodeRateLimit checks delivery.rateLimit (#633 §3.3): null is none; otherwise exactly
// {count 1–1000, intervalSeconds 1–3600}. A bad object is /delivery/rateLimit, a broken bound the
// member's pointer.
func decodeRateLimit(x any, is *issues) *core.ContactPointRateLimit {
	if x == nil {
		return nil
	}
	m, ok := x.(map[string]any)
	_, hasCount := m["count"]
	_, hasInterval := m["intervalSeconds"]
	if !ok || len(m) != 2 || !hasCount || !hasInterval {
		is.add("/delivery/rateLimit", "contact.delivery.rateLimit.invalid")
		return nil
	}
	count, okCount := integer(m["count"], 1, maxLimitCount)
	every, okEvery := integer(m["intervalSeconds"], 1, maxLimitInterval)
	if !okCount {
		is.add("/delivery/rateLimit/count", "contact.delivery.rateLimit.count.invalid")
	}
	if !okEvery {
		is.add("/delivery/rateLimit/intervalSeconds", "contact.delivery.rateLimit.intervalSeconds.invalid")
	}
	return &core.ContactPointRateLimit{Count: count, IntervalSeconds: every}
}

// decodeIntegrations checks each IntegrationWrite; an integration whose kind is unknown or whose
// settings are not an object keeps a nil Settings and is not resolved.
func decodeIntegrations(arr []any, is *issues) []integ {
	out := make([]integ, 0, len(arr))
	seen := map[string]bool{}
	for i, x := range arr {
		base := "/integrations/" + strconv.Itoa(i)
		m, ok := x.(map[string]any)
		if !ok {
			is.add(base, "contact.integrations.invalid")
			out = append(out, integ{})
			continue
		}
		var in integ
		for k, v := range m {
			ptr := appendPointer([]byte(base), []string{k})
			switch k {
			case "uid":
				s, ok := v.(string)
				if !ok || !integrationUIDPattern.MatchString(s) || seen[s] {
					is.add(ptr, "contact.integrations.uid.invalid")
					continue
				}
				in.UID, seen[s] = s, true
			case "kind":
				s, _ := v.(string)
				if _, ok := notify.Lookup(s); !ok {
					is.add(ptr, "contact.integrations.kind.invalid")
					continue
				}
				in.Kind = s
			case "disabled":
				b, ok := v.(bool)
				if !ok {
					is.add(ptr, "contact.integrations.disabled.invalid")
				}
				in.Disabled = b
			case "settings":
				if s, ok := v.(map[string]any); ok {
					in.Settings = s
				} else {
					is.add(ptr, "contact.settings.invalid")
				}
			default:
				is.add(ptr, "contact.body.unknown")
			}
		}
		if _, ok := m["kind"]; !ok {
			is.add(base+"/kind", "contact.integrations.kind.invalid")
		}
		if _, ok := m["settings"]; !ok {
			is.add(base+"/settings", "contact.settings.invalid")
		}
		out = append(out, in)
	}
	// Generated uids last, so that they never take a uid the body names later.
	for i := range out {
		m, ok := arr[i].(map[string]any)
		if _, named := m["uid"]; !ok || named {
			continue
		}
		for {
			u, err := randomID(integrationUIDs)
			if err != nil {
				is.add("/integrations/"+strconv.Itoa(i)+"/uid", "contact.integrations.uid.invalid")
				break
			}
			if !seen[u] {
				out[i].UID, seen[u] = u, true
				break
			}
		}
	}
	return out
}

// immutableKinds refuses an integration whose uid is stored with another kind (#574 §4.2, every
// kind): a job bound to the stored kind must never meet another notifier under the same uid.
// Changing a kind is removing the integration and adding one under a new uid.
func immutableKinds(integs []integ, stored []integ, is *issues) {
	for i, in := range integs {
		if in.UID == "" || in.Kind == "" {
			continue
		}
		if j := slices.IndexFunc(stored, func(s integ) bool { return s.UID == in.UID }); j >= 0 && stored[j].Kind != in.Kind {
			is.add("/integrations/"+strconv.Itoa(i)+"/kind", "contact.integrations.kind.immutable")
		}
	}
}

// takeBadUTF8 removes and reports the bad-UTF-8 strings at or below the slot pointer ptr.
func (p *prepared) takeBadUTF8(ptr string) bool {
	found := false
	p.badUTF8 = slices.DeleteFunc(p.badUTF8, func(b string) bool {
		under := b == ptr || strings.HasPrefix(b, ptr+"/")
		found = found || under
		return under
	})
	return found
}

// resolve runs step 2 and 3 for integration i: inactive secret forms are refused and removed,
// each slot's input is decoded and resolved against the stored integration of the same uid and
// kind, and the notifier validates the resolved settings.
func (p *prepared) resolve(i int, stored []integ, is *issues) {
	in := &p.Integrations[i]
	settings, ok := in.Settings.(map[string]any)
	if !ok || in.Kind == "" || in.UID == "" {
		return
	}
	base := "/integrations/" + strconv.Itoa(i) + "/settings"
	nt, _ := notify.Lookup(in.Kind)
	// The exact structure first (#600 review r2): unknown members, wrong types and nulls, missing
	// required members and oversized arrays are refused at their parent before any slot is
	// discovered or any subtree walked.
	if sc, ok := nt.(notify.ShapeChecker); ok {
		raw, err := json.Marshal(settings)
		if err != nil {
			is.add(base, "contact.settings.invalid")
			return
		}
		if bad := sc.CheckShape(raw); len(bad) > 0 {
			for _, f := range bad {
				is.add(appendPointer([]byte(base), tokens(f.Pointer)), f.MessageKey)
			}
			return
		}
	}
	slots, err := layoutOf(nt, settings)
	if err != nil {
		is.add(base, "contact.settings.invalid")
		return
	}
	slotPaths := make([][]string, 0, len(slots))
	for _, sl := range slots {
		slotPaths = append(slotPaths, tokens(sl.Pointer))
	}
	// A secret form outside the slots would be neither sealed nor listed: refused and removed
	// before Validate (secret.inactive). Pointers are built only for what is reported.
	var inactive [][]string
	walk(settings, nil, func(path []string, node any) bool {
		if len(inactive) >= maxIssues {
			return false
		}
		if slices.ContainsFunc(slotPaths, func(sp []string) bool { return slices.Equal(sp, path) }) {
			return false
		}
		if secretShaped(node) {
			inactive = append(inactive, slices.Clone(path))
			return false
		}
		return true
	})
	for _, path := range inactive {
		if is.full() {
			break
		}
		is.add(base+pointerOf(path), "secret.inactive")
		pathDelete(settings, path)
	}
	var match map[string]uuid.UUID
	if j := slices.IndexFunc(stored, func(s integ) bool { return s.UID == in.UID && s.Kind == in.Kind }); j >= 0 {
		match = refsOf(stored[j])
	}
	for _, sl := range slots {
		field := in.UID + "." + sl.Key
		slotPtr := base + sl.Pointer
		if p.takeBadUTF8(slotPtr) {
			// The decoder would have replaced the invalid bytes: never sealed with changed bytes.
			is.add(slotPtr, "secret.not_utf8")
			continue
		}
		var input secrets.Input
		if node, present := pointerGet(settings, sl.Pointer); present {
			b, err := json.Marshal(node)
			if err == nil {
				err = json.Unmarshal(b, &input)
			}
			var ie *secrets.InputError
			if errors.As(err, &ie) {
				is.add(base+sl.Pointer, ie.Key)
				continue
			}
			if err != nil {
				is.add(base+sl.Pointer, "secret.invalid_form")
				continue
			}
		}
		switch input.Op() {
		case secrets.OpSet:
			if sl.NoLast4 {
				input = input.WithoutLast4()
			}
			p.Inputs[field] = input
			p.sets = append(p.sets, setSlot{idx: i, pointer: sl.Pointer, field: field})
		case secrets.OpClear:
			pointerDelete(settings, sl.Pointer)
			p.Inputs[field] = input
		default:
			if ref, ok := match[sl.Key]; ok {
				pointerSet(settings, sl.Pointer, map[string]any{"ref": ref.String()})
				p.Inputs[field] = input
				continue
			}
			// Nothing to keep (none stored, or another kind's): the slot is empty and any
			// secret left in the field is cleared.
			pointerDelete(settings, sl.Pointer)
			p.Inputs[field] = clearInput()
		}
	}
	// A secret bound to part of the settings (email's password and its relay, #574): a kept one
	// whose binding the new settings break must be supplied again or dropped.
	if b, ok := nt.(notify.SecretBinder); ok {
		var was map[string]any
		if j := slices.IndexFunc(stored, func(s integ) bool { return s.UID == in.UID && s.Kind == in.Kind }); j >= 0 {
			was, _ = stored[j].Settings.(map[string]any)
		}
		if bad := b.BindSecrets(settings, was); len(bad) > 0 {
			for _, f := range bad {
				is.add(base+f.Pointer, f.MessageKey)
			}
			return
		}
	}
	raw, err := json.Marshal(settings)
	if err != nil {
		is.add(base, "contact.settings.invalid")
		return
	}
	var ce *notify.ConfigError
	switch err := nt.Validate(raw); {
	case errors.As(err, &ce):
		for _, f := range ce.Fields {
			is.add(base+f.Pointer, f.MessageKey)
		}
	case err != nil:
		is.add(base, "contact.settings.invalid")
	}
}
