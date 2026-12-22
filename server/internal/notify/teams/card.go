package teams

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/form"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// MaxBody is the limit of the whole posted body in bytes: Teams refuses a message over 28 KB, and
// the flow adds an envelope of its own. Every part but the text is bounded so that it always fits:
// the text takes what is left.
const (
	MaxBody = 24000

	maxTitle       = 250 // runes, as the template engine's
	maxIncident    = 64
	maxLabels      = 10
	maxLabelKey    = 64
	maxLabelValue  = 256
	maxLabelBytes  = 4000 // all label lines, encoded
	maxRules       = 3    // two buttons each: Teams shows at most six
	maxButton      = 60
	maxButtonBytes = 6000 // all buttons, encoded
	reserveCounts  = 400  // the "+ N more" lines
)

// maxPrefixTries bounds the downward search over the alerts (each try is one render within the
// template budgets); past it the search is by bisection.
const maxPrefixTries = 64

// fallbackTitle is the text of a blank title; cutMark ends a cut text.
const (
	fallbackTitle = "Alert notification"
	cutMark       = "…"
)

// The body (wire/schemas/teams-card-v1.schema.json): the structs fix the field order. All text is
// in TextRuns, which show Markdown, HTML and mentions as they are written, so a tenant value cannot
// add a link or a mention and nothing is escaped.
type wireBody struct {
	Type        string           `json:"type"`
	Attachments []wireAttachment `json:"attachments"`
}

type wireAttachment struct {
	ContentType string   `json:"contentType"`
	ContentURL  *string  `json:"contentUrl"`
	Content     wireCard `json:"content"`
}

type wireCard struct {
	Type    string       `json:"type"`
	Version string       `json:"version"`
	Teams   wireTeams    `json:"msteams"`
	Body    []any        `json:"body"`
	Actions []wireAction `json:"actions,omitempty"`
}

type wireTeams struct {
	Width string `json:"width"`
}

type wireHeader struct {
	Type  string      `json:"type"`
	Style string      `json:"style"`
	Bleed bool        `json:"bleed"`
	Items []wireBlock `json:"items"`
}

type wireBlock struct {
	Type    string    `json:"type"`
	Spacing string    `json:"spacing,omitempty"`
	Inlines []wireRun `json:"inlines"`
}

type wireRun struct {
	Type   string `json:"type"`
	Text   string `json:"text"`
	Size   string `json:"size,omitempty"`
	Weight string `json:"weight,omitempty"`
	Subtle bool   `json:"isSubtle,omitempty"`
}

type wireAction struct {
	Type  string `json:"type"`
	Title string `json:"title"`
	URL   string `json:"url"`
}

// The spacings of a block: directly under the last one, or starting a paragraph.
const (
	tight = "none"
	apart = "medium"
)

func block(spacing string, runs ...wireRun) wireBlock {
	return wireBlock{Type: "RichTextBlock", Spacing: spacing, Inlines: runs}
}

func run(s string) wireRun { return wireRun{Type: "TextRun", Text: s} }

// encode marshals without HTML escaping and without the encoder's trailing newline.
func encode(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

// sizeOf is v's encoded size as an array element (with its comma).
func sizeOf(v any) (int, error) {
	b, err := encode(v)
	return len(b) + 1, err
}

// card is one notification's card under construction: the parts that do not depend on how many
// alerts the text carries.
type card struct {
	rn *notify.RenderedNotification
	// alerts are the notification's alerts, each once: a digest carries an alert once per member
	// that names it, and its last entry says how it stands.
	alerts []notify.Alert
	value  func(key, v string) string // the policy over one value of a label key ("" none)
	style  string
	state  string
	labels []wireBlock
}

// Render builds the card once per job. Its header has the state and severity colour, the rendered
// title and the state in words; then come the rendered text, a block per line, at most ten labels
// with the number left out, and a rule and a chart button for at most three rules.
//
// The body never exceeds MaxBody. When the text does not fit, the notification is rendered again
// over the longest prefix of its alerts whose text does (Kept), and the card counts the rest; the
// first alert is always carried, its text cut with "…" (Cut) when it does not fit alone. The title
// stays the one over every alert, as the state line's counts do.
//
// Redaction (T16-019): the title and the text are the template engine's finished outputs; labels,
// names, URLs and the incident number pass the policy here, a label's value under its own key; the
// rest are fixed values of this server. Any policy error fails with redact.ErrPolicy.
func (n *Notifier) Render(rn *notify.RenderedNotification, dc *notify.DeliveryCtx, policy redact.Policy) (notify.RenderResult, error) {
	if _, err := parse(dc.Settings); err != nil {
		return notify.RenderResult{}, err
	}
	ctx := dc.Ctx
	if ctx == nil {
		ctx = context.Background()
	}
	var perr error
	c := &card{rn: rn, alerts: alertsOf(rn), value: func(key, v string) string {
		if perr != nil {
			return ""
		}
		out, err := policy.Apply(key, v)
		if err != nil {
			perr = redact.ErrPolicy
		}
		return out
	}}
	c.style, c.state = c.styleOf(), c.stateLine()
	var err error
	if c.labels, err = labelLines(rn, policy); err != nil {
		return notify.RenderResult{}, err
	}
	build := func(k int, title, text string) ([]byte, bool, error) {
		if err := ctx.Err(); err != nil {
			return nil, false, err
		}
		b, cut, err := c.build(k, title, text)
		if perr != nil {
			err = perr
		}
		return b, cut, err
	}
	total := len(rn.Alerts)
	body, cut, err := build(total, rn.Title, rn.Body)
	if err != nil {
		return notify.RenderResult{}, err
	}
	res := notify.RenderResult{Body: body, Fallback: rn.Fallback, Kept: total, Cut: cut}
	if !cut || rn.Rerender == nil || total <= 1 {
		return res, nil
	}
	try := func(k int) (notify.RenderResult, error) {
		_, text, fallback, err := rn.Rerender(rn.Alerts[:k])
		if err != nil {
			return notify.RenderResult{}, err
		}
		if fallback == "" {
			fallback = rn.Fallback // the title's render
		}
		body, cut, err := build(k, rn.Title, text)
		return notify.RenderResult{Body: body, Fallback: fallback, Kept: k, Cut: cut}, err
	}
	return longestPrefix(total, try)
}

// longestPrefix is the render over the most alerts, fewer than total, whose text is not cut: tried
// downward, so a template that depends on the number of alerts is honoured, and past maxPrefixTries
// by bisection (best-effort for such a template). When none fits it is the render over the first
// alert, cut.
func longestPrefix(total int, try func(int) (notify.RenderResult, error)) (notify.RenderResult, error) {
	low := max(total-1-maxPrefixTries, 0) // the downward search tries total−1 … low+1
	for k := total - 1; k > low; k-- {
		if r, err := try(k); err != nil || !r.Cut || k == 1 {
			return r, err
		}
	}
	var best notify.RenderResult
	for lo, hi := 1, low; lo <= hi; {
		k := (lo + hi) / 2
		r, err := try(k)
		if err != nil {
			return r, err
		}
		if !r.Cut {
			best, lo = r, k+1
		} else {
			hi = k - 1
		}
	}
	if best.Kept > 0 {
		return best, nil
	}
	return try(1)
}

// build lays out the card for the first kept alerts with their title and text; cut reports that the
// text did not fit whole.
func (c *card) build(kept int, title, text string) (body []byte, cut bool, err error) {
	if strings.TrimSpace(title) == "" {
		title = fallbackTitle
	}
	header := wireHeader{Type: "Container", Style: c.style, Bleed: true, Items: []wireBlock{
		block("", wireRun{Type: "TextRun", Text: templates.Truncate(title, maxTitle), Size: "medium", Weight: "bolder"}),
		block(tight, wireRun{Type: "TextRun", Text: c.state, Subtle: true})}}
	named := c.alerts
	if kept < len(c.rn.Alerts) {
		named = c.rn.Alerts[:kept]
	}
	buttons, err := c.buttons(named)
	if err != nil {
		return nil, false, err
	}
	assemble := func(lines []wireBlock) ([]byte, error) {
		w := wireCard{Type: "AdaptiveCard", Version: "1.2", Teams: wireTeams{Width: "Full"}, Body: []any{header}, Actions: buttons}
		for _, l := range lines {
			w.Body = append(w.Body, l)
		}
		if left := len(c.rn.Alerts) - kept + c.rn.Truncated; left > 0 {
			w.Body = append(w.Body, block(apart, run(more(left, "alert")+" not shown")))
		}
		for _, l := range c.labels {
			w.Body = append(w.Body, l)
		}
		return encode(wireBody{Type: "message", Attachments: []wireAttachment{{ContentType: "application/vnd.microsoft.card.adaptive", Content: w}}})
	}
	empty, err := assemble(nil)
	if err != nil {
		return nil, false, err
	}
	lines, cut, err := textLines(text, MaxBody-len(empty)-reserveCounts)
	if err != nil {
		return nil, false, err
	}
	body, err = assemble(lines)
	return body, cut, err
}

// textLines is the text as one block per line within budget encoded bytes; a blank line starts a
// paragraph. A text that does not fit is cut at a rune with "…".
func textLines(text string, budget int) ([]wireBlock, bool, error) {
	mark := block(apart, run(cutMark))
	reserve, err := sizeOf(mark)
	if err != nil {
		return nil, false, err
	}
	budget -= reserve // a cut always has room for its mark
	var out []wireBlock
	spacing := apart
	for more := true; more; {
		var line string
		line, text, more = strings.Cut(text, "\n")
		if line = strings.TrimRight(line, " \t\r"); line == "" {
			spacing = apart
			continue
		}
		b := block(spacing, run(line))
		n, err := sizeOf(b)
		if err != nil {
			return nil, false, err
		}
		if n <= budget {
			out, budget, spacing = append(out, b), budget-n, tight
			continue
		}
		// The line's envelope and the mark are in the reserve: its runes take what is left.
		i, left := 0, budget
		for i < len(line) {
			r, size := utf8.DecodeRuneInString(line[i:])
			if left -= encodedLen(r, size); left < 0 {
				break
			}
			i += size
		}
		return append(out, block(spacing, run(line[:i]+cutMark))), true, nil
	}
	return out, false, nil
}

// encodedLen bounds the bytes encode writes for a rune of size bytes.
func encodedLen(r rune, size int) int {
	switch {
	case r == '"', r == '\\':
		return 2
	case r < 0x20, r == '\u2028', r == '\u2029', r == utf8.RuneError:
		return 6
	}
	return size
}

// more is "+ N more things".
func more(n int, thing string) string {
	if n != 1 {
		thing += "s"
	}
	return fmt.Sprintf("+ %d more %s", n, thing)
}

// firing reports whether the alert still fires.
func firing(a *notify.Alert) bool { return a.Status != "resolved" }

// alertsOf are the notification's alerts; a digest's with only the last entry of each episode
// (notify.DedupeAlerts, as the alert history records them). An alert without a key (a payload of an
// earlier release) goes by its rule and fingerprint.
func alertsOf(rn *notify.RenderedNotification) []notify.Alert {
	if rn.Digest == nil {
		return rn.Alerts
	}
	as := slices.Clone(rn.Alerts)
	for i := range as {
		if as[i].Key == "" {
			as[i].Key = as[i].RuleID.String() + as[i].Fingerprint
		}
	}
	return notify.DedupeAlerts(as)
}

// The states of a notification, by its worst firing alert.
type state int

const (
	stateResolved state = iota
	stateNoData
	stateError
	stateFiring
)

var stateNames = [...]string{stateResolved: "Resolved", stateNoData: "No data", stateError: "Error", stateFiring: "Firing"}

// stateOf is the state of a notification: resolved, else its worst firing alert's pulsus_state
// (firing, or none, over error over nodata). A digest whose alerts have all resolved is resolved,
// whatever its members said; any other notification of status firing without a firing alert is firing
// (the pipeline watchdog sends an earlier episode's resolution so when the finding fires again).
func (c *card) stateOf() state {
	if c.rn.Status == "resolved" {
		return stateResolved
	}
	worst := stateResolved
	for i := range c.alerts {
		if a := &c.alerts[i]; firing(a) {
			switch a.Labels["pulsus_state"] {
			case "nodata":
				worst = max(worst, stateNoData)
			case "error":
				worst = max(worst, stateError)
			default:
				return stateFiring
			}
		}
	}
	if worst == stateResolved && (c.rn.Digest == nil || len(c.alerts) == 0) {
		return stateFiring
	}
	return worst
}

// The header styles of a firing alert, by its severity: severityRank indexes styles. No severity,
// or an unknown one, is attention; "none" (the heartbeat's) is neutral.
var (
	styles       = [...]string{"emphasis", "accent", "warning", "attention"}
	severityRank = map[string]int{"none": 0, "sev4": 1, "info": 1, "sev3": 2, "warning": 2}
)

// styleOf is the header's style: resolved good, error warning, NoData emphasis; firing by the most
// severe label of the alerts in that state (attention when none is listed). The label is read as the
// policy leaves it, so a protected severity shows no hint.
func (c *card) styleOf() string {
	switch c.stateOf() {
	case stateResolved:
		return "good"
	case stateError:
		return "warning"
	case stateNoData:
		return "emphasis"
	}
	top := len(styles) - 1
	worst := -1
	seen := map[string]bool{}
	for i := range c.alerts {
		a := &c.alerts[i]
		if st := a.Labels["pulsus_state"]; !firing(a) || st == "nodata" || st == "error" {
			continue
		}
		sev := a.Labels["severity"]
		if seen[sev] {
			continue
		}
		seen[sev] = true
		rank, ok := severityRank[strings.ToLower(c.value("severity", sev))]
		if !ok {
			rank = top
		}
		worst = max(worst, rank)
	}
	if worst < 0 {
		worst = top
	}
	return styles[worst]
}

// stateLine says the state in words, with the counts of every alert and the incident's number.
func (c *card) stateLine() string {
	fires := 0
	for i := range c.alerts {
		if firing(&c.alerts[i]) {
			fires++
		}
	}
	var counts []string
	if fires > 0 {
		counts = append(counts, fmt.Sprintf("%d firing", fires))
	}
	if r := len(c.alerts) - fires; r > 0 {
		counts = append(counts, fmt.Sprintf("%d resolved", r))
	}
	parts := []string{stateNames[c.stateOf()]}
	if len(counts) > 0 {
		parts = append(parts, strings.Join(counts, ", "))
	}
	if c.rn.Incident != nil && c.rn.Incident.ID != "" {
		parts = append(parts, templates.Truncate(c.value("", c.rn.Incident.ID), maxIncident))
	}
	return strings.Join(parts, " · ")
}

// internalLabels are the labels this server sets for itself (T16 §4.9; the last two on
// pipeline-health and heartbeat notifications): never shown or counted.
var internalLabels = []string{"alertstate", "pulsus_state", "pulsus_rule_uid", "pulsus_system", "pulsus_meta"}

// labelLines are the notification's labels, a line each: the group labels, then the other common
// labels, each sorted; at most ten, within maxLabelBytes, then the number left out.
func labelLines(rn *notify.RenderedNotification, policy redact.Policy) ([]wireBlock, error) {
	redacted := func(m map[string]string) (map[string]string, error) {
		m = maps.Clone(m)
		for _, k := range internalLabels {
			delete(m, k)
		}
		out, err := redact.Map(policy, m)
		if err != nil {
			return nil, redact.ErrPolicy
		}
		return out, nil
	}
	group, err := redacted(rn.GroupLabels)
	if err != nil {
		return nil, err
	}
	// The group's keys leave by their own names: two keys may mask alike.
	others := maps.Clone(rn.CommonLabels)
	for k := range rn.GroupLabels {
		delete(others, k)
	}
	common, err := redacted(others)
	if err != nil {
		return nil, err
	}
	var out []wireBlock
	left, budget, spacing := 0, maxLabelBytes, apart
	for _, m := range []map[string]string{group, common} {
		for _, k := range slices.Sorted(maps.Keys(m)) {
			runs := []wireRun{{Type: "TextRun", Text: templates.Truncate(k, maxLabelKey) + ": ", Weight: "bolder"}}
			if v := templates.Truncate(m[k], maxLabelValue); v != "" {
				runs = append(runs, run(v))
			}
			b := block(spacing, runs...)
			n, err := sizeOf(b)
			if err != nil {
				return nil, err
			}
			if left > 0 || len(out) == maxLabels || n > budget {
				left++
				continue
			}
			out, budget, spacing = append(out, b), budget-n, tight
		}
	}
	if left > 0 {
		out = append(out, block(spacing, wireRun{Type: "TextRun", Text: more(left, "label"), Subtle: true}))
	}
	return out, nil
}

// buttons are the links of the first three rules of alerts with an acceptable URL: the rule and
// its first alert's chart (the Alert Lens link), named after the alert. A URL that is not absolute
// http(s), is over 2048 bytes or that the policy changes has no button, and neither has one past
// maxButtonBytes.
func (c *card) buttons(alerts []notify.Alert) ([]wireAction, error) {
	var out []wireAction
	seen := map[string]bool{}
	rules, budget := 0, maxButtonBytes
	add := func(title, u string) error {
		if !form.CheckURL(u, true) || c.value("", u) != u {
			return nil
		}
		a := wireAction{Type: "Action.OpenUrl", Title: templates.Truncate(title, maxButton), URL: u}
		n, err := sizeOf(a)
		if err != nil || n > budget {
			return err
		}
		out, budget = append(out, a), budget-n
		return nil
	}
	for i := range alerts {
		a := &alerts[i]
		if a.GeneratorURL == "" || seen[a.GeneratorURL] {
			continue
		}
		seen[a.GeneratorURL] = true
		before := len(out)
		name := "alert"
		if v := a.Labels["alertname"]; v != "" {
			name = c.value("alertname", v)
		}
		if err := add("Rule: "+name, a.GeneratorURL); err != nil {
			return nil, err
		}
		link := templates.Alert{GeneratorURL: a.GeneratorURL, Fingerprint: a.Fingerprint, StartsAt: a.StartsAt}
		if a.EndsAt != nil {
			link.EndsAt = *a.EndsAt
		}
		if err := add("Chart: "+name, templates.LensLink(&link)); err != nil {
			return nil, err
		}
		if len(out) > before {
			if rules++; rules == maxRules {
				break
			}
		}
	}
	return out, nil
}
