package silences

import (
	"encoding/json"
	"reflect"
	"slices"
	"strconv"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/gotmpl"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// Schedule is when a silence holds, as it is sent: from now for some minutes, from one moment until another, or
// repeating. Times are epoch ms.
type Schedule struct {
	Minutes *int64  `json:"minutes,omitempty"`
	From    *int64  `json:"from,omitempty"` // absent: now
	Until   *int64  `json:"until,omitempty"`
	Repeat  *Repeat `json:"repeat,omitempty"`
}

// The units of a repeat.
const (
	UnitDay   = "day"
	UnitWeek  = "week"
	UnitMonth = "month"
)

// Repeat is a time of the day in a zone, on days that come back: every Every-th day from FirstDay; the Weekdays of every
// Every-th week, counted in weeks from Monday from that of FirstDay; or MonthDay or Nth of every Every-th month from that of
// FirstDay. LastDay is the last day on which an occurrence may start. An occurrence ends EndDay days after the day it starts;
// with EndDay 0 an End before Start is on the next day.
type Repeat struct {
	Zone     string   `json:"zone"`
	Unit     string   `json:"unit"`
	Every    int      `json:"every"`
	Weekdays []string `json:"weekdays,omitempty"` // mon to sun
	MonthDay *Ordinal `json:"monthDay,omitempty"`
	Nth      *Nth     `json:"nth,omitempty"`
	Start    string   `json:"start"` // HH:MM
	End      string   `json:"end"`   // HH:MM; 24:00 is the end of the day
	EndDay   int      `json:"endDay"`
	FirstDay string   `json:"firstDay"` // YYYY-MM-DD
	LastDay  string   `json:"lastDay"`
}

// Nth is a weekday of a month: its first to fourth, or its last.
type Nth struct {
	Week    Ordinal `json:"week"`
	Weekday string  `json:"weekday"`
}

// Ordinal is a number from 1 on, or Last.
type Ordinal int

// Last is written "last".
const Last Ordinal = -1

// MarshalJSON writes the number or "last".
func (o Ordinal) MarshalJSON() ([]byte, error) {
	if o == Last {
		return []byte(`"last"`), nil
	}
	return strconv.AppendInt(nil, int64(o), 10), nil
}

// UnmarshalJSON reads what MarshalJSON writes; any other text or number below 1 is an error.
func (o *Ordinal) UnmarshalJSON(b []byte) error {
	if string(b) == `"last"` {
		*o = Last
		return nil
	}
	var n int
	if err := json.Unmarshal(b, &n); err != nil {
		return err
	}
	if n < 1 {
		return refuse(CodeSchema, "")
	}
	*o = Ordinal(n)
	return nil
}

var scheduleShape = &redact.Shape{Keys: map[string]*redact.Shape{
	"minutes": nil, "from": nil, "until": nil,
	"repeat": {Keys: map[string]*redact.Shape{"zone": nil, "unit": nil, "every": nil, "weekdays": {Array: true}, "monthDay": nil,
		"nth":   {Keys: map[string]*redact.Shape{"week": nil, "weekday": nil}},
		"start": nil, "end": nil, "endDay": nil, "firstDay": nil, "lastDay": nil}},
}}

var weekdays = map[string]time.Weekday{"mon": time.Monday, "tue": time.Tuesday, "wed": time.Wednesday, "thu": time.Thursday,
	"fri": time.Friday, "sat": time.Saturday, "sun": time.Sunday}

// ParseSchedule reads a schedule as it is sent, and as it is stored: its form alone. The rules that depend on the time
// now and on the zones are those of Windows and Change.
func ParseSchedule(raw []byte) (Schedule, error) {
	var s Schedule
	if err := decode(raw, scheduleShape, &s); err != nil {
		return Schedule{}, err
	}
	once := s.From != nil || s.Until != nil
	switch {
	case s.Minutes != nil && (once || s.Repeat != nil), once && s.Repeat != nil:
		return Schedule{}, refuse(CodeSchema, "")
	case s.Minutes != nil && *s.Minutes < 1:
		return Schedule{}, refuse(CodeSchema, "/minutes")
	case s.Minutes == nil && s.Until == nil && s.Repeat == nil:
		return Schedule{}, refuse(CodeEndMissing, "")
	}
	if s.Repeat != nil {
		if code, p := s.Repeat.form(); code != "" {
			return Schedule{}, refuse(code, "/repeat/"+p)
		}
	}
	return s, nil
}

// form is the first member of r that isn't well formed.
func (r *Repeat) form() (code, member string) {
	if r.Every < 1 || r.Every > MaxAheadDays {
		return CodeSchema, "every"
	}
	if (r.Unit == UnitWeek) != (len(r.Weekdays) > 0) {
		return CodeSchema, "weekdays"
	}
	for i, d := range r.Weekdays {
		if _, ok := weekdays[d]; !ok || slices.Contains(r.Weekdays[:i], d) {
			return CodeSchema, "weekdays/" + strconv.Itoa(i)
		}
	}
	switch r.Unit {
	case UnitDay, UnitWeek:
		if r.MonthDay != nil || r.Nth != nil {
			return CodeSchema, "unit"
		}
	case UnitMonth:
		if (r.MonthDay != nil) == (r.Nth != nil) || (r.MonthDay != nil && *r.MonthDay > 31) {
			return CodeSchema, "monthDay"
		}
		if n := r.Nth; n != nil {
			if _, ok := weekdays[n.Weekday]; !ok || n.Week == 0 || n.Week > 4 {
				return CodeSchema, "nth"
			}
		}
	default:
		return CodeSchema, "unit"
	}
	start, ok := clock(r.Start)
	if !ok || start == dayMinutes {
		return CodeSchema, "start"
	}
	end, ok := clock(r.End)
	if !ok {
		return CodeSchema, "end"
	}
	if r.EndDay < 0 {
		return CodeSchema, "endDay"
	}
	if r.EndDay > 6 {
		return CodeTooLong, "endDay"
	}
	if r.EndDay == 0 && start == end {
		return CodeTimesEqual, "end"
	}
	if _, ok := day(r.FirstDay); !ok {
		return CodeSchema, "firstDay"
	}
	if r.LastDay == "" {
		return CodeEndMissing, "lastDay"
	}
	if _, ok := day(r.LastDay); !ok {
		return CodeSchema, "lastDay"
	}
	return "", ""
}

const dayMinutes = 24 * 60

// clock reads HH:MM, 00:00 to 24:00, in minutes.
func clock(s string) (int, bool) {
	if s == "24:00" {
		return dayMinutes, true
	}
	t, err := time.Parse("15:04", s)
	if err != nil || len(s) != 5 {
		return 0, false
	}
	return t.Hour()*60 + t.Minute(), true
}

// day reads YYYY-MM-DD as that day's 00:00 UTC, which stands for the day in every zone.
func day(s string) (time.Time, bool) {
	t, err := time.Parse(time.DateOnly, s)
	return t, err == nil
}

// Same is whether both mean the same: a change that keeps the schedule touches no window.
func (s Schedule) Same(o Schedule) bool {
	norm := func(x Schedule) Schedule {
		if x.Repeat != nil {
			r := *x.Repeat
			r.Weekdays = slices.Clone(r.Weekdays)
			slices.Sort(r.Weekdays)
			x.Repeat = &r
		}
		return x
	}
	return reflect.DeepEqual(norm(s), norm(o))
}

// occurrences are the windows of s, sorted, not joined and not yet cut to now. One that is long over is left out.
func (s Schedule) occurrences(now time.Time) ([]Window, error) {
	if s.Repeat != nil {
		return s.Repeat.occurrences(now)
	}
	if s.Minutes != nil {
		if *s.Minutes < 1 {
			return nil, refuse(CodeSchema, "/minutes")
		}
		if *s.Minutes > int64(MaxMute/time.Minute) {
			return nil, refuse(CodeTooLong, "/minutes")
		}
		return []Window{{Start: now, End: now.Add(time.Duration(*s.Minutes) * time.Minute)}}, nil
	}
	if s.Until == nil {
		return nil, refuse(CodeEndMissing, "")
	}
	from, until := now, time.UnixMilli(*s.Until).UTC()
	if s.From != nil {
		from = time.UnixMilli(*s.From).UTC()
		if *s.From == *s.Until {
			return nil, refuse(CodeTimesEqual, "/until")
		}
	}
	if from.After(now.AddDate(0, 0, MaxAheadDays)) {
		return nil, refuse(CodeTooFar, "/from")
	}
	if !until.After(from) {
		return nil, refuse(CodeNoWindow, "/until")
	}
	return []Window{{Start: from, End: until}}, nil
}

func (r *Repeat) occurrences(now time.Time) ([]Window, error) {
	if code, p := r.form(); code != "" {
		return nil, refuse(code, "/repeat/"+p)
	}
	loc, err := gotmpl.Zone(r.Zone)
	if err != nil {
		return nil, refuse(CodeZone, "/repeat/zone")
	}
	first, _ := day(r.FirstDay)
	last, _ := day(r.LastDay)
	y, m, d := now.In(loc).Date()
	today := time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
	if last.After(today.AddDate(0, 0, MaxAheadDays)) {
		return nil, refuse(CodeTooFar, "/repeat/lastDay")
	}
	start, _ := clock(r.Start)
	end, _ := clock(r.End)
	end += r.EndDay * dayMinutes
	if end < start {
		end += dayMinutes
	}
	// No occurrence is longer than 7 days, so what began more than 8 days ago is over.
	from := today.AddDate(0, 0, -8)
	if from.Before(first) {
		from = first
	}
	var out []Window
	for t := from; !t.After(last); t = t.AddDate(0, 0, 1) {
		if !r.on(t, first) {
			continue
		}
		w := Window{Start: instant(t.Add(time.Duration(start)*time.Minute), loc, false), End: instant(t.Add(time.Duration(end)*time.Minute), loc, true)}
		// Both times can be inside the hour that a clock change leaves out.
		if w.End.After(w.Start) {
			out = append(out, w)
		}
	}
	return out, nil
}

// on is whether an occurrence starts on t, which isn't before first.
func (r *Repeat) on(t, first time.Time) bool {
	num := func(t time.Time) int64 { return t.Unix() / 86400 }
	every := int64(r.Every)
	switch r.Unit {
	case UnitDay:
		return (num(t)-num(first))%every == 0
	case UnitWeek:
		monday := func(t time.Time) int64 { return num(t) - int64(t.Weekday()+6)%7 }
		return (monday(t)-monday(first))/7%every == 0 &&
			slices.ContainsFunc(r.Weekdays, func(d string) bool { return weekdays[d] == t.Weekday() })
	case UnitMonth:
		if (int64(t.Year()-first.Year())*12+int64(t.Month()-first.Month()))%every != 0 {
			return false
		}
		days := time.Date(t.Year(), t.Month()+1, 0, 0, 0, 0, 0, time.UTC).Day()
		if r.MonthDay != nil {
			// A day that the month lacks is its last.
			return t.Day() == days && (*r.MonthDay == Last || int(*r.MonthDay) >= days) || t.Day() == int(*r.MonthDay)
		}
		if t.Weekday() != weekdays[r.Nth.Weekday] {
			return false
		}
		if r.Nth.Week == Last {
			return t.Day()+7 > days
		}
		return (t.Day()-1)/7+1 == int(r.Nth.Week)
	}
	return false
}

// instant is when the clocks of loc show wall, which is written as if in UTC. Of a time that comes twice it is the first,
// or the second for last. A time that is left out becomes the moment of the change.
func instant(wall time.Time, loc *time.Location, last bool) time.Time {
	const around = 48 * time.Hour // more than the furthest zone and the longest change, a whole day
	var hits []time.Time
	gap := wall
	for t := wall.Add(-around); t.Before(wall.Add(around)); {
		_, offset := t.In(loc).Zone()
		start, end := t.In(loc).ZoneBounds()
		at := wall.Add(-time.Duration(offset) * time.Second)
		if !at.Before(start) && (end.IsZero() || at.Before(end)) {
			hits = append(hits, at)
		} else if !end.IsZero() && !at.Before(end) {
			gap = end // so far every change is before wall
		}
		if end.IsZero() {
			break
		}
		t = end
	}
	switch {
	case len(hits) == 0:
		return gap.UTC()
	case last:
		return hits[len(hits)-1].UTC()
	}
	return hits[0].UTC()
}
