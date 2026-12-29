package pulsusdb

import (
	"bufio"
	"context"
	"slices"
	"strconv"
	"strings"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// FieldSource says where a field of a log line comes from, so how a query names it (T07-033).
type FieldSource string

// The sources of a field.
const (
	SourceLabel    FieldSource = "label"    // a stream label: a matcher in {…}
	SourceMetadata FieldSource = "metadata" // structured metadata: a label filter, without a parser
	SourceQuery    FieldSource = "query"    // the query's own stages extract it already
	SourceLine     FieldSource = "line"     // in the text of the line: a filter after one of the parsers
)

// FieldParser is the LogQL parser that finds a field in a line's text; "" for none.
type FieldParser string

// The parsers.
const (
	ParserJSON   FieldParser = "json"
	ParserLogfmt FieldParser = "logfmt"
)

// LogField is one field of one line. Name is what LogQL calls it after the parser; Path is where it
// is in the line (JSON: the keys; logfmt: the one key), nil without a parser.
type LogField struct {
	Name   string
	Source FieldSource
	Parser FieldParser
	Path   []string
	Value  string
}

// SampleQuery reads at most Limit of the newest lines of (LoNs, HiNs]: one request, whatever it finds.
type SampleQuery struct {
	Query        string // sent byte for byte
	LoNs, HiNs   int64
	Limit        int   // 1..MaxLogLimit
	MaxBodyBytes int64 // more is the refusal IsBodyCap reports
}

// SampleLine is the fields of one line, each never empty in value and once per name. Partial: the text
// was too long, or had too many fields or too deep ones, to read all of them; labels and metadata are complete.
type SampleLine struct {
	Fields  []LogField
	Partial bool
}

// LogSample is the lines read.
type LogSample struct {
	Lines        []SampleLine
	Completeness Completeness
}

// Bounds of the fields read from one line.
const (
	maxLineFields = 200
	maxFieldDepth = 10
	maxFieldName  = 256
	sampleStepMs  = 60_000 // a line query has no use for a step, but the route wants one
)

// LogSample runs one log query_range request and returns the fields of its lines. The lines themselves
// don't leave the package; values are redacted as lines are, and again after a parser undid their escapes.
func (c *Client) LogSample(ctx context.Context, rc *core.RequestCtx, q SampleQuery) (*LogSample, error) {
	if q.LoNs < 0 || q.LoNs >= q.HiNs || q.Limit < 1 || q.Limit > MaxLogLimit {
		return nil, protocolError()
	}
	p := &pager{c: c, ctx: ctx, rc: rc, q: LogRangeQuery{Query: q.Query, Grid: Grid{Step: sampleStepMs}, Direction: Backward, MaxBodyBytes: q.MaxBodyBytes}}
	lr, _, err := p.fetch(q.LoNs, q.HiNs, q.Limit, false)
	if err != nil {
		return nil, err
	}
	cred, err := c.credential(ctx, rc)
	if err != nil {
		return nil, err
	}
	out := &LogSample{Lines: make([]SampleLine, 0, len(lr.entries)), Completeness: lr.comp}
	lines := newLineReader(newRedactor(rc.Tenant.Binding, cred))
	for _, e := range lr.entries {
		out.Lines = append(out.Lines, lines.read(lr.streams[e.stream].labels, e))
	}
	return out, nil
}

// PerTenant is how many interactive calls one tenant binding may have in flight.
func (c *Client) PerTenant() int { return c.o.TenantConcurrency }

// lineReader finds the fields of lines; it is reused from line to line.
type lineReader struct {
	red  redactor
	text strings.Reader
	buf  *bufio.Reader
	out  []LogField
	seen map[string]bool
	own  int  // fields of the line's text so far
	lost bool // some of them were passed over for a bound
}

func newLineReader(red redactor) *lineReader {
	return &lineReader{red: red, buf: bufio.NewReader(nil), seen: map[string]bool{}}
}

func (l *lineReader) read(labels []Label, e decodedEntry) SampleLine {
	l.lost = e.cut
	fields := l.fields(labels, e)
	return SampleLine{Fields: fields, Partial: l.lost}
}

func (l *lineReader) fields(labels []Label, e decodedEntry) []LogField {
	l.out, l.own = make([]LogField, 0, len(labels)+len(e.meta)+len(e.parsed)), 0
	clear(l.seen)
	for _, s := range []struct {
		ls     []Label
		source FieldSource
	}{{labels, SourceLabel}, {e.meta, SourceMetadata}, {e.parsed, SourceQuery}} {
		for _, x := range s.ls {
			// __error__ and its details are about the parsing, not of the line.
			if x.Value == "" || l.seen[x.Name] || strings.HasPrefix(x.Name, "__") {
				continue
			}
			l.seen[x.Name] = true
			l.out = append(l.out, LogField{Name: x.Name, Source: s.source, Value: x.Value})
		}
	}
	if e.cut {
		return l.out // the rest of the line isn't here: neither parser would read it as the database does
	}
	taken := len(l.out)
	// A label or metadata of the same name keeps it, and a parser's field is then called <name>_extracted;
	// what the query extracted itself is there already.
	outer := func(name string) bool {
		return slices.ContainsFunc(l.out[:taken], func(f LogField) bool { return f.Name == name && f.Source != SourceQuery })
	}
	add := func(p FieldParser, name string, path []string, value string) {
		if value == "" || name == "" {
			return
		}
		if len(name) > maxFieldName || l.own >= maxLineFields {
			l.lost = true
			return
		}
		if outer(name) {
			name += "_extracted"
		}
		if l.seen[name] {
			return
		}
		l.seen[name] = true
		l.own++
		l.out = append(l.out, LogField{Name: name, Source: SourceLine, Parser: p, Path: path, Value: value})
	}
	line := strings.TrimSpace(e.line)
	if strings.HasPrefix(line, "{") {
		if !l.json(line, add) {
			l.out, l.lost = l.out[:taken], false // not JSON after all: the parser finds nothing in it
		}
		return l.out
	}
	l.logfmt(line, add)
	return l.out
}

type addField func(p FieldParser, name string, path []string, value string)

// json reads the members of an object as LogQL's json stage does: nested ones joined by "_", every
// other character "_", lists and nulls left out, the first of two equal names kept.
func (l *lineReader) json(line string, add addField) bool {
	l.text.Reset(line)
	l.buf.Reset(&l.text)
	d := &upstreamDecoder{r: l.buf, red: l.red}
	if k, err := d.Next(); err != nil || k != tokObjStart {
		return false
	}
	if err := l.jsonMembers(d, "", nil, add); err != nil {
		return false
	}
	k, err := d.Next()
	return err == nil && k == tokEOF
}

func (l *lineReader) jsonMembers(d *upstreamDecoder, prefix string, path []string, add addField) error {
	for {
		k, err := d.Next()
		if err != nil {
			return err
		}
		if k == tokObjEnd {
			return nil
		}
		key := d.String()
		name := fieldName(key, prefix == "")
		if prefix != "" {
			name = prefix + "_" + name
		}
		at := append(slices.Clip(path), key)
		if k, err = d.Next(); err != nil {
			return err
		}
		switch k {
		case tokObjStart:
			if len(at) >= maxFieldDepth {
				l.lost = true
				err = d.Skip()
			} else {
				err = l.jsonMembers(d, name, at, add)
			}
			if err != nil {
				return err
			}
		case tokArrStart:
			if err := d.Skip(); err != nil {
				return err
			}
		case tokString:
			add(ParserJSON, name, at, d.String())
		case tokNumber:
			n, _ := d.Number()
			add(ParserJSON, name, at, n)
		case tokBool:
			add(ParserJSON, name, at, strconv.FormatBool(d.Bool()))
		}
	}
}

// fieldName is a key as a label name: every byte outside [A-Za-z0-9_] is "_", and first adds one
// before a digit at the start.
func fieldName(key string, first bool) string {
	ok := func(c byte) bool {
		return c == '_' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9'
	}
	var b strings.Builder
	if first && key != "" && key[0] >= '0' && key[0] <= '9' {
		b.WriteByte('_')
	}
	for _, r := range key {
		if r < 0x80 && ok(byte(r)) { //nolint:gosec // ASCII
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	return b.String()
}

// logfmt reads key=value pairs. The database's stage takes any text; here at least half of the words
// must be pairs, else prose with one "=" in it would show as fields.
func (l *lineReader) logfmt(line string, add addField) {
	type pair struct{ key, value string }
	var pairs []pair
	words := 0
	for i := 0; i < len(line); {
		if line[i] <= ' ' {
			i++
			continue
		}
		words++
		start := i
		for i < len(line) && line[i] > ' ' && line[i] != '=' && line[i] != '"' {
			i++
		}
		key := line[start:i]
		if i >= len(line) || line[i] != '=' || !logfmtKey(key) {
			for i < len(line) && line[i] > ' ' {
				i++
			}
			continue
		}
		i++
		value := ""
		if i < len(line) && line[i] == '"' {
			end := i + 1
			for end < len(line) && line[end] != '"' {
				if line[end] == '\\' {
					end++
				}
				end++
			}
			if end >= len(line) {
				break // the quote isn't closed
			}
			v, err := strconv.Unquote(line[i : end+1])
			if err != nil {
				v = line[i+1 : end]
			}
			value, i = v, end+1
		} else {
			from := i
			for i < len(line) && line[i] > ' ' {
				i++
			}
			value = line[from:i]
		}
		pairs = append(pairs, pair{key, value})
	}
	if 2*len(pairs) < words {
		return
	}
	for _, p := range pairs {
		add(ParserLogfmt, fieldName(p.key, true), []string{p.key}, l.red.redact(p.value))
	}
}

// logfmtKey reports whether s reads as a key: a letter or "_", then letters, digits and "_.-/@".
func logfmtKey(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		letter := c == '_' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z'
		inner := c >= '0' && c <= '9' || strings.IndexByte("_.-/@", c) >= 0
		if !letter && (i == 0 || !inner) {
			return false
		}
	}
	return s != ""
}
