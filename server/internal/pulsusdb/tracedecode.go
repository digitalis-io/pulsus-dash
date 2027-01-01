package pulsusdb

import (
	"math"
	"slices"
	"strconv"
	"strings"

	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
)

// The decoders of the bodies of the search over traces. Each reads through the request's
// upstreamDecoder, so every string is redacted; none holds more than the result it returns.

// decodeObject reads one JSON object, calling member for each key (member reads the value), and
// then the end of the body.
func decodeObject(d *upstreamDecoder, member func(key string) error) error {
	if err := members(d, member); err != nil {
		return err
	}
	if k, err := d.Next(); err != nil || k != tokEOF {
		return orProtocol(err)
	}
	return nil
}

// objectOrNull reads the next value, which must be an object (its members go to member) or null.
func objectOrNull(d *upstreamDecoder, member func(key string) error) error {
	k, err := d.Next()
	switch {
	case err != nil:
		return err
	case k == tokNull:
		return nil
	case k != tokObjStart:
		return protocolError()
	}
	return membersOpen(d, member)
}

// readInt reads the next value, a JSON integer or a decimal string, as an int64.
func readInt(d *upstreamDecoder) (int64, error) {
	k, err := d.Next()
	if err != nil {
		return 0, err
	}
	var text string
	switch k {
	case tokString:
		text = d.String()
	case tokNumber:
		if text, err = d.Number(); err != nil {
			return 0, err
		}
	default:
		return 0, protocolError()
	}
	v, err := strconv.ParseInt(text, 10, 64)
	if err != nil {
		return 0, protocolError()
	}
	return v, nil
}

// readString reads the next value, a string or null (""), uncut.
func readString(d *upstreamDecoder) (string, error) {
	k, err := d.Next()
	switch {
	case err != nil:
		return "", err
	case k == tokNull:
		return "", nil
	case k != tokString:
		return "", protocolError()
	}
	return d.String(), nil
}

// traceID is id in lower case and 32 digits; false when it isn't 1 to 32 hex digits.
func traceID(id string) (string, bool) {
	if id == "" || len(id) > 32 {
		return "", false
	}
	id = strings.ToLower(id)
	for i := 0; i < len(id); i++ {
		if c := id[i]; (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return "", false
		}
	}
	return strings.Repeat("0", 32-len(id)) + id, true
}

// jobCount is the metrics member of a search or metrics body: fewer completed jobs than planned
// means the search stopped early.
type jobCount struct{ total, completed int64 }

func (j *jobCount) read(d *upstreamDecoder) error {
	return objectOrNull(d, func(key string) error {
		var err error
		switch key {
		case "totalJobs":
			j.total, err = readInt(d)
		case "completedJobs":
			j.completed, err = readInt(d)
		default:
			err = skipValue(d)
		}
		return err
	})
}

// mark records a stopped search in b: truncated, with the warning.
func (j *jobCount) mark(b *compBuilder) {
	if j.total > j.completed {
		b.c.Truncated, b.c.Stopped = true, true
		b.c.Warnings = append(b.c.Warnings, jobsCut)
	}
}

// readSummary reads one trace of a search, its '{' read. A step says whether it failed by the attribute `status`, when the query
// asked for it (asked).
func readSummary(d *upstreamDecoder, asked bool) (TraceSummary, error) {
	var s TraceSummary
	var ms, longest, matched int64
	hasID, failed, told := false, false, int64(0)
	step := func() error {
		var status string
		agreed := asked
		var began, took int64
		err := membersOpen(d, func(key string) error {
			switch key {
			case "startTimeUnixNano":
				var err error
				began, err = readInt(d)
				return err
			case "durationNanos":
				var err error
				took, err = readInt(d)
				longest = max(longest, took)
				return err
			case "attributes":
				return eachElement(d, func() error {
					l, _, err := readAttribute(d)
					if l.Name == "status" {
						agreed = agreed && (status == "" || status == l.Value)
						status = l.Value
					}
					return err
				}, tokObjStart)
			}
			return skipValue(d)
		})
		if s.FoundNs == 0 {
			s.FoundNs, s.FoundFor = max(0, began), max(0, took)
		}
		if agreed && (status == "unset" || status == "ok" || status == "error") {
			told++
			failed = failed || status == "error"
		}
		return err
	}
	err := membersOpen(d, func(key string) error {
		var err error
		var text string
		switch key {
		case "traceID":
			if text, err = readString(d); err == nil {
				if s.TraceID, hasID = traceID(text); !hasID {
					err = protocolError()
				}
			}
		case "rootTraceName":
			text, err = readString(d)
			s.Name = cutData(text)
		case "startTimeUnixNano":
			s.StartNs, err = readInt(d)
			s.StartNs = max(0, s.StartNs)
		case "durationMs":
			ms, err = readInt(d)
			ms = min(max(0, ms), maxGridMs)
		case "spanSets":
			err = eachElement(d, func() error {
				return membersOpen(d, func(key string) error {
					switch key {
					case "matched":
						n, err := readInt(d)
						matched += min(max(n, 0), math.MaxInt32)
						return err
					case "spans":
						return eachElement(d, step, tokObjStart)
					}
					return skipValue(d)
				})
			}, tokObjStart)
		default:
			err = skipValue(d)
		}
		return err
	})
	if err != nil {
		return s, err
	}
	if !hasID {
		return s, protocolError()
	}
	s.Matched = int(min(matched, math.MaxInt32))
	s.DurationNs = max(ms*1e6, longest)
	switch {
	case failed:
		s.Failed = FailedYes
	case told > 0 && told >= matched:
		s.Failed = FailedNo
	}
	return s, nil
}

// metricsDecoder places the series of a TraceQL metrics body on the grid.
type metricsDecoder struct {
	grid    Grid
	max     int     // points of all series
	ofSteps bool    // a sample without a value has no number
	time    bool    // the numbers are durations
	unsaid  bool    // a sample had no value, and its number may be 0
	left    bool    // a series was left out
	ts      []int64 // the grid timestamps, shared by every series
	emitted int     // grid points of the series kept
	out     []*TraceSeries
}

// series reads the series array, up to the first series that would pass the points limit.
func (m *metricsDecoder) series(d *upstreamDecoder, b *compBuilder) error {
	n := m.grid.points()
	return eachElement(d, func() error {
		if m.emitted+n > m.max {
			b.pointsCut, b.lim.MaxPoints = true, m.max
			return errEnough
		}
		if m.ts == nil {
			m.ts = make([]int64, n)
			for i := range m.ts {
				m.ts[i] = m.grid.Start + int64(i)*m.grid.Step
			}
		}
		s := &TraceSeries{Series: Series{Timestamps: m.ts, Values: make([]float64, n), Present: make([]bool, n)}}
		var labels []typedLabel
		named := true // each label is one that a query can name
		err := membersOpen(d, func(key string) error {
			switch key {
			case "labels":
				return eachElement(d, func() error {
					l, typ, err := readAttribute(d)
					named = named && typ != ""
					labels = append(labels, typedLabel{l, labelType(l.Name, typ)})
					return err
				}, tokObjStart)
			case "samples":
				return eachElement(d, func() error { return m.sample(d, b, &s.Series) }, tokObjStart)
			}
			return skipValue(d)
		})
		if err != nil {
			return err
		}
		if !named {
			m.left = true
			return nil
		}
		s.label(labels)
		m.emitted += n
		m.out = append(m.out, s)
		return nil
	}, tokObjStart)
}

type typedLabel struct {
	Label
	typ string
}

// labelType is the type of a label's value: those of `kind` and `status` are keywords, which the source writes as text.
func labelType(name, typ string) string {
	switch name {
	case "kind", "status", "span:kind", "span:status":
		return "keyword"
	}
	return typ
}

// label gives s its labels, sorted by name, and its key. A type that isn't text is part of the key, and so is a
// value's uncut text.
func (s *TraceSeries) label(ls []typedLabel) {
	slices.SortFunc(ls, func(a, b typedLabel) int {
		if c := strings.Compare(a.Name, b.Name); c != 0 {
			return c
		}
		return strings.Compare(a.Value, b.Value)
	})
	keyed := make([]Label, len(ls))
	s.Labels, s.Types = make([]Label, len(ls)), make([]string, len(ls))
	for i, l := range ls {
		keyed[i] = l.Label
		if l.typ != "string" {
			keyed[i].Value = l.typ + "\x00" + l.Value
		}
		s.Labels[i], s.Types[i] = Label{Name: cutData(l.Name), Value: cutData(l.Value)}, l.typ
	}
	s.Key = keyhash.Labels(keyed)
}

// mark says in b what the numbers leave open: series that were left out, and values that the source didn't write.
func (m *metricsDecoder) mark(b *compBuilder) {
	if m.left {
		b.c.Truncated = true
		b.c.Warnings = append(b.c.Warnings, seriesLeft)
	}
	if m.unsaid {
		b.c.Infos = append(b.c.Infos, noValueInfo)
	}
}

// sample places one sample, its '{' read: on the grid and not repeated, else KindProtocol.
func (m *metricsDecoder) sample(d *upstreamDecoder, b *compBuilder, s *Series) error {
	var ms int64
	var v float64
	hasTs, hasValue := false, false
	err := membersOpen(d, func(key string) error {
		switch key {
		case "timestampMs":
			var err error
			ms, err = readInt(d)
			hasTs = true
			return err
		case "value":
			var err error
			v, hasValue, err = readFloat(d)
			return err
		}
		return skipValue(d)
	})
	if err != nil {
		return err
	}
	g := m.grid
	if !hasTs || ms < g.Start || ms > g.End || (ms-g.Start)%g.Step != 0 {
		return protocolError()
	}
	j := (ms - g.Start) / g.Step
	if s.Present[j] {
		return protocolError()
	}
	if !hasValue && m.ofSteps {
		m.unsaid = m.unsaid || !m.time
		return nil
	}
	s.Values[j], s.Present[j] = v, true
	// The source fills a count with zeros to the end, which is no news of data.
	if v != 0 && ms > b.c.NewestSampleMs {
		b.c.NewestSampleMs = ms
	}
	return nil
}

// readFloat reads the next value, a number, a string such as "NaN", or null (false).
func readFloat(d *upstreamDecoder) (float64, bool, error) {
	k, err := d.Next()
	switch {
	case err != nil:
		return 0, false, err
	case k == tokNull:
		return 0, false, nil
	case k == tokString:
		v, err := d.Sample()
		return v, err == nil, err
	}
	text, err := d.Number()
	if err != nil {
		return 0, false, err
	}
	v, err := strconv.ParseFloat(text, 64)
	if err != nil {
		return 0, false, protocolError()
	}
	return v, true, nil
}

// readAttribute reads one {key, value} of a series or a step, its '{' read, and the type of its value: string, int,
// float or bool, or "" for any other, whose text isn't read.
func readAttribute(d *upstreamDecoder) (l Label, typ string, err error) {
	err = membersOpen(d, func(key string) error {
		switch key {
		case "key":
			var err error
			l.Name, err = readString(d)
			return err
		case "value":
			return objectOrNull(d, func(key string) error {
				var err error
				l.Value, typ, err = readScalar(d, key)
				return err
			})
		}
		return skipValue(d)
	})
	return l, typ, err
}

// readScalar reads the member key of an AnyValue: its text and type, "" for one that isn't a scalar.
func readScalar(d *upstreamDecoder, key string) (text, typ string, err error) {
	switch key {
	case "stringValue":
		text, err = readString(d)
		return text, "string", err
	case "intValue":
		v, err := readInt(d)
		return strconv.FormatInt(v, 10), "int", err
	case "doubleValue":
		v, ok, err := readFloat(d)
		if err == nil && !ok {
			err = protocolError()
		}
		return strconv.FormatFloat(v, 'f', -1, 64), "float", err
	case "boolValue":
		k, err := d.Next()
		if err == nil && k != tokBool {
			err = protocolError()
		}
		return strconv.FormatBool(d.Bool()), "bool", err
	}
	return "", "", skipValue(d)
}

// readTagScope reads one {name, tags} scope, its '{' read, and answers its first most attributes if keep takes it.
func readTagScope(d *upstreamDecoder, b *compBuilder, keep func(string) bool, most int) ([]TraceTag, error) {
	name := ""
	var keys []string
	cut, long := false, false
	err := membersOpen(d, func(key string) error {
		switch key {
		case "name":
			var err error
			name, err = readString(d)
			return err
		case "tags":
			return eachElement(d, func() error {
				switch k := d.String(); {
				case k == "" || len(k) > maxTagKey:
					long = true
				case len(keys) >= most:
					cut = true
				default:
					keys = append(keys, k)
				}
				return nil
			}, tokString)
		}
		return skipValue(d)
	})
	if err != nil || !keep(name) {
		return nil, err
	}
	b.c.Truncated = b.c.Truncated || cut || long
	if long && !slices.Contains(b.c.Warnings, tagsLeft) {
		b.c.Warnings = append(b.c.Warnings, tagsLeft)
	}
	out := make([]TraceTag, len(keys))
	for i, k := range keys {
		out[i] = TraceTag{name, k}
	}
	return out, nil
}

// readTagValue reads one {type, value} value, its '{' read; false when no query can name it as it is: it is too long, or
// of a type that TraceQL doesn't have.
func readTagValue(d *upstreamDecoder, keyword bool) (v TraceValue, ok bool, err error) {
	err = membersOpen(d, func(key string) error {
		var err error
		switch key {
		case "type":
			v.Type, err = readString(d)
		case "value":
			var k tokenKind
			if k, err = d.Next(); err != nil {
				return err
			}
			switch k {
			case tokString:
				v.Value = d.String()
			case tokNumber:
				v.Value, err = d.Number()
			case tokBool:
				v.Value = strconv.FormatBool(d.Bool())
			case tokNull:
			default:
				return protocolError()
			}
		default:
			err = skipValue(d)
		}
		return err
	})
	if v.Type == "double" {
		v.Type = "float"
	}
	if keyword {
		v.Type = "keyword"
	}
	switch v.Type {
	case "string", "int", "float", "bool", "duration", "keyword":
		ok = len(v.Value) <= maxDataString
	}
	return v, ok, err
}
