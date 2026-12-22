package form

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
)

// The event helpers shared by the paging kinds (#754, moved from pagerduty for #756).

// cutMark ends a text that was cut.
const cutMark = "…"

// errTooLarge is a body that does not fit even with an empty text.
var errTooLarge = errors.New("form: the event does not fit")

// EncodeJSON marshals without HTML escaping and without the encoder's trailing newline.
func EncodeJSON(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

// Truncate cuts s to at most runes runes; a cut keeps runes − 1 of them and "…".
func Truncate(s string, runes int) string {
	if utf8.RuneCountInString(s) <= runes {
		return s
	}
	return string([]rune(s)[:runes-1]) + cutMark
}

// CutToFit is encode's body of text when it is at most limit bytes; else the body of the longest
// rune prefix of text, ended with "…", that fits (cut). It fails when not even "…" does. The binary
// search over rune counts encodes once a try: at most about 20 for a 256 KiB text.
func CutToFit(text string, limit int, encode func(text string) ([]byte, error)) (body []byte, cut bool, err error) {
	if body, err = encode(text); err != nil || len(body) <= limit {
		return body, false, err
	}
	runes := []rune(text)
	body = nil
	for lo, hi := 0, len(runes)-1; lo <= hi; {
		k := (lo + hi) / 2
		b, err := encode(string(runes[:k]) + cutMark)
		if err != nil {
			return nil, false, err
		}
		if len(b) <= limit {
			body, lo = b, k+1
		} else {
			hi = k - 1
		}
	}
	if body == nil {
		return nil, false, errTooLarge
	}
	return body, true, nil
}

// The severities by rank, most severe first.
var severityRank = map[string]int{"sev1": 1, "critical": 1, "sev2": 2, "error": 2, "sev3": 3, "warning": 3, "sev4": 4, "info": 4}

var severityName = [...]string{1: "critical", 2: "error", 3: "warning", 4: "info"}

// WorstSeverity is critical, error, warning or info: info for a test send, else the most severe
// severity label (SEV1–SEV4 or those words, any case) of the firing alerts (of all of them only when
// none is firing), else error. keyed is a label's value as the redaction policy shows it: a protected
// severity maps to nothing (error).
func WorstSeverity(test bool, alerts []notify.Alert, keyed func(k, v string) string) string {
	if test {
		return "info"
	}
	anyFiring := false
	for _, a := range alerts {
		if a.Status == "firing" {
			anyFiring = true
			break
		}
	}
	best := 0
	for _, a := range alerts {
		if anyFiring && a.Status != "firing" {
			continue
		}
		if r := severityRank[strings.ToLower(keyed("severity", a.Labels["severity"]))]; r > 0 && (best == 0 || r < best) {
			best = r
		}
	}
	if best == 0 {
		return "error"
	}
	return severityName[best]
}
