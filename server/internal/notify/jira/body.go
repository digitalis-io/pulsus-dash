package jira

import (
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"

	"github.com/digitalis-io/pulsus-dash/server/internal/gotmpl"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/form"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/ticket"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

const (
	maxSummary = 255   // Jira's own limit
	maxText    = 30000 // Jira's default limit is 32,767 characters

	fallbackSummary = "Alert"
)

// The fixed texts of a ticket (#757 §3.5).
const (
	about = "Opened by an alert. New alerts of this group are added as comments. When all have ended, the ticket moves to %s. " +
		"If you close it before that, nothing new is opened until another alert joins."
	saysNew   = "New alert in this group. %d firing now."
	saysState = "%d firing now in this group." // which alerts are new is not known
	saysAgain = "Still firing after a silence. %d firing now in this group."
	saysEnded = "All alerts of this group have ended."
	saysGone  = "This group no longer reports here: its alerts ended or go elsewhere now."
	saysTest  = "This was a test of the contact point."
)

// priorities are Jira's default priorities, by the severity they stand for.
var priorities = map[string]string{"critical": "Highest", "error": "High", "warning": "Medium", "info": "Low"}

var (
	// errNoIncidentKey is a notification rendered without its incident key (the worker always sets it,
	// notify.IncidentKeyed).
	errNoIncidentKey = errors.New("jira: the notification has no incident key")
	// errDigest is a digest's composed render: a ticket is one group's, so a digest's members are sent one by
	// one (notify's packDigest).
	errDigest = errors.New("jira: a digest is sent one member per ticket")
)

// Render builds the stored body once per job: the create request of a firing message, whole, and the comment
// that this message is when its ticket exists. Which of them is sent is decided at the send (ticket.Run).
//
// Redaction (T16-019): the summary and the texts are the template engine's finished outputs; the severity,
// which gives the priority, passes the policy under its key. The extra fields are the contact point's own
// settings and are sent as they are. Any policy error fails with redact.ErrPolicy.
//
// A description or a comment over 30,000 characters is cut with "…" (Cut); its fixed sentences stay.
func (n *Notifier) Render(rn *notify.RenderedNotification, dc *notify.DeliveryCtx, policy redact.Policy) (notify.RenderResult, error) {
	s, err := parse(dc.Settings)
	if err != nil {
		return notify.RenderResult{}, err
	}
	if rn.Digest != nil {
		return notify.RenderResult{}, errDigest
	}
	if rn.IncidentKey == "" {
		return notify.RenderResult{}, errNoIncidentKey
	}
	b := ticket.Body{Mark: ticket.Mark(rn.IncidentKey), Test: dc.Test, Resolved: rn.Status == "resolved"}
	b.News = !b.Resolved && !b.Test && notify.HasNews(&rn.Notification)
	text, cut := strings.TrimSpace(rn.Body), false
	// around is the text between a fixed start and a fixed end, cut to fit.
	around := func(start, end string) string {
		room := maxText - len([]rune(start)) - len([]rune(end))
		t := form.Truncate(text, room)
		cut = cut || t != text
		return start + t + end
	}
	says := func(fixed string) string {
		if text == "" {
			return fixed
		}
		return around(fixed+"\n\n", "")
	}
	switch {
	case b.Test:
		b.Comment = saysTest
	case b.Resolved && (rn.Reason == "retired" || rn.Reason == "emptied"):
		b.Comment = says(saysGone)
	case b.Resolved:
		b.Comment = says(saysEnded)
	case b.News:
		fixed := saysNew
		switch {
		case rn.MarksFailed:
			fixed = saysState
		case onlyAgain(rn.Alerts):
			fixed = saysAgain
		}
		b.Comment = says(strings.Replace(fixed, "%d", strconv.Itoa(firing(rn.Alerts)), 1))
	}
	if !b.Resolved {
		tail := strings.Replace(about, "%s", gotmpl.EscapeWiki(s.ResolvedStatus), 1)
		if text != "" {
			tail = "\n\n" + tail
		}
		fields := map[string]any{"project": map[string]string{"key": s.Project}, "issuetype": map[string]string{"name": s.IssueType},
			"summary": summaryOf(rn.Title), "description": around("", tail), "labels": []string{b.Mark}}
		if s.Priority == priorityAuto {
			p, err := priorityOf(rn, dc.Test, policy)
			if err != nil {
				return notify.RenderResult{}, err
			}
			fields["priority"] = map[string]string{"name": p}
		}
		for _, f := range s.ExtraFields {
			if json.Valid([]byte(f.Value)) {
				fields[f.Key] = json.RawMessage(f.Value)
			} else {
				fields[f.Key] = f.Value
			}
		}
		if b.Create, err = form.EncodeJSON(map[string]any{"fields": fields}); err != nil {
			return notify.RenderResult{}, err
		}
	}
	body, err := form.EncodeJSON(b)
	if err != nil {
		return notify.RenderResult{}, err
	}
	return notify.RenderResult{Body: body, Fallback: rn.Fallback, Kept: len(rn.Alerts), Cut: cut}, nil
}

// summaryOf is a title on one line, at most 255 characters.
func summaryOf(title string) string {
	if s := strings.Join(strings.Fields(title), " "); s != "" {
		return form.Truncate(s, maxSummary)
	}
	return fallbackSummary
}

// onlyAgain reports whether the news of alerts is only of some that come out of a silence (ADR-0098).
func onlyAgain(alerts []notify.Alert) bool {
	isNew := slices.DeleteFunc(slices.Clone(alerts), func(a notify.Alert) bool { return !a.New })
	return len(isNew) > 0 && !slices.ContainsFunc(isNew, func(a notify.Alert) bool { return a.UnmutedAt == nil })
}

func firing(alerts []notify.Alert) int {
	n := 0
	for _, a := range alerts {
		if a.Status == "firing" {
			n++
		}
	}
	return n
}

// priorityOf is the priority of the worst severity that the policy lets through (form.WorstSeverity).
func priorityOf(rn *notify.RenderedNotification, test bool, policy redact.Policy) (string, error) {
	var perr error
	sev := form.WorstSeverity(test, rn.Alerts, func(k, v string) string {
		out, err := policy.Apply(k, v)
		if err != nil {
			perr = redact.ErrPolicy
			return ""
		}
		return out
	})
	return priorities[sev], perr
}
