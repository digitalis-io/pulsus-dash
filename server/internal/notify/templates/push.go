package templates

import (
	"strings"
	"time"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/pushlink"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// The push default (#630, ALR-065, T16-027): the title and the RCA card's impact, origin, change
// and causal sentence, in that order, joined by " · ", then one space and the compact link, which
// is never cut. Composed in Go; there is no push template override.

const (
	pushSep     = " · "
	pushMinPart = 8 // the runes a long part keeps at least
)

// pushNormaliser turns line breaks and tabs into spaces.
var pushNormaliser = strings.NewReplacer("\r", " ", "\n", " ", "\t", " ")

// pushNormalise is a part with CR, LF and TAB as spaces, trimmed.
func pushNormalise(s string) string { return strings.TrimSpace(pushNormaliser.Replace(s)) }

// pushPart is one part of a push: its decoration ("⊕ ", "Δ " or ""), its text, its length and
// the runes it is given.
type pushPart struct {
	deco  string
	text  string
	runes int
	alloc int
}

// The parts' indexes in display order.
const (
	partTitle = iota
	partImpact
	partOrigin
	partChange
	partSentence
)

// pushPriority is the order spare runes are given in.
var pushPriority = [...]int{partOrigin, partChange, partImpact, partSentence, partTitle}

// ComposePush composes a push of at most limit runes (§3.2): each part is normalised (CR, LF, TAB
// to spaces, trimmed; an empty part is absent); the link and its separating space are reserved;
// each present part reserves its separator, its decoration and min(its runes, 8); the spare runes
// go to origin, change, impact, sentence, then title, each up to its full length; a part given
// fewer runes than it has keeps its head and tail around "…". An empty link, or minimums over the
// room the link leaves, is model.ErrPushLink.
func ComposePush(limit int, title string, rca RCA, link string) (string, error) {
	if link == "" {
		return "", model.ErrPushLink
	}
	parts := [...]pushPart{
		partTitle:    {text: pushNormalise(title)},
		partImpact:   {text: pushNormalise(rca.Impact)},
		partOrigin:   {deco: "⊕ ", text: pushNormalise(rca.Origin)},
		partChange:   {deco: "Δ ", text: pushNormalise(rca.Change)},
		partSentence: {text: pushNormalise(rca.Sentence)},
	}
	room := limit - utf8.RuneCountInString(link) - 1
	used, present := 0, 0
	for i := range parts {
		p := &parts[i]
		if p.text == "" {
			continue
		}
		if present > 0 {
			used += utf8.RuneCountInString(pushSep)
		}
		present++
		p.runes = utf8.RuneCountInString(p.text)
		p.alloc = min(p.runes, pushMinPart)
		used += utf8.RuneCountInString(p.deco) + p.alloc
	}
	if used > room {
		return "", model.ErrPushLink
	}
	spare := room - used
	for _, i := range pushPriority {
		p := &parts[i]
		add := min(spare, p.runes-p.alloc)
		p.alloc += add
		spare -= add
	}
	var b strings.Builder
	b.Grow(len(link) + 4*max(room, 0))
	for _, p := range parts {
		if p.text == "" {
			continue
		}
		if b.Len() > 0 {
			b.WriteString(pushSep)
		}
		b.WriteString(p.deco)
		b.WriteString(cutMiddle(p.text, p.alloc))
	}
	if b.Len() > 0 {
		b.WriteByte(' ')
	}
	b.WriteString(link)
	return b.String(), nil
}

// cutMiddle is s cut to n runes: its first ⌈(n−1)/2⌉ runes, "…", then its last ⌊(n−1)/2⌋ runes;
// s itself when it has at most n runes.
func cutMiddle(s string, n int) string {
	r := []rune(s)
	if n >= len(r) {
		return s
	}
	if n <= 0 {
		return ""
	}
	head, tail := n/2, (n-1)/2
	return string(r[:head]) + "…" + string(r[len(r)-tail:])
}

// pushLinkFor is the push's link: base + pushlink.RulesPage for the two rule-less origins (a
// contact-point test send, test, whose payload is TestNotification; a meta notification, whose
// group key is model.MetaGroupKey), else base + the compact link of the first firing alert of the
// first k (else the first of them), from its pulsus_rule_uid label, fingerprint, start, end and
// at. No alert, a failed pattern, a zero at or a window past the codec's range is
// model.ErrPushLink: there is no other fallback.
func pushLinkFor(base string, n *model.Notification, k int, at time.Time, test bool) (string, error) {
	if n == nil || at.IsZero() {
		return "", model.ErrPushLink
	}
	if test || n.GroupKey == model.MetaGroupKey {
		return base + pushlink.RulesPage, nil
	}
	alerts := n.Alerts[:min(max(k, 0), len(n.Alerts))]
	if len(alerts) == 0 {
		return "", model.ErrPushLink
	}
	a := alerts[0]
	for _, x := range alerts {
		if x.Status == "firing" {
			a = x
			break
		}
	}
	l, ok := pushlink.ForAlert(a.Labels["pulsus_rule_uid"], a.Fingerprint, a.StartsAt, a.EndsAt, at)
	if !ok {
		return "", model.ErrPushLink
	}
	return base + l.Path(), nil
}

// renderPush is the push output (§3.2) from the title slot's raw output: the title and the RCA
// parts through the policy, the link (which must pass the policy unchanged), the composition
// within 178 runes (less the marker on a test job), then the finishing. A link the policy or the
// finishing would alter is model.ErrPushLinkRedacted; nothing is substituted.
func renderPush(in model.RenderInput, d *Data, titleRaw string, p redact.Policy) (string, error) {
	if in.At.IsZero() {
		return "", model.ErrPushLink
	}
	apply := func(s string) (string, error) {
		out, err := p.Apply("", pushNormalise(s))
		if err != nil {
			return "", redact.ErrPolicy
		}
		return out, nil
	}
	title, err := apply(titleRaw)
	if err != nil {
		return "", err
	}
	var rca RCA
	for _, f := range []struct {
		dst *string
		src string
	}{{&rca.Impact, d.RCA.Impact}, {&rca.Origin, d.RCA.Origin}, {&rca.Change, d.RCA.Change}, {&rca.Sentence, d.RCA.Sentence}} {
		if *f.dst, err = apply(f.src); err != nil {
			return "", err
		}
	}
	link, err := pushLinkFor(in.PushBase, in.N, len(d.Alerts), in.At, in.Test)
	if err != nil {
		return "", err
	}
	kept, err := p.Apply("", link)
	switch {
	case err != nil:
		return "", redact.ErrPolicy
	case kept != link:
		return "", model.ErrPushLinkRedacted
	}
	limit := pushlink.PushLimit
	if in.Test {
		limit -= pushlink.TestReserve
	}
	c, err := ComposePush(limit, title, rca, link)
	if err != nil {
		return "", err
	}
	push, err := Finish(c, pushlink.PushLimit, false, in.Test, p)
	if err != nil {
		return "", err
	}
	if push != link && !strings.HasSuffix(push, " "+link) {
		return "", model.ErrPushLinkRedacted
	}
	return push, nil
}
