package silences

import (
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gotmpl"
)

func at(s string) time.Time {
	t, err := time.Parse("2006-01-02 15:04", s)
	if err != nil {
		panic(err)
	}
	return t
}

func ms(s string) int64 { return at(s).UnixMilli() }

func sched(t *testing.T, raw string) Schedule {
	t.Helper()
	s, err := ParseSchedule([]byte(raw))
	if err != nil {
		t.Fatalf("ParseSchedule(%s): %v", raw, err)
	}
	return s
}

func once(from, until string) Schedule {
	f, u := ms(from), ms(until)
	return Schedule{From: &f, Until: &u}
}

// repeat is a repeating schedule: the members as in JSON, over those of a daily one.
func repeat(t *testing.T, zone, first, last, start, end, more string) Schedule {
	t.Helper()
	if !strings.Contains(more, `"unit"`) {
		more += `, "unit": "day", "every": 1`
	}
	return sched(t, fmt.Sprintf(`{"repeat": {"zone": %q, "firstDay": %q, "lastDay": %q, "start": %q, "end": %q%s}}`, zone, first, last, start, end, more))
}

func show(ws []Window) string {
	var out []string
	for _, w := range ws {
		s := w.Start.Format("2006-01-02 15:04") + " to " + w.End.Format("2006-01-02 15:04")
		if w.PlannedEnd != nil {
			s += " not " + w.PlannedEnd.Format("2006-01-02 15:04")
		}
		out = append(out, s)
	}
	return strings.Join(out, "\n")
}

func want(t *testing.T, what string, ws []Window, err error, lines ...string) {
	t.Helper()
	if err != nil {
		t.Errorf("%s: %v", what, err)
		return
	}
	if got := show(ws); got != strings.Join(lines, "\n") {
		t.Errorf("%s:\n%s\nwant\n%s", what, got, strings.Join(lines, "\n"))
	}
}

// Local times over both clock changes, as exact instants. A start in the hour that is left out and an end in it are the moment
// of the change; of a time that comes twice a start is the first and an end the second.
func TestWindowsClockChanges(t *testing.T) {
	now := at("2026-01-15 00:00")
	for _, c := range []struct{ what, zone, day, start, end, want string }{
		{"spring", "Europe/London", "2026-03-29", "01:00", "03:30", "2026-03-29 01:00 to 2026-03-29 02:30"},
		{"autumn", "Europe/London", "2026-10-25", "01:00", "03:30", "2026-10-25 00:00 to 2026-10-25 03:30"},
		{"spring", "America/New_York", "2026-03-08", "01:00", "03:30", "2026-03-08 06:00 to 2026-03-08 07:30"},
		{"autumn", "America/New_York", "2026-11-01", "01:00", "03:30", "2026-11-01 05:00 to 2026-11-01 08:30"},
		{"autumn", "Australia/Sydney", "2026-04-05", "01:00", "03:30", "2026-04-04 14:00 to 2026-04-04 17:30"},
		{"spring", "Australia/Sydney", "2026-10-04", "01:00", "03:30", "2026-10-03 15:00 to 2026-10-03 16:30"},
		{"an ordinary day", "Asia/Tokyo", "2026-03-29", "01:00", "03:30", "2026-03-28 16:00 to 2026-03-28 18:30"},
		{"half an hour", "Australia/Lord_Howe", "2026-10-04", "02:10", "04:00", "2026-10-03 15:30 to 2026-10-03 17:00"},
		{"the end in the gap", "Europe/London", "2026-03-29", "00:30", "01:30", "2026-03-29 00:30 to 2026-03-29 01:00"},
		{"the start in the gap", "Europe/London", "2026-03-29", "01:30", "03:00", "2026-03-29 01:00 to 2026-03-29 02:00"},
		{"the end in the double hour", "Europe/London", "2026-10-25", "00:30", "01:30", "2026-10-24 23:30 to 2026-10-25 01:30"},
		{"the start in the double hour", "Europe/London", "2026-10-25", "01:30", "02:30", "2026-10-25 00:30 to 2026-10-25 02:30"},
		{"both in the double hour", "Europe/London", "2026-10-25", "01:15", "01:45", "2026-10-25 00:15 to 2026-10-25 01:45"},
		{"the whole short day", "Europe/London", "2026-03-29", "00:00", "24:00", "2026-03-29 00:00 to 2026-03-29 23:00"},
		{"the whole long day", "Europe/London", "2026-10-25", "00:00", "24:00", "2026-10-24 23:00 to 2026-10-26 00:00"},
	} {
		ws, err := Windows(repeat(t, c.zone, c.day, c.day, c.start, c.end, ""), now)
		want(t, c.zone+" "+c.what, ws, err, c.want)
	}
	// Nothing is left of an occurrence with both ends in the gap; the days beside it stay.
	ws, err := Windows(repeat(t, "Europe/London", "2026-03-28", "2026-03-30", "01:15", "01:45", ""), now)
	want(t, "both in the gap", ws, err, "2026-03-28 01:15 to 2026-03-28 01:45", "2026-03-30 00:15 to 2026-03-30 00:45")
	// The local time stays when the offset changes in between.
	ws, err = Windows(repeat(t, "America/New_York", "2026-03-07", "2026-03-09", "22:00", "02:00", ""), now)
	want(t, "over midnight", ws, err, "2026-03-08 03:00 to 2026-03-08 07:00", "2026-03-09 02:00 to 2026-03-09 06:00", "2026-03-10 02:00 to 2026-03-10 06:00")
	// Samoa had no 30 December 2011.
	ws, err = Windows(repeat(t, "Pacific/Apia", "2011-12-29", "2011-12-31", "10:00", "11:00", ""), at("2011-12-28 00:00"))
	want(t, "a day left out", ws, err, "2011-12-29 20:00 to 2011-12-29 21:00", "2011-12-30 20:00 to 2011-12-30 21:00")
}

func TestWindowsMonth(t *testing.T) {
	days := func(what string, first, last, more string, want ...string) {
		t.Helper()
		now := at(first+" 00:00").AddDate(0, 0, -1)
		ws, err := Windows(repeat(t, "UTC", first, last, "10:00", "11:00", more), now)
		if err != nil {
			t.Errorf("%s: %v", what, err)
			return
		}
		var got []string
		for _, w := range ws {
			got = append(got, w.Start.Format("01-02"))
		}
		if strings.Join(got, " ") != strings.Join(want, " ") {
			t.Errorf("%s: %v, want %v", what, got, want)
		}
	}
	days("day 31", "2027-01-31", "2027-06-30", `, "unit": "month", "every": 1, "monthDay": 31`, "01-31", "02-28", "03-31", "04-30", "05-31", "06-30")
	days("day 30 in a leap year", "2028-01-30", "2028-04-30", `, "unit": "month", "every": 1, "monthDay": 30`, "01-30", "02-29", "03-30", "04-30")
	days("day 29", "2027-02-01", "2027-03-31", `, "unit": "month", "every": 1, "monthDay": 29`, "02-28", "03-29")
	days("the last day", "2028-02-01", "2028-04-30", `, "unit": "month", "every": 1, "monthDay": "last"`, "02-29", "03-31", "04-30")
	days("every second month", "2027-01-15", "2027-07-31", `, "unit": "month", "every": 2, "monthDay": 1`, "03-01", "05-01", "07-01")
	days("over the year's end", "2027-11-30", "2028-03-01", `, "unit": "month", "every": 3, "monthDay": 31`, "11-30", "02-29")
	days("the second Sunday", "2027-01-01", "2027-04-30", `, "unit": "month", "every": 1, "nth": {"week": 2, "weekday": "sun"}`, "01-10", "02-14", "03-14", "04-11")
	days("the last Friday", "2027-01-01", "2027-05-31", `, "unit": "month", "every": 1, "nth": {"week": "last", "weekday": "fri"}`, "01-29", "02-26", "03-26", "04-30", "05-28")
	days("every third day", "2027-02-26", "2027-03-07", `, "unit": "day", "every": 3`, "02-26", "03-01", "03-04", "03-07")
	// 2027-01-06 is a Wednesday: its week counts, but not the Monday before it.
	days("two weekdays every second week", "2027-01-06", "2027-02-05", `, "unit": "week", "every": 2, "weekdays": ["fri", "mon"]`, "01-08", "01-18", "01-22", "02-01", "02-05")
	days("Sunday ends the week", "2027-01-06", "2027-01-31", `, "unit": "week", "every": 2, "weekdays": ["sun"]`, "01-10", "01-24")

	// The first day may be long past: what is over is left out, and the count goes on from it.
	ws, err := Windows(repeat(t, "UTC", "0001-01-01", "2027-01-20", "10:00", "11:00", `, "unit": "week", "every": 1, "weekdays": ["tue"]`), at("2027-01-05 10:30"))
	want(t, "long past", ws, err, "2027-01-05 10:30 to 2027-01-05 11:00", "2027-01-12 10:00 to 2027-01-12 11:00", "2027-01-19 10:00 to 2027-01-19 11:00")
}

func TestWindowsMergeAndLimits(t *testing.T) {
	now := at("2027-01-01 12:00")
	ws, err := Windows(repeat(t, "UTC", "2027-01-02", "2027-01-04", "20:00", "22:00", `, "endDay": 1`), now)
	want(t, "longer than the interval", ws, err, "2027-01-02 20:00 to 2027-01-05 22:00")
	ws, err = Windows(repeat(t, "UTC", "2027-01-01", "2027-01-02", "09:00", "17:00", ""), now)
	want(t, "begun before now", ws, err, "2027-01-01 12:00 to 2027-01-01 17:00", "2027-01-02 09:00 to 2027-01-02 17:00")
	ws, err = Windows(sched(t, `{"minutes": 90}`), now)
	want(t, "minutes", ws, err, "2027-01-01 12:00 to 2027-01-01 13:30")
	ws, err = Windows(once("2026-12-01 00:00", "2027-01-02 00:00"), now)
	want(t, "a past start", ws, err, "2027-01-01 12:00 to 2027-01-02 00:00")
	ws, err = Windows(Schedule{Until: once("2027-01-01 00:00", "2027-01-02 00:00").Until}, now)
	want(t, "no start", ws, err, "2027-01-01 12:00 to 2027-01-02 00:00")

	for _, c := range []struct {
		what string
		s    Schedule
		want string
	}{
		{"last day in 366 days", repeat(t, "UTC", "2027-01-02", "2028-01-02", "10:00", "11:00", ""), "<nil>"},
		{"last day in 367 days", repeat(t, "UTC", "2027-01-02", "2028-01-03", "10:00", "11:00", ""), CodeTooFar},
		{"start in 366 days", once("2028-01-02 12:00", "2028-01-02 13:00"), "<nil>"},
		{"start later", once("2028-01-02 12:01", "2028-01-02 13:00"), CodeTooFar},
		{"7 days", repeat(t, "UTC", "2027-01-02", "2027-01-02", "00:00", "24:00", `, "endDay": 6`), "<nil>"},
		{"equal instants", once("2027-01-02 12:00", "2027-01-02 12:00"), CodeTimesEqual},
		{"the end first", once("2027-01-03 12:00", "2027-01-02 12:00"), CodeNoWindow},
		{"over", once("2026-01-03 12:00", "2026-01-04 12:00"), CodeNoWindow},
		{"all over", repeat(t, "UTC", "2026-01-02", "2026-12-31", "10:00", "11:00", ""), CodeNoWindow},
		{"the last day first", repeat(t, "UTC", "2027-02-02", "2027-02-01", "10:00", "11:00", ""), CodeNoWindow},
		{"no such day", repeat(t, "UTC", "2027-02-02", "2027-02-05", "10:00", "11:00", `, "unit": "month", "every": 1, "monthDay": 20`), CodeNoWindow},
		{"unknown zone", repeat(t, "Europe/Atlantis", "2027-01-02", "2027-01-03", "10:00", "11:00", ""), CodeZone},
		{"the server's zone", repeat(t, "Local", "2027-01-02", "2027-01-03", "10:00", "11:00", ""), CodeZone},
		{"no zone", repeat(t, "", "2027-01-02", "2027-01-03", "10:00", "11:00", ""), CodeZone},
	} {
		if _, err := Windows(c.s, now); code(err) != c.want {
			t.Errorf("%s: %v, want %s", c.what, err, c.want)
		}
	}
	var many []Window
	for i := range MaxWindows + 1 {
		s := now.Add(time.Duration(i) * time.Hour)
		many = append(many, Window{Start: s, End: s.Add(time.Minute)})
	}
	if _, err := finish(nil, many, now); code(err) != CodeLimit {
		t.Errorf("401 windows: %v, want %s", err, CodeLimit)
	}
	if _, err := finish(nil, many[1:], now); err != nil {
		t.Errorf("400 windows: %v", err)
	}
}

// 30 days without a break are the most, on the finished windows. The limit has two hours more, so that 30 days of the calendar fit whatever the clocks do.
func TestWindowsLongest(t *testing.T) {
	now := at("2027-01-01 00:00")
	minute := int64(1)
	month := int64(30 * 24 * 60)
	over := month + minute
	huge := int64(1) << 62
	for _, c := range []struct {
		what string
		s    Schedule
		want string
	}{
		{"one-off of 30 days", once("2027-02-01 00:00", "2027-03-03 00:00"), "<nil>"},
		{"and two hours", once("2027-02-01 00:00", "2027-03-03 02:00"), "<nil>"},
		{"and a minute", once("2027-02-01 00:00", "2027-03-03 02:01"), CodeTooLong},
		{"30 days in minutes", Schedule{Minutes: &month}, "<nil>"},
		{"and a minute more", Schedule{Minutes: &over}, CodeTooLong},
		{"no end to speak of", Schedule{Until: &huge}, CodeTooLong},
		{"minutes over every number", Schedule{Minutes: &huge}, CodeTooLong},
		{"30 whole days", repeat(t, "UTC", "2027-02-01", "2027-03-02", "00:00", "24:00", ""), "<nil>"},
		{"31 whole days", repeat(t, "UTC", "2027-02-01", "2027-03-03", "00:00", "24:00", ""), CodeTooLong},
		{"daily for 7 days", repeat(t, "UTC", "2027-02-01", "2027-03-01", "00:00", "24:00", `, "endDay": 6`), CodeTooLong},
		{"gaps of 14 minutes", repeat(t, "UTC", "2027-02-01", "2027-03-31", "00:14", "24:00", ""), CodeTooLong},
		{"gaps of 15 minutes", repeat(t, "UTC", "2027-02-01", "2027-12-31", "00:15", "24:00", ""), "<nil>"},
		{"weeks that touch", repeat(t, "UTC", "2027-02-01", "2027-03-31", "00:00", "24:00", `, "endDay": 6, "unit": "week", "every": 1, "weekdays": ["mon"]`), CodeTooLong},
		{"30 days and the hour of a clock change", repeat(t, "Europe/London", "2027-10-10", "2027-11-08", "00:00", "24:00", ""), "<nil>"},
		{"31 days in spring", repeat(t, "Europe/London", "2027-03-10", "2027-04-09", "00:00", "24:00", ""), CodeTooLong},
	} {
		if _, err := Windows(c.s, now); code(err) != c.want {
			t.Errorf("%s: %v, want %s", c.what, err, c.want)
		}
	}
	// What is already over counts for the rest of an unbroken mute.
	month30 := []Window{{Start: at("2027-01-01 00:00"), End: at("2027-01-31 00:00")}}
	if _, err := Change(month30, once("2027-01-31 00:10", "2027-01-31 03:00"), at("2027-01-31 00:05")); code(err) != CodeTooLong {
		t.Errorf("on after 30 days: %v, want %s", err, CodeTooLong)
	}
	ws, err := Change(month30, once("2027-01-31 00:15", "2027-01-31 01:00"), at("2027-01-31 00:05"))
	want(t, "after a break", ws, err, "2027-01-01 00:00 to 2027-01-31 00:00", "2027-01-31 00:15 to 2027-01-31 01:00")
	// Extending counts from the first start, however often.
	s, ws := once("2027-01-01 00:00", "2027-01-29 00:00"), []Window{{Start: at("2027-01-01 00:00"), End: at("2027-01-29 00:00")}}
	for i := range 2 {
		if ws, err = Extend(s, ws, 24*60, at("2027-01-10 00:00")); err != nil {
			t.Fatalf("extension %d: %v", i, err)
		}
	}
	want(t, "extended", ws, nil, "2027-01-01 00:00 to 2027-01-31 00:00")
	for _, c := range []struct {
		n    int64
		want string
	}{{120, "<nil>"}, {121, CodeTooLong}, {huge, CodeTooLong}, {0, CodeSchema}, {-5, CodeSchema}} {
		if _, err := Extend(s, ws, c.n, at("2027-01-10 00:00")); code(err) != c.want {
			t.Errorf("extend by %d: %v, want %s", c.n, err, c.want)
		}
	}
	if _, err := Extend(s, ws, 5, at("2027-02-01 00:00")); code(err) != CodeNoWindow {
		t.Errorf("extend one that is over: %v", err)
	}
	if _, err := Extend(repeat(t, "UTC", "2027-01-02", "2027-01-03", "10:00", "11:00", ""), ws, 5, at("2027-01-10 00:00")); code(err) != CodeRepeats {
		t.Errorf("extend a repeating one: %v", err)
	}
}

// 30 days of the calendar, noon to noon, fit over every clock change, and 31 never do; also over one of half an hour and one of two hours.
func TestWindowsCalendarDays(t *testing.T) {
	for _, zone := range []string{"America/New_York", "Australia/Lord_Howe", "Antarctica/Troll"} {
		loc, err := gotmpl.Zone(zone)
		if err != nil {
			t.Fatal(err)
		}
		lengths := map[time.Duration]bool{}
		for d := range 365 {
			from := time.Date(2026, 1, 1+d, 12, 0, 0, 0, loc)
			for days, want := range map[int]string{30: "<nil>", 31: CodeTooLong} {
				until := from.AddDate(0, 0, days)
				if days == 30 {
					lengths[until.Sub(from)] = true
				}
				f, u := from.UnixMilli(), until.UnixMilli()
				if _, err := Windows(Schedule{From: &f, Until: &u}, from.Add(-time.Hour)); code(err) != want {
					t.Errorf("%d days from %v: %v, want %s", days, from, err, want)
				}
			}
		}
		if len(lengths) != 3 {
			t.Errorf("%s: 30 days last %v; both changes should be among them", zone, lengths)
		}
	}
}

func TestScheduleForm(t *testing.T) {
	r := func(more string) string {
		return `{"repeat": {"zone": "UTC", "start": "10:00", "end": "11:00", "firstDay": "2027-01-01", "lastDay": "2027-01-05"` + more + `}}`
	}
	for raw, want := range map[string]string{
		`{}`:                               CodeEndMissing,
		`{"from": 1}`:                      CodeEndMissing,
		`{"minutes": 5, "until": 9}`:       CodeSchema,
		`{"minutes": 0}`:                   CodeSchema,
		`{"minutes": 1.5}`:                 CodeSchema,
		`{"minutes": "5"}`:                 CodeSchema,
		`{"until": null}`:                  CodeSchema,
		`{"cron": "x"}`:                    CodeSchema,
		r(`, "unit": "day", "every": 1`):   "<nil>",
		r(`, "unit": "day", "every": 0`):   CodeSchema,
		r(`, "unit": "day"`):               CodeSchema,
		r(`, "unit": "year", "every": 1`):  CodeSchema,
		r(`, "unit": "week", "every": 1`):  CodeSchema,
		r(`, "unit": "month", "every": 1`): CodeSchema,
		r(`, "unit": "day", "every": 1, "weekdays": ["mon"]`):                                   CodeSchema,
		r(`, "unit": "week", "every": 1, "weekdays": ["Mon"]`):                                  CodeSchema,
		r(`, "unit": "week", "every": 1, "weekdays": ["mon", "mon"]`):                           CodeSchema,
		r(`, "unit": "month", "every": 1, "monthDay": 32`):                                      CodeSchema,
		r(`, "unit": "month", "every": 1, "monthDay": 0`):                                       CodeSchema,
		r(`, "unit": "month", "every": 1, "monthDay": -1`):                                      CodeSchema,
		r(`, "unit": "month", "every": 1, "monthDay": "first"`):                                 CodeSchema,
		r(`, "unit": "month", "every": 1, "nth": {"week": 5, "weekday": "mon"}`):                CodeSchema,
		r(`, "unit": "month", "every": 1, "nth": {"weekday": "mon"}`):                           CodeSchema,
		r(`, "unit": "month", "every": 1, "monthDay": 1, "nth": {"week": 1, "weekday": "mon"}`): CodeSchema,
		r(`, "unit": "day", "every": 1, "endDay": -1`):                                          CodeSchema,
		r(`, "unit": "day", "every": 1, "endDay": 7`):                                           CodeTooLong,
		strings.Replace(r(`, "unit": "day", "every": 1`), "11:00", "10:00", 1):                  CodeTimesEqual,
		strings.Replace(r(`, "unit": "day", "every": 1, "endDay": 1`), "11:00", "10:00", 1):     "<nil>",
		strings.Replace(r(`, "unit": "day", "every": 1`), "11:00", "25:00", 1):                  CodeSchema,
		strings.Replace(r(`, "unit": "day", "every": 1`), "10:00", "24:00", 1):                  CodeSchema,
		strings.Replace(r(`, "unit": "day", "every": 1`), "10:00", "9:00", 1):                   CodeSchema,
		strings.Replace(r(`, "unit": "day", "every": 1`), "2027-01-01", "2027-02-30", 1):        CodeSchema,
		strings.Replace(r(`, "unit": "day", "every": 1`), `, "lastDay": "2027-01-05"`, "", 1):   CodeEndMissing,
	} {
		s, err := ParseSchedule([]byte(raw))
		if code(err) != want {
			t.Errorf("ParseSchedule(%s) = %v, want %s", raw, err, want)
		}
		if err != nil {
			continue
		}
		b, _ := json.Marshal(s)
		if back := sched(t, string(b)); !back.Same(s) || !reflect.DeepEqual(back, s) {
			t.Errorf("%s comes back as %s", raw, b)
		}
	}
	const month = `, "unit": "month", "every": 1, "monthDay": "last"`
	b, _ := json.Marshal(sched(t, r(month)))
	if !strings.Contains(string(b), `"monthDay":"last"`) {
		t.Errorf("the last day is written %s", b)
	}
	a, c := sched(t, r(`, "unit": "week", "every": 1, "weekdays": ["mon", "fri"]`)), sched(t, r(`, "unit": "week", "every": 1, "weekdays": ["fri", "mon"]`))
	if !a.Same(c) || a.Same(sched(t, r(month))) || a.Repeat.Weekdays[0] != "mon" {
		t.Error("Same: the order of the weekdays doesn't count, and nothing is sorted in place")
	}
}

var sam = core.Actor{Kind: core.ActorUser, ID: uuid.MustParse("00000000-0000-0000-0000-000000000005")}

// What a change of the schedule does to each stored window.
func TestWindowsPut(t *testing.T) {
	stored := []Window{
		{Start: at("2027-01-04 01:00"), End: at("2027-01-04 03:00")},
		{Start: at("2027-01-05 01:00"), End: at("2027-01-05 03:00")},
		{Start: at("2027-01-06 01:00"), End: at("2027-01-06 03:00")},
	}
	during := at("2027-01-05 02:00")
	ws, err := Change(stored, repeat(t, "UTC", "2027-01-05", "2027-01-06", "00:30", "04:00", ""), during)
	want(t, "longer", ws, err, "2027-01-04 01:00 to 2027-01-04 03:00", "2027-01-05 01:00 to 2027-01-05 04:00", "2027-01-06 00:30 to 2027-01-06 04:00")
	ws, err = Change(stored, repeat(t, "UTC", "2027-01-05", "2027-01-06", "04:00", "05:00", ""), during)
	want(t, "not now any more", ws, err, "2027-01-04 01:00 to 2027-01-04 03:00", "2027-01-05 01:00 to 2027-01-05 02:00", "2027-01-05 04:00 to 2027-01-05 05:00",
		"2027-01-06 04:00 to 2027-01-06 05:00")
	ws, err = Change(stored, once("2027-01-05 02:10", "2027-01-05 02:30"), during)
	want(t, "on in 10 minutes", ws, err, "2027-01-04 01:00 to 2027-01-04 03:00", "2027-01-05 01:00 to 2027-01-05 02:30")
	ws, err = Change(stored, repeat(t, "Asia/Tokyo", "2027-01-05", "2027-01-07", "01:00", "03:00", ""), during)
	want(t, "another zone", ws, err, "2027-01-04 01:00 to 2027-01-04 03:00", "2027-01-05 01:00 to 2027-01-05 02:00", "2027-01-05 16:00 to 2027-01-05 18:00",
		"2027-01-06 16:00 to 2027-01-06 18:00")
	if _, err = Change(stored, once("2027-01-05 00:00", "2027-01-05 01:30"), during); code(err) != CodeNoWindow {
		t.Errorf("nothing left: %v, want %s", err, CodeNoWindow)
	}
	between := at("2027-01-05 12:00")
	ws, err = Change(stored, repeat(t, "UTC", "2027-01-04", "2027-01-05", "11:00", "13:00", ""), between)
	want(t, "none in progress", ws, err, "2027-01-04 01:00 to 2027-01-04 03:00", "2027-01-05 01:00 to 2027-01-05 03:00", "2027-01-05 12:00 to 2027-01-05 13:00")

	ended, err := EndWindow(stored, during, sam)
	want(t, "ended by hand", ended, err, "2027-01-04 01:00 to 2027-01-04 03:00", "2027-01-05 01:00 to 2027-01-05 02:00 not 2027-01-05 03:00", "2027-01-06 01:00 to 2027-01-06 03:00")
	if len(ended) > 1 && ended[1].EndedBy != sam {
		t.Errorf("ended by %v", ended[1].EndedBy)
	}
	if stored[1].PlannedEnd != nil {
		t.Error("EndWindow changed its argument")
	}
	const past, gone = "2027-01-04 01:00 to 2027-01-04 03:00", "2027-01-05 01:00 to 2027-01-05 02:00 not 2027-01-05 03:00"
	soon := during.Add(time.Minute)
	for _, c := range []struct {
		what string
		s    Schedule
		now  time.Time
		want []string
	}{
		{"the same times", repeat(t, "UTC", "2027-01-04", "2027-01-06", "01:00", "03:00", ""), soon, []string{"2027-01-06 01:00 to 2027-01-06 03:00"}},
		{"another last day", repeat(t, "UTC", "2027-01-04", "2027-01-07", "01:00", "03:00", ""), soon, []string{"2027-01-06 01:00 to 2027-01-06 03:00", "2027-01-07 01:00 to 2027-01-07 03:00"}},
		{"longer", repeat(t, "UTC", "2027-01-04", "2027-01-05", "00:00", "05:00", ""), soon, []string{"2027-01-05 03:00 to 2027-01-05 05:00"}},
		{"another zone", repeat(t, "Europe/Paris", "2027-01-04", "2027-01-05", "03:15", "05:00", ""), soon, []string{"2027-01-05 03:00 to 2027-01-05 04:00"}},
		{"from now", sched(t, `{"minutes": 120}`), soon, []string{"2027-01-05 03:00 to 2027-01-05 04:01"}},
		{"after the planned end", repeat(t, "UTC", "2027-01-05", "2027-01-05", "01:00", "05:00", ""), at("2027-01-05 04:00"), []string{"2027-01-05 04:00 to 2027-01-05 05:00"}},
	} {
		ws, err := Change(ended, c.s, c.now)
		want(t, "ended, then "+c.what, ws, err, append([]string{past, gone}, c.want...)...)
	}
	if _, err := Change(ended, sched(t, `{"minutes": 30}`), soon); code(err) != CodeNoWindow {
		t.Errorf("only before the planned end: %v, want %s", err, CodeNoWindow)
	}
	if _, err := EndWindow(ended, soon, sam); code(err) != CodeNoWindow {
		t.Errorf("end it twice: %v", err)
	}
	want(t, "all of it", EndAll(stored, during, sam), nil, past, gone)
	want(t, "all of it between two windows", EndAll(stored, between, sam), nil, past, "2027-01-05 01:00 to 2027-01-05 03:00")
	if got := LastEnd(ended); !got.Equal(at("2027-01-06 03:00")) || !LastEnd(nil).IsZero() {
		t.Errorf("last end %v", got)
	}
}

// Whatever is done to a silence afterwards: a window ended by hand stays ended until its planned end, what has begun
// isn't written again, and nothing mutes for more than 30 days without a break.
func TestEndedStaysEnded(t *testing.T) {
	zones := []string{"UTC", "Europe/London", "America/New_York", "Asia/Kolkata"}
	units := []string{`"unit": "day", "every": 1`, `"unit": "day", "every": 2`, `"unit": "week", "every": 1, "weekdays": ["mon", "thu"]`,
		`"unit": "month", "every": 1, "monthDay": "last"`}
	type span struct{ from, to time.Time }
	ends, changes := 0, 0
	for seed := range uint64(400) {
		r := rand.New(rand.NewPCG(seed, 1)) // #nosec G404 -- a test that can be repeated
		now := at("2027-03-01 00:00").Add(time.Duration(r.IntN(300*24*60)) * time.Minute)
		random := func() Schedule {
			if r.IntN(4) == 0 {
				m := int64(1 + r.IntN(40*24*60))
				return Schedule{Minutes: &m}
			}
			first := now.AddDate(0, 0, -r.IntN(10))
			return repeat(t, zones[r.IntN(4)], first.Format(time.DateOnly), now.AddDate(0, 0, r.IntN(60)).Format(time.DateOnly),
				fmt.Sprintf("%02d:%02d", r.IntN(24), r.IntN(60)), "23:59", fmt.Sprintf(`, "endDay": %d, `, r.IntN(4))+units[r.IntN(4)])
		}
		var ws []Window
		var ended []span
		for range 30 {
			before := ws
			if r.IntN(3) == 0 {
				if next, err := EndWindow(ws, now, sam); err == nil {
					ended = append(ended, span{now, *next[Current(ws, now)].PlannedEnd})
					ws = next
					ends++
				}
			} else if next, err := Change(ws, random(), now); err == nil {
				ws = next
				changes++
				for _, w := range before {
					if !w.Start.Before(now) {
						continue
					}
					kept := false
					for _, n := range ws {
						kept = kept || (n.Start.Equal(w.Start) && (w.End.After(now) || n.End.Equal(w.End)))
					}
					if !kept {
						t.Fatalf("seed %d: at %v the window from %v is gone:\n%s", seed, now, w.Start, show(ws))
					}
				}
			}
			for _, e := range ended {
				for _, w := range ws {
					if w.Start.Before(e.to) && w.End.After(e.from) {
						t.Fatalf("seed %d: ended from %v to %v, but there is\n%s", seed, e.from, e.to, show(ws))
					}
				}
			}
			var begin, end time.Time
			for i, w := range ws {
				if i > 0 && w.Start.Before(ws[i-1].End) {
					t.Fatalf("seed %d: windows overlap:\n%s", seed, show(ws))
				}
				if i == 0 || w.Start.Sub(end) >= JoinGap {
					begin = w.Start
				}
				if end = w.End; end.Sub(begin) > MaxMute {
					t.Fatalf("seed %d: mute from %v to %v:\n%s", seed, begin, end, show(ws))
				}
			}
			now = now.Add(time.Duration(r.IntN(36*60)) * time.Minute)
		}
	}
	if ends < 500 || changes < 2000 {
		t.Errorf("only %d ends and %d changes", ends, changes)
	}
}
