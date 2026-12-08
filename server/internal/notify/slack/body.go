package slack

import (
	"bytes"
	"context"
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
	ctx := dc.Ctx
	if ctx == nil {
		ctx = context.Background()
	}
	secs, left, err := sectionsLeft(ctx, rn.Body)
	if err != nil {
		return notify.RenderResult{}, err
	}
	// The section limit dropped the text's tail: the message is rendered again over the longest
	// prefix of the alerts whose text fits (fittingPrefix), so every alert the message names is a
	// member of it and none beyond (#576 review r2 R2-3: Kept is what the body carries).
	kept, fallback := len(rn.Alerts), rn.Fallback
	cut := left
	if left && rn.Rerender != nil {
		k, t, ss, fb, fits, err := fittingPrefix(ctx, rn)
		if err != nil {
			return notify.RenderResult{}, err
		}
		kept, fallback, secs, cut = k, fb, ss, !fits
		if title = t; strings.TrimSpace(title) == "" {
			title = fallbackTitle
		}
	}
	blocks := make([]wireBlock, 0, len(secs))
	for _, s := range secs {
		blocks = append(blocks, wireBlock{Type: "section", Text: wireText{Type: "mrkdwn", Text: s}})
	}
	shown := *rn
	shown.Alerts = rn.Alerts[:kept]
	b := wireBody{Text: escape(title), Attachments: []wireAttachment{{Color: colourOf(&shown), Blocks: blocks}}}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(&b); err != nil {
		return notify.RenderResult{}, err
	}
	return notify.RenderResult{Body: bytes.TrimSuffix(buf.Bytes(), []byte("\n")), Fallback: fallback, Kept: kept, Cut: cut}, nil
}

// maxPrefixTries bounds the downward search of fittingPrefix (each try is one render within the
// template budgets).
const maxPrefixTries = 64

// fittingPrefix renders the message over the longest prefix of rn.Alerts whose text fits in the
// ten sections (review r3 R3-2): it tries n−1, n−2, … downward and takes the first that fits, so
// a template that depends on the number of alerts (len .Alerts) is honoured. Past
// maxPrefixTries renders it falls back to a binary search over the shorter prefixes left, which
// assumes a longer prefix never fits where a shorter one does not: best-effort for such
// templates over more than 64 alerts. When not even the empty prefix fits, the empty render's text
// is cut as sections cuts it. It returns the prefix length, the title, the sections and the
// fallback code of that render, and whether it fits (false: the empty render, cut).
func fittingPrefix(ctx context.Context, rn *notify.RenderedNotification) (int, string, []string, string, bool, error) {
	try := func(k int) (bool, string, []string, string, error) {
		t, x, fb, err := rn.Rerender(rn.Alerts[:k])
		if err != nil {
			return false, "", nil, "", err
		}
		ss, left, err := sectionsLeft(ctx, x)
		return !left, t, ss, fb, err
	}
	n := len(rn.Alerts)
	low := max(n-1-maxPrefixTries, -1) // the downward search tries n−1 … low+1
	for k := n - 1; k > low; k-- {
		ok, t, ss, fb, err := try(k)
		if err != nil {
			return 0, "", nil, "", false, err
		}
		if ok {
			return k, t, ss, fb, true, nil
		}
	}
	// Best-effort past the cap: the largest k in [0, low] that fits by binary search.
	best, bt, bss, bfb := -1, "", []string(nil), ""
	for lo, hi := 0, low; lo <= hi; {
		k := (lo + hi) / 2
		ok, t, ss, fb, err := try(k)
		if err != nil {
			return 0, "", nil, "", false, err
		}
		if ok {
			best, bt, bss, bfb, lo = k, t, ss, fb, k+1
		} else {
			hi = k - 1
		}
	}
	if best >= 0 {
		return best, bt, bss, bfb, true, nil
	}
	// No prefix fits: the empty render, cut.
	_, t, ss, fb, err := try(0)
	return 0, t, ss, fb, false, err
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
	linkOnly = atom("[link]")
	entities = [][]rune{[]rune("&amp;"), []rune("&lt;"), []rune("&gt;")}
)

// ctxCheckEvery is how many atoms are produced between two checks of the render's context.
const ctxCheckEvery = 4096

// tokenizer yields a line's atoms in one linear pass: a link to the next > on the line, an
// entity, a code span to the next backtick on the line, else one rune (with entitiesOnly, only
// entities: a degraded code span's inner text). The next > and backtick are found by forward
// pointers that never move back, so an unmatched < or backtick costs one scan of the line in all,
// not one per occurrence. An atom over 2999 runes is degraded: a link to its label after | (or
// [link]), a code span to its inner text; their atoms are produced by a nested tokenizer.
type tokenizer struct {
	line         []rune
	i            int
	entitiesOnly bool
	gt, tick     int // the next > and backtick at or after the scan point; -1 none left
	gtAt, tickAt int // where the scans for them stand
	sub          *tokenizer
	pending      atom // [link], emitted once
}

func newTokenizer(line []rune, entitiesOnly bool) *tokenizer {
	return &tokenizer{line: line, entitiesOnly: entitiesOnly, gt: -2, tick: -2}
}

// nextIndex returns the first index ≥ from of r, advancing the pointer (pos, at) monotonically.
func (t *tokenizer) nextIndex(r rune, pos, at *int, from int) int {
	if *pos == -1 || (*pos >= from) {
		return *pos
	}
	k := max(*at, from)
	for ; k < len(t.line) && t.line[k] != r; k++ {
	}
	*at = k
	if k == len(t.line) {
		*pos = -1
	} else {
		*pos = k
	}
	return *pos
}

// next returns the next atom, or nil at the end of the line.
func (t *tokenizer) next() atom {
	for {
		if t.pending != nil {
			a := t.pending
			t.pending = nil
			return a
		}
		if t.sub != nil {
			if a := t.sub.next(); a != nil {
				return a
			}
			t.sub = nil
		}
		if t.i >= len(t.line) {
			return nil
		}
		i := t.i
		end := i + 1
		switch r := t.line[i]; {
		case r == '<' && !t.entitiesOnly:
			if j := t.nextIndex('>', &t.gt, &t.gtAt, i+1); j >= 0 {
				end = j + 1
			}
		case r == '`' && !t.entitiesOnly:
			if j := t.nextIndex('`', &t.tick, &t.tickAt, i+1); j >= 0 {
				end = j + 1
			}
		case r == '&':
			for _, e := range entities {
				if hasPrefix(t.line[i:], e) {
					end = i + len(e)
				}
			}
		}
		t.i = end
		a := atom(t.line[i:end])
		if len(a) <= maxCut {
			return a
		}
		inner := a[1 : len(a)-1]
		switch a[0] {
		case '<':
			if j := indexRune(inner, '|'); j >= 0 {
				t.sub = newTokenizer(inner[j+1:], false)
			} else {
				t.pending = linkOnly
			}
		case '`':
			t.sub = newTokenizer(inner, true)
		}
	}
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

// stream buffers a line's atoms ahead of the packer: only as many as a decision needs.
type stream struct {
	ctx      context.Context
	tok      *tokenizer
	buf      []atom
	n        int // runes in buf
	done     bool
	produced int
}

// fill pulls atoms until buf holds more than limit runes or the line ends.
func (s *stream) fill(limit int) error {
	for !s.done && s.n <= limit {
		a := s.tok.next()
		if a == nil {
			s.done = true
			break
		}
		s.buf = append(s.buf, a)
		s.n += len(a)
		if s.produced++; s.produced%ctxCheckEvery == 0 {
			if err := s.ctx.Err(); err != nil {
				return err
			}
		}
	}
	return nil
}

// cut takes the longest atom prefix of at most maxCut runes, followed by …, off the buffer.
func (s *stream) cut() section {
	var sec section
	k := 0
	for ; k < len(s.buf) && sec.n+len(s.buf[k]) <= maxCut; k++ {
		sec.add(s.buf[k])
	}
	sec.add(ellipsis)
	sec.cut = true
	s.buf = s.buf[k:]
	s.n -= sec.n - 1
	return sec
}

// cutAt returns the longest atom prefix of as of at most maxCut runes followed by ….
func cutAt(as []atom) section {
	s := &stream{buf: as, done: true}
	return s.cut()
}

// sections cuts the mrkdwn text into at most ten sections of at most 3000 runes (§3.2): lines
// packed greedily, joined by \n; a line that does not fit alone is cut at its last atom boundary
// within 2999 runes plus …, its rest starting the next section; text left after the tenth cuts
// the tenth the same way, and nothing after that is read. An empty text is one section,
// _No details_. The work is linear in the text read; ctx ends it.
func sections(ctx context.Context, text string) ([]string, error) {
	out, _, err := sectionsLeft(ctx, text)
	return out, err
}

// sectionsLeft is sections, and reports whether the section limit left text out (the tail
// after the tenth section).
func sectionsLeft(ctx context.Context, text string) ([]string, bool, error) {
	text = strings.TrimRight(text, "\n")
	if strings.TrimSpace(text) == "" {
		return []string{noDetails}, false, nil
	}
	var secs []section
	var cur section
	started, leftover := false, false
	emit := func() {
		secs = append(secs, cur)
		cur, started = section{}, false
	}
	rest := text
lines:
	for more := true; more; {
		var line string
		line, rest, more = strings.Cut(rest, "\n")
		if err := ctx.Err(); err != nil {
			return nil, false, err
		}
		st := &stream{ctx: ctx, tok: newTokenizer([]rune(line), false)}
		for {
			if err := st.fill(maxSection); err != nil {
				return nil, false, err
			}
			if started && st.done && cur.n+1+st.n <= maxSection {
				cur.add(newline)
				cur.add(st.buf...)
				break
			}
			if started {
				emit()
			}
			if len(secs) == maxSections {
				leftover = true
				break lines
			}
			if st.done && st.n <= maxSection {
				cur, started = section{}, true
				cur.add(st.buf...)
				break
			}
			cur = st.cut()
			emit()
			if err := st.fill(0); err != nil {
				return nil, false, err
			}
			if st.done && len(st.buf) == 0 {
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
				*last = cutAt(last.atoms)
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
		return []string{noDetails}, leftover, nil
	}
	return out, leftover, nil
}

func indexRune(rs []rune, r rune) int {
	for i, x := range rs {
		if x == r {
			return i
		}
	}
	return -1
}

func hasPrefix(rs []rune, p []rune) bool {
	if len(rs) < len(p) {
		return false
	}
	for i := range p {
		if rs[i] != p[i] {
			return false
		}
	}
	return true
}
