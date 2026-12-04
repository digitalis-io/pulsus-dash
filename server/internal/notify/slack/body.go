package slack

import (
	"bytes"
	"encoding/json"
	"strings"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// The body (wire/schemas/slack-webhook-v1.schema.json): the struct fixes the field order.
type wireText struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type wireBlock struct {
	Type string   `json:"type"`
	Text wireText `json:"text"`
}

type wireAttachment struct {
	Color  string      `json:"color"`
	Blocks []wireBlock `json:"blocks"`
}

type wireBody struct {
	Text        string           `json:"text"`
	Attachments []wireAttachment `json:"attachments"`
}

// The state colours (§3.2).
const (
	colourResolved = "#2EB67D"
	colourFiring   = "#D0342C"
	colourError    = "#E8912D"
	colourNoData   = "#8C8C8C"
)

// The section limits: at most 10 sections of at most 3000 runes; a cut keeps at most 2999 and
// adds "…".
const (
	maxSection  = 3000
	maxCut      = maxSection - 1
	maxSections = 10
)

// fallbackTitle is the text of a blank title; noDetails the section of an empty text.
const (
	fallbackTitle = "Alert notification"
	noDetails     = "_No details_"
)

// Render builds the body once per job (§3.2): text is the template engine's title (finished and
// redacted, T16-019) with &, < and > escaped, or "Alert notification" when blank; one attachment
// with the state colour and the rendered mrkdwn text as up to ten sections. Every other byte is
// a fixed value of this server, so nothing here passes the policy again.
func (n *Notifier) Render(rn *notify.RenderedNotification, dc *notify.DeliveryCtx, _ redact.Policy) (notify.RenderResult, error) {
	if _, err := parse(dc.Settings); err != nil {
		return notify.RenderResult{}, err
	}
	title := rn.Title
	if strings.TrimSpace(title) == "" {
		title = fallbackTitle
	}
	secs := sections(rn.Body)
	blocks := make([]wireBlock, 0, len(secs))
	for _, s := range secs {
		blocks = append(blocks, wireBlock{Type: "section", Text: wireText{Type: "mrkdwn", Text: s}})
	}
	b := wireBody{Text: escape(title), Attachments: []wireAttachment{{Color: colourOf(rn), Blocks: blocks}}}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(&b); err != nil {
		return notify.RenderResult{}, err
	}
	return notify.RenderResult{Body: bytes.TrimSuffix(buf.Bytes(), []byte("\n")), Fallback: rn.Fallback}, nil
}

// escape escapes Slack's three control characters.
func escape(s string) string {
	return strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;").Replace(s)
}

// colourOf is the attachment colour: resolved green; else red when any alert still firing is in
// state firing (or has none), else orange when any is in error, else grey (NoData).
func colourOf(rn *notify.RenderedNotification) string {
	if rn.Status == "resolved" {
		return colourResolved
	}
	errored := false
	for _, a := range rn.Alerts {
		if a.Status == "resolved" {
			continue
		}
		switch st, ok := a.Labels["pulsus_state"]; {
		case !ok, st == "firing":
			return colourFiring
		case st == "error":
			errored = true
		}
	}
	if errored {
		return colourError
	}
	return colourNoData
}

// atom is a piece of mrkdwn that is never cut: a link <…>, an entity, a code span or one rune.
type atom []rune

var (
	newline  = atom{'\n'}
	ellipsis = atom{'…'}
	entities = []string{"&amp;", "&lt;", "&gt;"}
)

// tokenize splits a line into atoms: a link to the next > on the line, an entity, a code span to
// the next backtick on the line, else one rune. With entitiesOnly only entities are atoms (the
// inner text of a degraded code span).
func tokenize(line []rune, entitiesOnly bool) []atom {
	var out []atom
	for i := 0; i < len(line); {
		end := i + 1
		switch r := line[i]; {
		case r == '<' && !entitiesOnly:
			if j := indexRune(line[i+1:], '>'); j >= 0 {
				end = i + 1 + j + 1
			}
		case r == '`' && !entitiesOnly:
			if j := indexRune(line[i+1:], '`'); j >= 0 {
				end = i + 1 + j + 1
			}
		case r == '&':
			for _, e := range entities {
				if hasPrefix(line[i:], e) {
					end = i + len(e)
				}
			}
		}
		out = append(out, atom(line[i:end]))
		i = end
	}
	return out
}

// atomsOf tokenizes a line and degrades every atom over 2999 runes: a link to its label after |
// (tokenized again), or [link] without one; a code span to its inner text, tokenized for
// entities.
func atomsOf(line []rune) []atom {
	var out []atom
	for _, a := range tokenize(line, false) {
		if len(a) <= maxCut {
			out = append(out, a)
			continue
		}
		inner := a[1 : len(a)-1]
		switch a[0] {
		case '<':
			if j := indexRune(inner, '|'); j >= 0 {
				out = append(out, atomsOf(inner[j+1:])...)
			} else {
				out = append(out, tokenize([]rune("[link]"), true)...)
			}
		case '`':
			out = append(out, tokenize(inner, true)...)
		}
	}
	return out
}

// section is one section's atoms, its rune count, and whether it ends in a cut.
type section struct {
	atoms []atom
	n     int
	cut   bool
}

func (s *section) add(as ...atom) {
	for _, a := range as {
		s.atoms = append(s.atoms, a)
		s.n += len(a)
	}
}

// cutAt returns s's longest atom prefix of at most maxCut runes followed by …, and the rest.
func cutAt(as []atom) (section, []atom) {
	var s section
	k := 0
	for ; k < len(as) && s.n+len(as[k]) <= maxCut; k++ {
		s.add(as[k])
	}
	s.add(ellipsis)
	s.cut = true
	return s, as[k:]
}

// sections cuts the mrkdwn text into at most ten sections of at most 3000 runes (§3.2): lines
// packed greedily, joined by \n; a line that does not fit alone is cut at its last atom boundary
// within 2999 runes plus …, its rest starting the next section; text left after the tenth cuts
// the tenth the same way. An empty text is one section, _No details_.
func sections(text string) []string {
	text = strings.TrimRight(text, "\n")
	if strings.TrimSpace(text) == "" {
		return []string{noDetails}
	}
	var secs []section
	var cur section
	started, leftover := false, false
	emit := func() {
		secs = append(secs, cur)
		cur, started = section{}, false
	}
lines:
	for _, line := range strings.Split(text, "\n") {
		as := atomsOf([]rune(line))
		for {
			n := 0
			for _, a := range as {
				n += len(a)
			}
			if started && cur.n+1+n <= maxSection {
				cur.add(newline)
				cur.add(as...)
				break
			}
			if started {
				emit()
			}
			if len(secs) == maxSections {
				leftover = true
				break lines
			}
			if n <= maxSection {
				cur, started = section{}, true
				cur.add(as...)
				break
			}
			cur, as = cutAt(as)
			emit()
			if len(as) == 0 {
				break
			}
		}
	}
	if started {
		emit()
	}
	if leftover {
		if last := &secs[len(secs)-1]; !last.cut {
			if last.n <= maxCut {
				last.add(ellipsis)
				last.cut = true
			} else {
				*last, _ = cutAt(last.atoms)
			}
		}
	}
	out := make([]string, 0, len(secs))
	for _, s := range secs {
		var b strings.Builder
		for _, a := range s.atoms {
			b.WriteString(string(a))
		}
		if t := b.String(); strings.TrimSpace(t) != "" {
			out = append(out, t)
		}
	}
	if len(out) == 0 {
		return []string{noDetails}
	}
	return out
}

func indexRune(rs []rune, r rune) int {
	for i, x := range rs {
		if x == r {
			return i
		}
	}
	return -1
}

func hasPrefix(rs []rune, p string) bool {
	pr := []rune(p)
	if len(rs) < len(pr) {
		return false
	}
	for i := range pr {
		if rs[i] != pr[i] {
			return false
		}
	}
	return true
}
