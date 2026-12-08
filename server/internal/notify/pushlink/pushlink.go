// Package pushlink is the compact Alert Lens link of a push notification (#630, ALR-065,
// T16-027): <base>/a/<rule uid>/<fingerprint>/<from>.<to>, where from and to are whole minutes
// since the epoch in base 36. The window is fixed when the push is rendered (start − 1 h to the
// end, or the render time, + 15 min), so the link is stateless: the redirect route reads only the
// rule. It is a leaf: it imports only the standard library.
package pushlink

import (
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// The push budget (runes). A push is at most PushLimit; a test send keeps TestReserve for
// "[TEST] ". MinParts is the minimum of the five parts with their separators and decorations:
// title 8, impact 3+8, "⊕ " origin 3+2+8, "Δ " change 3+2+8, sentence 3+8. MaxSuffix is the
// longest path ("/a/" + uid 40 + "/" + fp 16 + "/" + 6 + "." + 6), so a base of MaxBase runes
// always leaves the minimum parts and the separating space of a test send.
const (
	PushLimit   = 178
	TestReserve = 7
	MinParts    = 56
	MaxSuffix   = 74
	MaxBase     = PushLimit - TestReserve - MinParts - 1 - MaxSuffix // 40
	// RulesPage is the path the two rule-less pushes link to: a test send and a meta notification.
	RulesPage = "/alerts/rules"
	// maxMinute is "zzzzzz", the codec's whole range (to 6108).
	maxMinute = 36*36*36*36*36*36 - 1
)

// ErrBaseTooLong is a base longer than MaxBase runes.
var ErrBaseTooLong = errors.New("too long for push links (at most 40 characters)")

var (
	uidPattern = regexp.MustCompile(`^[a-z0-9-]{1,40}$`)
	fpPattern  = regexp.MustCompile(`^[0-9a-f]{16}$`)
	winPattern = regexp.MustCompile(`^[0-9a-z]{1,6}\.[0-9a-z]{1,6}$`)
)

// Link is one push's compact link: the rule, the alert's fingerprint and the window in whole
// minutes since the epoch, 0 ≤ From ≤ To ≤ maxMinute.
type Link struct {
	RuleUID  string // ^[a-z0-9-]{1,40}$
	FP       string // ^[0-9a-f]{16}$
	From, To int64
}

// ForAlert is the link of an alert rendered at at: From = floor((startsAt − 1 h) / 1 min), at
// least 0; To = ceil((end + 15 min) / 1 min), where end is *endsAt when set (resolved), else at.
// False when the uid or fingerprint fails its pattern, at is zero, the window is reversed or To is
// past the codec's range.
func ForAlert(uid, fp string, startsAt time.Time, endsAt *time.Time, at time.Time) (Link, bool) {
	if !uidPattern.MatchString(uid) || !fpPattern.MatchString(fp) || at.IsZero() {
		return Link{}, false
	}
	end := at
	if endsAt != nil {
		end = *endsAt
	}
	from := max(floorMinute(startsAt.Add(-time.Hour)), 0)
	to := ceilMinute(end.Add(15 * time.Minute))
	if to < from || to > maxMinute {
		return Link{}, false
	}
	return Link{RuleUID: uid, FP: fp, From: from, To: to}, true
}

// floorMinute is t's whole minutes since the epoch, rounded down.
func floorMinute(t time.Time) int64 {
	s := t.Unix()
	m := s / 60
	if s%60 < 0 {
		m--
	}
	return m
}

// ceilMinute is t's whole minutes since the epoch, rounded up.
func ceilMinute(t time.Time) int64 {
	m := floorMinute(t)
	if t.After(time.Unix(m*60, 0)) {
		m++
	}
	return m
}

// Path is "/a/<uid>/<fp>/<base36(From)>.<base36(To)>", lowercase and canonical.
func (l Link) Path() string {
	var b strings.Builder
	b.Grow(MaxSuffix)
	b.WriteString("/a/")
	b.WriteString(l.RuleUID)
	b.WriteByte('/')
	b.WriteString(l.FP)
	b.WriteByte('/')
	b.WriteString(strconv.FormatInt(l.From, 36))
	b.WriteByte('.')
	b.WriteString(strconv.FormatInt(l.To, 36))
	return b.String()
}

// Parse accepts exactly Path's output: the uid and fingerprint patterns, the window
// ^[0-9a-z]{1,6}\.[0-9a-z]{1,6}$ with each number canonical (no leading zero) and at most
// maxMinute, and From ≤ To.
func Parse(uid, fp, win string) (Link, bool) {
	if !uidPattern.MatchString(uid) || !fpPattern.MatchString(fp) || !winPattern.MatchString(win) {
		return Link{}, false
	}
	fs, ts, _ := strings.Cut(win, ".")
	from, ok := minute(fs)
	if !ok {
		return Link{}, false
	}
	to, ok := minute(ts)
	if !ok || from > to {
		return Link{}, false
	}
	return Link{RuleUID: uid, FP: fp, From: from, To: to}, true
}

// minute decodes one canonical base-36 minute of the codec's range.
func minute(s string) (int64, bool) {
	v, err := strconv.ParseInt(s, 36, 64)
	if err != nil || v < 0 || v > maxMinute || strconv.FormatInt(v, 36) != s {
		return 0, false
	}
	return v, true
}

// Location is the redirect's target, relative to the /a/<uid>/<fp>/<win> request:
// "../../../alerting/rules/<uid>?fp=<fp>&from=<From·60000>&to=<To·60000>" (ms). Every byte is
// from the patterns or a number, so it cannot leave the server's origin.
func (l Link) Location() string {
	return "../../../alerting/rules/" + l.RuleUID + "?fp=" + l.FP + "&from=" + strconv.FormatInt(l.From*60000, 10) +
		"&to=" + strconv.FormatInt(l.To*60000, 10)
}

// CheckBase is nil for "" or a base of at most MaxBase runes, else ErrBaseTooLong.
func CheckBase(base string) error {
	if utf8.RuneCountInString(base) > MaxBase {
		return ErrBaseTooLong
	}
	return nil
}
