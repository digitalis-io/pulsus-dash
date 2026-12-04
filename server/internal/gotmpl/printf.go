package gotmpl

import (
	"math"
	"strconv"
	"time"
	"unicode/utf8"
)

// printf is narrowed at parse (§3.1): the format is a string literal, the verbs are s d f v q x,
// the flags - and 0, and width and precision are literals of at most 4096. One formatter runs
// against a counter, the exact count is charged, then it runs against the real buffer.

// maxWidth bounds a literal width or precision.
const maxWidth = 4096

// verbSpec is one parsed verb.
type verbSpec struct {
	minus, zero   bool
	wid, prec     int
	widOK, precOK bool
	verb          byte
}

// nextSpec parses the verb at f[i] == '%'; ok is false for anything outside the narrowed set.
// A "%%" is verb '%'.
func nextSpec(f string, i int) (verbSpec, int, bool) {
	var sp verbSpec
	i++
	if i < len(f) && f[i] == '%' {
		sp.verb = '%'
		return sp, i + 1, true
	}
	for ; i < len(f); i++ {
		switch f[i] {
		case '-':
			sp.minus = true
			continue
		case '0':
			sp.zero = true
			continue
		}
		break
	}
	// num reads a literal number; bad is set past maxWidth.
	bad := false
	num := func() (int, bool) {
		n, digits := 0, 0
		for i < len(f) && f[i] >= '0' && f[i] <= '9' {
			if n <= maxWidth {
				n = n*10 + int(f[i]-'0')
			}
			i++
			digits++
		}
		if n > maxWidth {
			bad = true
		}
		return n, digits > 0
	}
	sp.wid, sp.widOK = num()
	if i < len(f) && f[i] == '.' {
		i++
		sp.precOK = true
		sp.prec, _ = num()
	}
	if bad {
		return sp, i, false
	}
	if i >= len(f) {
		return sp, i, false
	}
	switch f[i] {
	case 's', 'd', 'f', 'v', 'q', 'x':
		sp.verb = f[i]
		return sp, i + 1, true
	}
	return sp, i, false
}

// checkFormat reports whether every verb of a literal format is in the narrowed set.
func checkFormat(f string) bool {
	for i := 0; i < len(f); {
		if f[i] != '%' {
			i++
			continue
		}
		_, next, ok := nextSpec(f, i)
		if !ok {
			return false
		}
		i = next
	}
	return true
}

// runFormat writes the formatted operands to w; a missing or extra operand, or a verb that does
// not fit its operand, fails (exec).
func runFormat(c *Call, w sink, scratch []byte, f string, args []any) error {
	arg := 0
	start := 0
	for i := 0; i < len(f); {
		if f[i] != '%' {
			i++
			continue
		}
		if start < i {
			if _, err := w.WriteString(f[start:i]); err != nil {
				return err
			}
		}
		sp, next, ok := nextSpec(f, i)
		if !ok {
			return errNarrow
		}
		i, start = next, next
		if sp.verb == '%' {
			if _, err := w.WriteString("%"); err != nil {
				return err
			}
			continue
		}
		if arg >= len(args) {
			return errNarrow
		}
		if err := fmtVerb(c, w, scratch, sp, args[arg]); err != nil {
			return err
		}
		arg++
	}
	if start < len(f) {
		if _, err := w.WriteString(f[start:]); err != nil {
			return err
		}
	}
	if arg != len(args) {
		return errNarrow
	}
	return nil
}

const (
	spaces = "                                                                "
	zeros  = "0000000000000000000000000000000000000000000000000000000000000000"
)

// pad writes n padding bytes.
func pad(w sink, n int, zero bool) error {
	src := spaces
	if zero {
		src = zeros
	}
	for n > 0 {
		k := min(n, len(src))
		if _, err := w.WriteString(src[:k]); err != nil {
			return err
		}
		n -= k
	}
	return nil
}

// truncRunes is s cut to at most n runes.
func truncRunes(s string, n int) string {
	i := 0
	for k := 0; k < n && i < len(s); k++ {
		_, size := utf8.DecodeRuneInString(s[i:])
		i += size
	}
	return s[:i]
}

// fmtVerb formats one operand as fmt does for the narrowed verbs.
func fmtVerb(c *Call, w sink, scratch []byte, sp verbSpec, v any) error {
	switch x := v.(type) {
	case string:
		return fmtText(c, w, sp, x)
	case HTML:
		return fmtText(c, w, sp, x.str())
	case time.Time:
		if sp.verb != 's' && sp.verb != 'v' {
			return errNarrow
		}
		if err := c.Alloc(2 * len(timeLayout)); err != nil {
			return err
		}
		return fmtText(c, w, sp, x.Format(timeLayout))
	case nil:
		if sp.verb != 'v' {
			return errNarrow
		}
		return fmtText(c, w, verbSpec{minus: sp.minus, zero: sp.zero, wid: sp.wid, widOK: sp.widOK, verb: 's'}, "<nil>")
	case bool:
		if sp.verb != 'v' {
			return errNarrow
		}
		s := "false"
		if x {
			s = "true"
		}
		return fmtText(c, w, verbSpec{minus: sp.minus, zero: sp.zero, wid: sp.wid, widOK: sp.widOK, verb: 's'}, s)
	case int:
		return fmtInt(w, scratch, sp, int64(x))
	case int64:
		return fmtInt(w, scratch, sp, x)
	case float64:
		return fmtFloat(w, scratch, sp, x)
	}
	if sp.verb != 'v' || sp.widOK || sp.precOK || sp.minus || sp.zero {
		return errNarrow
	}
	return fmtValue(c, w, v)
}

// fmtText formats a string for s, v, q and x.
func fmtText(c *Call, w sink, sp verbSpec, s string) error {
	switch sp.verb {
	case 's', 'v':
		if sp.precOK {
			s = truncRunes(s, sp.prec)
		}
		n := utf8.RuneCountInString(s)
		if sp.widOK && sp.wid > n && !sp.minus {
			if err := pad(w, sp.wid-n, sp.zero); err != nil {
				return err
			}
		}
		if _, err := w.WriteString(s); err != nil {
			return err
		}
		if sp.widOK && sp.wid > n && sp.minus {
			return pad(w, sp.wid-n, false)
		}
		return nil
	case 'q':
		if sp.precOK {
			s = truncRunes(s, sp.prec)
		}
		var cnt counter
		if err := writeQuoted(c, &cnt, s); err != nil {
			return err
		}
		if sp.widOK && sp.wid > cnt.runes && !sp.minus {
			if err := pad(w, sp.wid-cnt.runes, sp.zero); err != nil {
				return err
			}
		}
		if err := writeQuoted(c, w, s); err != nil {
			return err
		}
		if sp.widOK && sp.wid > cnt.runes && sp.minus {
			return pad(w, sp.wid-cnt.runes, false)
		}
		return nil
	case 'x':
		n := len(s)
		if sp.precOK && sp.prec < n {
			n = sp.prec
		}
		width := 2 * n
		if sp.widOK && sp.wid > width && !sp.minus {
			if err := pad(w, sp.wid-width, sp.zero); err != nil {
				return err
			}
		}
		for i := 0; i < n; i++ {
			b := append(c.num[:0], hexDigits[s[i]>>4], hexDigits[s[i]&0xF])
			if _, err := w.Write(b); err != nil {
				return err
			}
		}
		if sp.widOK && sp.wid > width && sp.minus {
			return pad(w, sp.wid-width, false)
		}
		return nil
	}
	return errNarrow
}

// writeQuoted writes s as strconv.Quote does, in runs.
func writeQuoted(c *Call, w sink, s string) error {
	if _, err := w.WriteString(`"`); err != nil {
		return err
	}
	start := 0
	for i := 0; i < len(s); {
		r, size := utf8.DecodeRuneInString(s[i:])
		plain := size > 0 && (r != utf8.RuneError || size != 1) && r != '"' && r != '\\' && strconv.IsPrint(r)
		if plain {
			i += size
			continue
		}
		if start < i {
			if _, err := w.WriteString(s[start:i]); err != nil {
				return err
			}
		}
		b := c.num[:0]
		switch {
		case r == utf8.RuneError && size == 1:
			b = append(b, '\\', 'x', hexDigits[s[i]>>4], hexDigits[s[i]&0xF])
		case r == '"' || r == '\\':
			b = append(b, '\\', byte(r))
		case r == '\a':
			b = append(b, '\\', 'a')
		case r == '\b':
			b = append(b, '\\', 'b')
		case r == '\f':
			b = append(b, '\\', 'f')
		case r == '\n':
			b = append(b, '\\', 'n')
		case r == '\r':
			b = append(b, '\\', 'r')
		case r == '\t':
			b = append(b, '\\', 't')
		case r == '\v':
			b = append(b, '\\', 'v')
		case r < ' ' || r == 0x7f:
			b = append(b, '\\', 'x', hexDigits[(r>>4)&0xF], hexDigits[r&0xF])
		case r < 0x10000:
			b = append(b, '\\', 'u')
			for sh := 12; sh >= 0; sh -= 4 {
				b = append(b, hexDigits[(r>>uint(sh))&0xF])
			}
		default:
			b = append(b, '\\', 'U')
			for sh := 28; sh >= 0; sh -= 4 {
				b = append(b, hexDigits[(r>>uint(sh))&0xF])
			}
		}
		if _, err := w.Write(b); err != nil {
			return err
		}
		i += size
		start = i
	}
	if start < len(s) {
		if _, err := w.WriteString(s[start:]); err != nil {
			return err
		}
	}
	_, err := w.WriteString(`"`)
	return err
}

// fmtInt formats an integer for d, v and x.
func fmtInt(w sink, scratch []byte, sp verbSpec, n int64) error {
	base := 10
	switch sp.verb {
	case 'd', 'v':
	case 'x':
		base = 16
	default:
		return errNarrow
	}
	neg := n < 0
	u := uint64(n) //nolint:gosec // the two's complement bits; negated below for the magnitude
	if neg {
		u = -u
	}
	digits := strconv.AppendUint(scratch[:0], u, base)
	prec := -1
	switch {
	case sp.precOK:
		prec = sp.prec
		if prec == 0 && u == 0 {
			digits = digits[:0]
		}
	case sp.zero && !sp.minus && sp.widOK:
		prec = sp.wid
		if neg {
			prec--
		}
	}
	lead := 0
	if prec > len(digits) {
		lead = prec - len(digits)
	}
	total := lead + len(digits)
	if neg {
		total++
	}
	if sp.widOK && sp.wid > total && !sp.minus {
		if err := pad(w, sp.wid-total, false); err != nil {
			return err
		}
	}
	if neg {
		if _, err := w.WriteString("-"); err != nil {
			return err
		}
	}
	if err := pad(w, lead, true); err != nil {
		return err
	}
	if _, err := w.Write(digits); err != nil {
		return err
	}
	if sp.widOK && sp.wid > total && sp.minus {
		return pad(w, sp.wid-total, false)
	}
	return nil
}

// fmtFloat formats a float for f and v (%g).
func fmtFloat(w sink, scratch []byte, sp verbSpec, f float64) error {
	var verb byte
	prec := -1
	switch sp.verb {
	case 'f':
		verb, prec = 'f', 6
	case 'v':
		verb = 'g'
	default:
		return errNarrow
	}
	if sp.precOK {
		prec = sp.prec
	}
	num := strconv.AppendFloat(scratch[:0], f, verb, prec, 64)
	special := math.IsInf(f, 0) || math.IsNaN(f)
	if math.IsInf(f, 1) && num[0] != '+' {
		num = append(num[:0], "+Inf"...)
	}
	n := utf8.RuneCount(num)
	if !sp.widOK || sp.wid <= n {
		_, err := w.Write(num)
		return err
	}
	switch {
	case sp.minus:
		if _, err := w.Write(num); err != nil {
			return err
		}
		return pad(w, sp.wid-n, false)
	case sp.zero && !special:
		body := num
		if num[0] == '-' || num[0] == '+' {
			if _, err := w.Write(num[:1]); err != nil {
				return err
			}
			body = num[1:]
		}
		if err := pad(w, sp.wid-n, true); err != nil {
			return err
		}
		_, err := w.Write(body)
		return err
	}
	if err := pad(w, sp.wid-n, false); err != nil {
		return err
	}
	_, err := w.Write(num)
	return err
}
