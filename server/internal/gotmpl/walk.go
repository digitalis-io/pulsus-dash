package gotmpl

import (
	"math"
	"strconv"
	"time"
	"unicode/utf8"
)

// sink is where a walk writes: a charged value buffer, the output, or a counter.
type sink interface {
	Write(p []byte) (int, error)
	WriteString(s string) (int, error)
}

// counter counts the bytes and runes a formatter would write (printf's first pass).
type counter struct{ n, runes int }

func (w *counter) Write(p []byte) (int, error) {
	w.n += len(p)
	w.runes += utf8.RuneCount(p)
	return len(p), nil
}

func (w *counter) WriteString(s string) (int, error) {
	w.n += len(s)
	w.runes += utf8.RuneCountInString(s)
	return len(s), nil
}

// builderSink writes into an exactly sized builder whose bytes were charged.
type builderSink struct {
	b interface {
		WriteString(string) (int, error)
		Write([]byte) (int, error)
	}
}

func (w builderSink) Write(p []byte) (int, error)       { return w.b.Write(p) }
func (w builderSink) WriteString(s string) (int, error) { return w.b.WriteString(s) }

// The time layout of fmt's %v of a time.Time (its String without a monotonic reading).
const timeLayout = "2006-01-02 15:04:05.999999999 -0700 MST"

// writeTime writes t as fmt prints it.
func writeTime(c *Call, w sink, t time.Time) error {
	b := t.AppendFormat(c.num[:0], timeLayout)
	_, err := w.Write(b)
	return err
}

// writeInt and writeFloat write a number as %v does.
func writeInt(c *Call, w sink, n int64) error {
	_, err := w.Write(strconv.AppendInt(c.num[:0], n, 10))
	return err
}

func writeFloat(c *Call, w sink, f float64) error {
	_, err := w.Write(strconv.AppendFloat(c.num[:0], f, 'g', -1, 64))
	return err
}

// fmtValue writes v as fmt's %v: containers in brackets, maps sorted, structs in braces. A
// container's elements are visited (shared ones on every visit) one walk level deeper.
func fmtValue(c *Call, w sink, v any) error { return fmtAt(c, w, v, 0) }

// fmtAt is fmtValue at a formatting depth (0: an operand itself), tracked apart from the
// budget's walk depth.
func fmtAt(c *Call, w sink, v any, depth int) error {
	switch x := v.(type) {
	case nil:
		_, err := w.WriteString("<nil>")
		return err
	case string:
		_, err := w.WriteString(x)
		return err
	case HTML:
		_, err := w.WriteString(x.str())
		return err
	case bool:
		s := "false"
		if x {
			s = "true"
		}
		_, err := w.WriteString(s)
		return err
	case int:
		return writeInt(c, w, int64(x))
	case int64:
		return writeInt(c, w, x)
	case float64:
		return writeFloat(c, w, x)
	case time.Time:
		return writeTime(c, w, x)
	}
	if n, ok := listLen(v); ok {
		return fmtSeq(c, w, v, n, depth)
	}
	if isMap(v) {
		return fmtMap(c, w, v, depth)
	}
	if _, ok := v.(Pointer); ok && depth > 0 {
		return errExec // fmt prints a nested pointer as its address
	}
	if s, ok := v.(Struct); ok {
		return fmtStruct(c, w, s, depth)
	}
	return errExec
}

// fmtTop is fmt's %v of one operand of print, printf or join: a pointer to a struct (the root)
// prints as &{…}. An action's value is dereferenced first, so it prints without the &.
func fmtTop(c *Call, w sink, v any) error {
	if _, ok := v.(Pointer); ok {
		if _, err := w.WriteString("&"); err != nil {
			return err
		}
	}
	return fmtValue(c, w, v)
}

func fmtSeq(c *Call, w sink, v any, n, depth int) error {
	if err := c.Enter(); err != nil {
		return err
	}
	defer c.Leave()
	if _, err := w.WriteString("["); err != nil {
		return err
	}
	for i := range n {
		if err := c.Visit(); err != nil {
			return err
		}
		if i > 0 {
			if _, err := w.WriteString(" "); err != nil {
				return err
			}
		}
		if err := fmtAt(c, w, listAt(v, i), depth+1); err != nil {
			return err
		}
	}
	_, err := w.WriteString("]")
	return err
}

func fmtMap(c *Call, w sink, v any, depth int) error {
	if err := c.Enter(); err != nil {
		return err
	}
	defer c.Leave()
	keys, _, err := mapKeys(c, v)
	if err != nil {
		return err
	}
	if _, err := w.WriteString("map["); err != nil {
		return err
	}
	for i, k := range keys {
		if err := c.Visit(); err != nil {
			return err
		}
		if i > 0 {
			if _, err := w.WriteString(" "); err != nil {
				return err
			}
		}
		if _, err := w.WriteString(k); err != nil {
			return err
		}
		if _, err := w.WriteString(":"); err != nil {
			return err
		}
		x, _ := mapGet(v, k)
		if err := fmtAt(c, w, x, depth+1); err != nil {
			return err
		}
	}
	_, err = w.WriteString("]")
	return err
}

func fmtStruct(c *Call, w sink, s Struct, depth int) error {
	if err := c.Enter(); err != nil {
		return err
	}
	defer c.Leave()
	if _, err := w.WriteString("{"); err != nil {
		return err
	}
	for i, name := range s.TmplFields() {
		if err := c.Visit(); err != nil {
			return err
		}
		if i > 0 {
			if _, err := w.WriteString(" "); err != nil {
				return err
			}
		}
		x, err := s.TmplField(c, name, nil)
		if err != nil {
			return err
		}
		if err := fmtAt(c, w, x, depth+1); err != nil {
			return err
		}
	}
	_, err := w.WriteString("}")
	return err
}

// jsonValue writes v as encoding/json would: HTML-safe strings, sorted maps, structs by their
// Go field names, times in RFC 3339, nil slices and maps as null.
func jsonValue(c *Call, w sink, v any) error {
	switch x := v.(type) {
	case nil:
		_, err := w.WriteString("null")
		return err
	case string:
		return jsonString(c, w, x)
	case HTML:
		return jsonString(c, w, x.str())
	case bool:
		s := "false"
		if x {
			s = "true"
		}
		_, err := w.WriteString(s)
		return err
	case int:
		return writeInt(c, w, int64(x))
	case int64:
		return writeInt(c, w, x)
	case float64:
		return jsonFloat(c, w, x)
	case time.Time:
		if y := x.Year(); y < 0 || y > 9999 {
			return errExec
		}
		if _, err := w.WriteString(`"`); err != nil {
			return err
		}
		if _, err := w.Write(x.AppendFormat(c.num[:0], time.RFC3339Nano)); err != nil {
			return err
		}
		_, err := w.WriteString(`"`)
		return err
	case []string:
		if x == nil {
			_, err := w.WriteString("null")
			return err
		}
	case []any:
		if x == nil {
			_, err := w.WriteString("null")
			return err
		}
	case *seq:
		if x.items == nil {
			_, err := w.WriteString("null")
			return err
		}
	case map[string]any:
		if x == nil {
			_, err := w.WriteString("null")
			return err
		}
	case map[string]string:
		if x == nil {
			_, err := w.WriteString("null")
			return err
		}
	}
	if n, ok := listLen(v); ok {
		return jsonSeq(c, w, v, n)
	}
	if isMap(v) {
		return jsonMap(c, w, v)
	}
	if s, ok := v.(Struct); ok {
		return jsonStruct(c, w, s)
	}
	return errExec
}

func jsonSeq(c *Call, w sink, v any, n int) error {
	if err := c.Enter(); err != nil {
		return err
	}
	defer c.Leave()
	if _, err := w.WriteString("["); err != nil {
		return err
	}
	for i := range n {
		if err := c.Visit(); err != nil {
			return err
		}
		if i > 0 {
			if _, err := w.WriteString(","); err != nil {
				return err
			}
		}
		if err := jsonValue(c, w, listAt(v, i)); err != nil {
			return err
		}
	}
	_, err := w.WriteString("]")
	return err
}

func jsonMap(c *Call, w sink, v any) error {
	if err := c.Enter(); err != nil {
		return err
	}
	defer c.Leave()
	keys, _, err := mapKeys(c, v)
	if err != nil {
		return err
	}
	if _, err := w.WriteString("{"); err != nil {
		return err
	}
	for i, k := range keys {
		if err := c.Visit(); err != nil {
			return err
		}
		if i > 0 {
			if _, err := w.WriteString(","); err != nil {
				return err
			}
		}
		if err := jsonString(c, w, k); err != nil {
			return err
		}
		if _, err := w.WriteString(":"); err != nil {
			return err
		}
		x, _ := mapGet(v, k)
		if err := jsonValue(c, w, x); err != nil {
			return err
		}
	}
	_, err = w.WriteString("}")
	return err
}

func jsonStruct(c *Call, w sink, s Struct) error {
	if err := c.Enter(); err != nil {
		return err
	}
	defer c.Leave()
	if _, err := w.WriteString("{"); err != nil {
		return err
	}
	for i, name := range s.TmplFields() {
		if err := c.Visit(); err != nil {
			return err
		}
		if i > 0 {
			if _, err := w.WriteString(","); err != nil {
				return err
			}
		}
		if err := jsonString(c, w, name); err != nil {
			return err
		}
		if _, err := w.WriteString(":"); err != nil {
			return err
		}
		x, err := s.TmplField(c, name, nil)
		if err != nil {
			return err
		}
		if err := jsonValue(c, w, x); err != nil {
			return err
		}
	}
	_, err := w.WriteString("}")
	return err
}

// jsonFloat is encoding/json's float form: %f between 1e-6 and 1e21, else %e with a short
// exponent; NaN and infinities fail.
func jsonFloat(c *Call, w sink, f float64) error {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return errExec
	}
	format := byte('f')
	if a := math.Abs(f); a != 0 && (a < 1e-6 || a >= 1e21) {
		format = 'e'
	}
	b := strconv.AppendFloat(c.num[:0], f, format, -1, 64)
	if format == 'e' {
		if n := len(b); n >= 4 && b[n-4] == 'e' && b[n-3] == '-' && b[n-2] == '0' {
			b[n-2] = b[n-1]
			b = b[:n-1]
		}
	}
	_, err := w.Write(b)
	return err
}

const hexDigits = "0123456789abcdef"

// jsonString writes s quoted as encoding/json does (HTML-safe, invalid UTF-8 as U+FFFD), in runs.
func jsonString(c *Call, w sink, s string) error {
	if _, err := w.WriteString(`"`); err != nil {
		return err
	}
	start := 0
	flush := func(i int) error {
		if start < i {
			if _, err := w.WriteString(s[start:i]); err != nil {
				return err
			}
		}
		return nil
	}
	for i := 0; i < len(s); {
		b := s[i]
		if b < utf8.RuneSelf {
			if b >= 0x20 && b != '"' && b != '\\' && b != '<' && b != '>' && b != '&' {
				i++
				continue
			}
			if err := flush(i); err != nil {
				return err
			}
			var e string
			switch b {
			case '"':
				e = `\"`
			case '\\':
				e = `\\`
			case '\b':
				e = `\b`
			case '\f':
				e = `\f`
			case '\n':
				e = `\n`
			case '\r':
				e = `\r`
			case '\t':
				e = `\t`
			}
			if e != "" {
				if _, err := w.WriteString(e); err != nil {
					return err
				}
			} else {
				esc := append(c.num[:0], '\\', 'u', '0', '0', hexDigits[b>>4], hexDigits[b&0xF])
				if _, err := w.Write(esc); err != nil {
					return err
				}
			}
			i++
			start = i
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if r == utf8.RuneError && size == 1 {
			if err := flush(i); err != nil {
				return err
			}
			if _, err := w.WriteString(`\ufffd`); err != nil {
				return err
			}
			i += size
			start = i
			continue
		}
		if r == '\u2028' || r == '\u2029' {
			if err := flush(i); err != nil {
				return err
			}
			e := `\u2028`
			if r == '\u2029' {
				e = `\u2029`
			}
			if _, err := w.WriteString(e); err != nil {
				return err
			}
			i += size
			start = i
			continue
		}
		i += size
	}
	if err := flush(len(s)); err != nil {
		return err
	}
	_, err := w.WriteString(`"`)
	return err
}
