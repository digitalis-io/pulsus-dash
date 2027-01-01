package alertcore

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/santhosh-tekuri/jsonschema/v6"

	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
)

// corpusDir is the shared transition corpus (T16-001).
const corpusDir = "../../../wire/fixtures/alert-core"

// corpusCaseNames are the cases of plan #567 §5; TestCorpusStrict requires each one.
var corpusCaseNames = func() []string {
	names := []string{
		"threshold-for-keep", "threshold-short-crossing", "for-zero", "keep-firing-retrigger",
		"resolved-retrigger-and-hold", "restore-pending", "rerun-same-tick", "nodata-alert",
		"nodata-alert-for", "nodata-alert-missed-ticks", "nodata-alert-error-between", "resolved-nodata-alert",
		"nodata-off-gaps", "nodata-off-pending", "nodata-off-pending-gone", "nodata-off-firing-gone", "nodata-off-firing-back",
		"nodata-off-firing-gone-slow", "nodata-off-firing-gone-long-for", "nodata-off-firing-gone-held", "normal-nodata-off",
		"resolved-nodata-off", "nodata-turned-off", "nodata-turned-off-error", "nodata-after-error", "ignore-freezes-for",
		"firing-marks-fired-count", "ignore-flap-window-expires", "ignore-silence-maintenance",
		"error-alert", "error-keeplast", "error-ok", "absence", "range", "change",
		"flags-silence-maintenance", "paused", "pause-resume-window", "resume-nodata-off", "resume-error-ignore", "resume-error-first", "flapping-8m",
		"flapping-8m-damped", "flapping-1m-damped", "flapping-damped-flip-back", "flapping-damped-skip",
		"flapping-clears", "slo-burn",
		"firing-error-nodata", "firing-error-nodata-alert", "firing-error-nodata-for", "firing-error-gone", "firing-gone-back-bad",
		"firing-gone-error", "firing-gone-pending-nodata", "firing-paused-nodata", "firing-paused-for", "firing-damped-paused-nodata",
		"nodata-paused-nodata", "nodata-alert-single-failures", "nodata-alert-failure-in-for", "absence-firing-error", "absence-firing-error-alert",
	}
	for _, at := range []string{"normal", "firing"} {
		for _, p := range []string{"ignore", "keeplast", "ok"} {
			names = append(names, at+"-error-"+p)
		}
	}
	for _, p := range []string{"alert", "ignore", "keeplast", "ok"} {
		names = append(names, "resolved-error-"+p)
	}
	for _, p := range []string{"alert", "keeplast", "ok", "ignore"} {
		names = append(names, "absence-errors-"+p)
	}
	return names
}()

// fxNumber is a corpus number: a JSON number, or "NaN", "+Inf" or "-Inf".
type fxNumber float64

func (n *fxNumber) UnmarshalJSON(b []byte) error {
	var s string
	if err := json.Unmarshal(b, &s); err == nil {
		switch s {
		case "NaN":
			*n = fxNumber(math.NaN())
		case "+Inf":
			*n = fxNumber(math.Inf(1))
		case "-Inf":
			*n = fxNumber(math.Inf(-1))
		default:
			return fmt.Errorf("number %q", s)
		}
		return nil
	}
	var f float64
	if err := json.Unmarshal(b, &f); err != nil {
		return err
	}
	*n = fxNumber(f)
	return nil
}

type fxResult struct {
	Kind  string    `json:"kind"`
	Value *fxNumber `json:"value"`
	Past  *fxNumber `json:"past"`
}

type fxTick struct {
	T           string   `json:"t"`
	Result      fxResult `json:"result"`
	Silenced    bool     `json:"silenced"`
	Maintenance bool     `json:"maintenance"`
	Health      *string  `json:"health"`
}

type fxTransition struct {
	T       string   `json:"t"`
	From    string   `json:"from"`
	To      string   `json:"to"`
	Flags   []string `json:"flags"`
	Data    string   `json:"data"`
	History bool     `json:"history"`
	Outbox  bool     `json:"outbox"`
	Unseen  string   `json:"unseen"`
}

type fxCase struct {
	Version int             `json:"version"`
	Name    string          `json:"name"`
	About   string          `json:"about"`
	Rule    json.RawMessage `json:"rule"`
	Counts  bool            `json:"counts"`
	Initial json.RawMessage `json:"initial"`
	Ticks   []fxTick        `json:"ticks"`
	Expect  []fxTransition  `json:"expect"`
}

// corpusCase is a decoded, checked corpus case.
type corpusCase struct {
	file    string
	fx      fxCase
	rule    CoreRule
	initial InstanceState
	ticks   []TickInput
	health  []Health // "" = not asserted
	expect  []Transition
}

var (
	ruleKeys      = []string{"kind", "condition", "interval", "for", "keepFiringFor", "severity", "noData", "error", "damping"}
	conditionKeys = []string{"type", "ref", "op", "value", "low", "high", "by", "byMode", "over", "minScore", "objective", "windows"}
	instanceKeys  = []string{"state", "since", "lastEval", "activeAt", "firedAt", "resolvedAt", "keepFiringSince",
		"absentSince", "noDataSince", "missed", "errors", "flags", "data", "flaps", "notified", "notifiedFlags", "notifiedData"}
	states      = []State{Normal, Pending, Firing, Resolved, NoData, Error, Paused}
	dataStates  = []DataStatus{DataOK, DataNoData, DataError}
	healthNames = []Health{HealthOK, HealthWatch, HealthDegraded, HealthFailing, HealthUnknown}
	resultKinds = []ResultKind{ResultValue, ResultNoSeries, ResultError, ResultPaused}
	policies    = []Policy{PolicyAlert, PolicyIgnore, PolicyKeepLast, PolicyOK}
)

func strictDecode(b []byte, v any) error {
	d := json.NewDecoder(bytes.NewReader(b))
	d.DisallowUnknownFields()
	if err := d.Decode(v); err != nil {
		return err
	}
	if d.More() {
		return errors.New("trailing data")
	}
	return nil
}

// keysWithin checks that raw is an object whose keys are all in allowed, and that it has every
// key of required.
func keysWithin(raw []byte, allowed, required []string) error {
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		return err
	}
	for k := range m {
		if !slices.Contains(allowed, k) {
			return fmt.Errorf("key %q not allowed", k)
		}
	}
	for _, k := range required {
		if _, ok := m[k]; !ok {
			return fmt.Errorf("key %q missing", k)
		}
	}
	return nil
}

// fxTime reads an RFC 3339 UTC time with Z and whole seconds as unix ms.
func fxTime(s string) (int64, error) {
	t, err := time.Parse(time.RFC3339, s)
	if err != nil {
		return 0, err
	}
	if t.UTC().Format("2006-01-02T15:04:05Z") != s {
		return 0, fmt.Errorf("time %q is not UTC with Z and whole seconds", s)
	}
	return t.UnixMilli(), nil
}

func fxFlags(names []string) (Flags, error) {
	if names == nil {
		return 0, errors.New("flags absent")
	}
	b, err := json.Marshal(names)
	if err != nil {
		return 0, err
	}
	var f Flags
	if err := json.Unmarshal(b, &f); err != nil {
		return 0, err
	}
	// The corpus writes flags in the fixed order.
	canon, err := json.Marshal(f)
	if err != nil {
		return 0, err
	}
	if !bytes.Equal(canon, b) {
		return 0, fmt.Errorf("flags %s not in the order %s", b, canon)
	}
	return f, nil
}

// The patterns and enums of the case schema that the strict decode and FromSpec do not check
// (#588): decodeCase enforces them, so Go and TS refuse the same files.
var (
	namePattern     = regexp.MustCompile(`^[a-z0-9-]{1,64}$`)
	intervalPattern = regexp.MustCompile(`^[1-9][0-9]{0,4}[smh]$`)
	durationPattern = regexp.MustCompile(`^(0|[1-9][0-9]{0,4}[smh])$`)
	overPattern     = regexp.MustCompile(`^[1-9][0-9]{0,4}[smhd]$`)
	specKinds       = []string{"threshold", "sloBurn", "entityTemplate", "anomaly", "absence", "journey", "composite"}
	condTypes       = []string{"threshold", "range", "change", "noData", "anomaly", "sloBurn"}
	condOpNames     = []string{OpAbove, OpBelow, OpInside, OpOutside, OpIncrease, OpDecrease}
	byModes         = []string{"absolute", "percent"}
	instanceTimes   = []string{"since", "lastEval", "activeAt", "firedAt", "resolvedAt", "keepFiringSince", "absentSince", "noDataSince"}
)

// maxMs is the largest instance time, 2^53 − 1 (a JSON number the TS twin reads exactly).
const maxMs = 1<<53 - 1

// checkBounds is the case schema's patterns, enums and bounds on a strictly decoded case.
func checkBounds(fx fxCase) error {
	if !namePattern.MatchString(fx.Name) {
		return fmt.Errorf("name %q does not match %s", fx.Name, namePattern)
	}
	var r struct {
		Kind          string  `json:"kind"`
		Interval      string  `json:"interval"`
		For           string  `json:"for"`
		KeepFiringFor *string `json:"keepFiringFor"`
		Condition     struct {
			Type     string   `json:"type"`
			Ref      *string  `json:"ref"`
			Op       *string  `json:"op"`
			ByMode   *string  `json:"byMode"`
			Over     *string  `json:"over"`
			MinScore *float64 `json:"minScore"`
			Windows  []struct {
				Long, Short string
			} `json:"windows"`
		} `json:"condition"`
	}
	if err := json.Unmarshal(fx.Rule, &r); err != nil {
		return fmt.Errorf("rule: %w", err)
	}
	cond := r.Condition
	switch {
	case !slices.Contains(specKinds, r.Kind):
		return fmt.Errorf("rule kind %q", r.Kind)
	case !slices.Contains(condTypes, cond.Type):
		return fmt.Errorf("condition type %q", cond.Type)
	case cond.Op != nil && !slices.Contains(condOpNames, *cond.Op):
		return fmt.Errorf("condition op %q", *cond.Op)
	case cond.ByMode != nil && !slices.Contains(byModes, *cond.ByMode):
		return fmt.Errorf("condition byMode %q", *cond.ByMode)
	case cond.Over != nil && !overPattern.MatchString(*cond.Over):
		return fmt.Errorf("condition over %q", *cond.Over)
	case cond.MinScore != nil && (*cond.MinScore < 0 || *cond.MinScore > 1):
		return fmt.Errorf("condition minScore %v", *cond.MinScore)
	case cond.Ref != nil && !slices.Contains([]string{"A", "B", "C", "D"}, *cond.Ref):
		return fmt.Errorf("condition ref %q", *cond.Ref)
	case cond.Windows != nil && (len(cond.Windows) == 0 || len(cond.Windows) > 4):
		return fmt.Errorf("condition windows: %d pairs", len(cond.Windows))
	case !intervalPattern.MatchString(r.Interval):
		return fmt.Errorf("interval %q", r.Interval)
	}
	for _, w := range cond.Windows {
		if !overPattern.MatchString(w.Long) || !overPattern.MatchString(w.Short) {
			return fmt.Errorf("condition window %q/%q", w.Long, w.Short)
		}
	}
	switch {
	case !durationPattern.MatchString(r.For):
		return fmt.Errorf("for %q", r.For)
	case r.KeepFiringFor != nil && !durationPattern.MatchString(*r.KeepFiringFor):
		return fmt.Errorf("keepFiringFor %q", *r.KeepFiringFor)
	}
	if bytes.Equal(bytes.TrimSpace(fx.Initial), []byte("null")) {
		return nil
	}
	var in map[string]json.RawMessage
	if err := json.Unmarshal(fx.Initial, &in); err != nil {
		return fmt.Errorf("initial: %w", err)
	}
	msOf := func(name string, raw json.RawMessage) error {
		n, err := strconv.ParseInt(string(raw), 10, 64)
		if err != nil || n < 0 || n > maxMs {
			return fmt.Errorf("initial %s %s is not a time in [0, 2^53 - 1]", name, raw)
		}
		return nil
	}
	for _, k := range instanceTimes {
		if err := msOf(k, in[k]); err != nil {
			return err
		}
	}
	if n, err := strconv.Atoi(string(in["errors"])); err != nil || n < 0 || n > errorsToEnter {
		return fmt.Errorf("initial errors %s is not in [0, 2]", in["errors"])
	}
	if n, err := strconv.Atoi(string(in["missed"])); err != nil || n < 0 || n > missesToAct {
		return fmt.Errorf("initial missed %s is not in [0, 3]", in["missed"])
	}
	var flaps []json.RawMessage
	if err := json.Unmarshal(in["flaps"], &flaps); err != nil || len(flaps) > flapCap {
		return fmt.Errorf("initial flaps: more than %d or not an array", flapCap)
	}
	for _, f := range flaps {
		if err := msOf("flap", f); err != nil {
			return err
		}
	}
	return nil
}

func decodeCase(file string, raw []byte) (corpusCase, error) {
	c := corpusCase{file: file}
	if err := strictDecode(raw, &c.fx); err != nil {
		return c, err
	}
	fx := c.fx
	if err := keysWithin(raw, []string{"version", "name", "about", "rule", "counts", "initial", "ticks", "expect"},
		[]string{"version", "name", "about", "rule", "initial", "ticks", "expect"}); err != nil {
		return c, err
	}
	if fx.Version != 1 {
		return c, fmt.Errorf("version %d", fx.Version)
	}
	if err := checkBounds(fx); err != nil {
		return c, err
	}
	if fx.Name+".json" != filepath.Base(file) {
		return c, fmt.Errorf("name %q does not match the file", fx.Name)
	}
	if fx.About == "" {
		return c, errors.New("about empty")
	}
	if err := keysWithin(fx.Rule, ruleKeys, []string{"kind", "condition", "interval", "for", "severity"}); err != nil {
		return c, fmt.Errorf("rule: %w", err)
	}
	var sr struct {
		Condition json.RawMessage `json:"condition"`
	}
	if err := json.Unmarshal(fx.Rule, &sr); err != nil {
		return c, err
	}
	if err := keysWithin(sr.Condition, conditionKeys, []string{"type"}); err != nil {
		return c, fmt.Errorf("rule condition: %w", err)
	}
	var spec rulespec.Rule
	if err := strictDecode(fx.Rule, &spec); err != nil {
		return c, fmt.Errorf("rule: %w", err)
	}
	rule, err := FromSpec(&spec)
	if err != nil {
		return c, fmt.Errorf("rule: %w", err)
	}
	rule.Counts = fx.Counts
	c.rule = rule
	c.initial = NewInstance()
	if !bytes.Equal(bytes.TrimSpace(fx.Initial), []byte("null")) {
		if err := keysWithin(fx.Initial, append(slices.Clone(instanceKeys), "unseen", "openSince", "held", "notifiedUnseen"), instanceKeys); err != nil {
			return c, fmt.Errorf("initial: %w", err)
		}
		if err := strictDecode(fx.Initial, &c.initial); err != nil {
			return c, fmt.Errorf("initial: %w", err)
		}
		if !slices.Contains(states, c.initial.State) || !slices.Contains(states, c.initial.Notified) ||
			!slices.Contains(dataStates, c.initial.Data) || !slices.Contains(dataStates, c.initial.NotifiedData) {
			return c, errors.New("initial: unknown state or data status")
		}
	}
	if len(fx.Ticks) == 0 {
		return c, errors.New("no ticks")
	}
	var last int64
	for i, tk := range fx.Ticks {
		t, err := fxTime(tk.T)
		if err != nil {
			return c, fmt.Errorf("tick %d: %w", i, err)
		}
		if i > 0 && (t < last || (t == last && fx.Name != "rerun-same-tick")) {
			return c, fmt.Errorf("tick %d: time %s not after the previous tick", i, tk.T)
		}
		last = t
		kind := ResultKind(tk.Result.Kind)
		if !slices.Contains(resultKinds, kind) {
			return c, fmt.Errorf("tick %d: result kind %q", i, tk.Result.Kind)
		}
		if (kind == ResultValue) != (tk.Result.Value != nil) || (kind != ResultValue && kind != ResultNoSeries && tk.Result.Past != nil) {
			return c, fmt.Errorf("tick %d: value and past only for kind value, value required", i)
		}
		in := TickInput{T: t, Silenced: tk.Silenced, Maintenance: tk.Maintenance, Result: Result{Kind: kind}}
		if tk.Result.Value != nil {
			in.Result.Value = float64(*tk.Result.Value)
		}
		if tk.Result.Past != nil {
			p := float64(*tk.Result.Past)
			in.Result.Past = &p
		}
		c.ticks = append(c.ticks, in)
		h := Health("")
		if tk.Health != nil {
			h = Health(*tk.Health)
			if !slices.Contains(healthNames, h) {
				return c, fmt.Errorf("tick %d: health %q", i, *tk.Health)
			}
		}
		c.health = append(c.health, h)
	}
	var rawExpect struct {
		Expect []json.RawMessage `json:"expect"`
	}
	if err := json.Unmarshal(raw, &rawExpect); err != nil {
		return c, err
	}
	for i, e := range rawExpect.Expect {
		all := []string{"t", "from", "to", "flags", "data", "history", "outbox"}
		if err := keysWithin(e, append(all, "unseen"), all); err != nil {
			return c, fmt.Errorf("expect %d: %w", i, err)
		}
	}
	for i, e := range fx.Expect {
		t, err := fxTime(e.T)
		if err != nil {
			return c, fmt.Errorf("expect %d: %w", i, err)
		}
		f, err := fxFlags(e.Flags)
		if err != nil {
			return c, fmt.Errorf("expect %d: %w", i, err)
		}
		from, to, data := State(e.From), State(e.To), DataStatus(e.Data)
		if !slices.Contains(states, from) || !slices.Contains(states, to) || !slices.Contains(dataStates, data) {
			return c, fmt.Errorf("expect %d: unknown state or data status", i)
		}
		if u := State(e.Unseen); u != "" && u != Firing && u != NoData {
			return c, fmt.Errorf("expect %d: unseen %q", i, u)
		}
		c.expect = append(c.expect, Transition{T: t, From: from, To: to, Flags: f, Data: data, History: e.History, Outbox: e.Outbox, Unseen: State(e.Unseen)})
	}
	return c, nil
}

func loadCorpus(t *testing.T) []corpusCase {
	t.Helper()
	files, err := filepath.Glob(filepath.Join(corpusDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	var out []corpusCase
	for _, f := range files {
		if filepath.Base(f) == "parity.json" {
			continue
		}
		raw, err := os.ReadFile(f) //nolint:gosec // files of the committed corpus directory
		if err != nil {
			t.Fatal(err)
		}
		c, err := decodeCase(f, raw)
		if err != nil {
			t.Fatalf("%s: %v", filepath.Base(f), err)
		}
		out = append(out, c)
	}
	return out
}

func fmtMs(ms int64) string { return time.UnixMilli(ms).UTC().Format("15:04") }

func fmtTransition(tr Transition) string {
	f, _ := json.Marshal(tr.Flags)
	return fmt.Sprintf("%s %s→%s %s data=%s H=%t O=%t unseen=%s", fmtMs(tr.T), tr.From, tr.To, f, tr.Data, tr.History, tr.Outbox, tr.Unseen)
}

func fmtTransitions(trs []Transition) string {
	var b strings.Builder
	for _, tr := range trs {
		b.WriteString("\n  " + fmtTransition(tr))
	}
	return b.String()
}

// runCase steps every tick and returns all records and the health mismatches.
func runCase(c corpusCase) ([]Transition, []string) {
	st := c.initial
	var got []Transition
	var bad []string
	for i, in := range c.ticks {
		var recs []Transition
		st, recs = Step(st, in, c.rule)
		got = append(got, recs...)
		if want := c.health[i]; want != "" {
			if h := InstanceHealth(st, c.rule); h != want {
				bad = append(bad, fmt.Sprintf("%s: health %q, want %q", fmtMs(in.T), h, want))
			}
		}
	}
	return got, bad
}

// TestCorpus runs every corpus case (T16-001, plan #567 §5).
func TestCorpus(t *testing.T) {
	for _, c := range loadCorpus(t) {
		t.Run(c.fx.Name, func(t *testing.T) {
			got, bad := runCase(c)
			if !slices.Equal(got, c.expect) {
				t.Errorf("transitions:%s\nwant:%s", fmtTransitions(got), fmtTransitions(c.expect))
			}
			for _, b := range bad {
				t.Error(b)
			}
			if c.fx.Name == "firing-marks-fired-count" {
				fired := 0
				for _, tr := range got {
					if tr.History && tr.To == Firing && tr.From != Firing {
						fired++
					}
				}
				if fired != 1 {
					t.Errorf("fired count %d, want 1", fired)
				}
			}
		})
	}
}

// TestCorpusStrict checks the shape of every case file (the schema, enforced in Go) and that
// every case of plan #567 §5 is present.
func TestCorpusStrict(t *testing.T) {
	cases := loadCorpus(t)
	have := map[string]bool{}
	for _, c := range cases {
		have[c.fx.Name] = true
	}
	for _, c := range cases {
		r := c.rule
		if !slices.Contains([]Kind{KindThreshold, KindAbsence, KindSloBurn}, r.Kind) ||
			!slices.Contains([]CondType{CondThreshold, CondRange, CondChange, CondNoData, CondSloBurn}, r.Cond.Type) ||
			!slices.Contains([]Severity{SEV1, SEV2, SEV3, SEV4}, r.Severity) ||
			!slices.Contains(policies, r.Error) {
			t.Errorf("%s: rule mapped to an unknown kind, condition, severity or policy: %+v", c.fx.Name, r)
		}
	}
	for _, n := range corpusCaseNames {
		if !have[n] {
			t.Errorf("corpus case %q missing", n)
		}
	}
	bad := map[string]string{
		"unknown key":        `{"version":1,"name":"x","about":"a","rule":{"kind":"threshold","condition":{"type":"threshold","op":"above","value":1},"interval":"1m","for":"0","severity":"SEV1"},"initial":null,"ticks":[{"t":"2026-01-01T12:00:00Z","result":{"kind":"value","value":1}}],"expect":[],"extra":1}`,
		"rule key":           `{"version":1,"name":"x","about":"a","rule":{"title":"t","kind":"threshold","condition":{"type":"threshold","op":"above","value":1},"interval":"1m","for":"0","severity":"SEV1"},"initial":null,"ticks":[{"t":"2026-01-01T12:00:00Z","result":{"kind":"value","value":1}}],"expect":[]}`,
		"version":            `{"version":2,"name":"x","about":"a","rule":{"kind":"threshold","condition":{"type":"threshold","op":"above","value":1},"interval":"1m","for":"0","severity":"SEV1"},"initial":null,"ticks":[{"t":"2026-01-01T12:00:00Z","result":{"kind":"value","value":1}}],"expect":[]}`,
		"time order":         `{"version":1,"name":"x","about":"a","rule":{"kind":"threshold","condition":{"type":"threshold","op":"above","value":1},"interval":"1m","for":"0","severity":"SEV1"},"initial":null,"ticks":[{"t":"2026-01-01T12:01:00Z","result":{"kind":"value","value":1}},{"t":"2026-01-01T12:01:00Z","result":{"kind":"value","value":1}}],"expect":[]}`,
		"flag order":         `{"version":1,"name":"x","about":"a","rule":{"kind":"threshold","condition":{"type":"threshold","op":"above","value":1},"interval":"1m","for":"0","severity":"SEV1"},"initial":null,"ticks":[{"t":"2026-01-01T12:00:00Z","result":{"kind":"value","value":1}}],"expect":[{"t":"2026-01-01T12:00:00Z","from":"normal","to":"firing","flags":["stale","flapping"],"data":"ok","history":true,"outbox":true}]}`,
		"result kind":        `{"version":1,"name":"x","about":"a","rule":{"kind":"threshold","condition":{"type":"threshold","op":"above","value":1},"interval":"1m","for":"0","severity":"SEV1"},"initial":null,"ticks":[{"t":"2026-01-01T12:00:00Z","result":{"kind":"gone"}}],"expect":[]}`,
		"value on error":     `{"version":1,"name":"x","about":"a","rule":{"kind":"threshold","condition":{"type":"threshold","op":"above","value":1},"interval":"1m","for":"0","severity":"SEV1"},"initial":null,"ticks":[{"t":"2026-01-01T12:00:00Z","result":{"kind":"error","value":1}}],"expect":[]}`,
		"fractional time":    `{"version":1,"name":"x","about":"a","rule":{"kind":"threshold","condition":{"type":"threshold","op":"above","value":1},"interval":"1m","for":"0","severity":"SEV1"},"initial":null,"ticks":[{"t":"2026-01-01T12:00:00.5Z","result":{"kind":"value","value":1}}],"expect":[]}`,
		"state name":         `{"version":1,"name":"x","about":"a","rule":{"kind":"threshold","condition":{"type":"threshold","op":"above","value":1},"interval":"1m","for":"0","severity":"SEV1"},"initial":null,"ticks":[{"t":"2026-01-01T12:00:00Z","result":{"kind":"value","value":1}}],"expect":[{"t":"2026-01-01T12:00:00Z","from":"normal","to":"alerting","flags":[],"data":"ok","history":true,"outbox":true}]}`,
		"missing expect key": `{"version":1,"name":"x","about":"a","rule":{"kind":"threshold","condition":{"type":"threshold","op":"above","value":1},"interval":"1m","for":"0","severity":"SEV1"},"initial":null,"ticks":[{"t":"2026-01-01T12:00:00Z","result":{"kind":"value","value":1}}],"expect":[{"t":"2026-01-01T12:00:00Z","from":"normal","to":"firing","data":"ok","history":true,"outbox":true}]}`,
	}
	for name, raw := range bad {
		if _, err := decodeCase("x.json", []byte(raw)); err == nil {
			t.Errorf("%s: decoded, want an error", name)
		}
	}
}

// The invalid fixtures (#578 §5, #588): schema/ breaks the case schema, core/ is schema-valid but
// not a case the core can run. Go's and TS's decodeCase reject every file.
const invalidDir = "../../../wire/fixtures/alert-core-invalid"

var (
	invalidSchemaNames = []string{"interval-zero", "interval-days", "for-bad-unit", "keep-6-digits", "over-zero", "ms-negative",
		"ms-over-2-53", "errors-3", "missed-4", "nodata-keeplast", "flaps-17", "name-upper", "value-string", "minscore-2", "bymode-other", "health-other",
		"past-on-error", "about-empty"}
	invalidCoreNames = []string{"slo-burn-no-windows", "absence-with-threshold", "threshold-no-op", "range-no-high", "change-no-over",
		"time-not-increasing", "flags-out-of-order"}
)

// compileSchema compiles a schema of wire/schemas (its $refs resolved beside it).
func compileSchema(t *testing.T, name string) *jsonschema.Schema {
	t.Helper()
	p, err := filepath.Abs(filepath.Join("..", "..", "..", "wire", "schemas", name))
	if err != nil {
		t.Fatal(err)
	}
	sch, err := jsonschema.NewCompiler().Compile(p)
	if err != nil {
		t.Fatal(err)
	}
	return sch
}

// validateFile validates a file against sch.
func validateFile(t *testing.T, sch *jsonschema.Schema, file string) error {
	t.Helper()
	raw, err := os.ReadFile(file) //nolint:gosec // files of the committed fixture directories
	if err != nil {
		t.Fatal(err)
	}
	v, err := jsonschema.UnmarshalJSON(bytes.NewReader(raw))
	if err != nil {
		return err
	}
	return sch.Validate(v)
}

func globJSON(t *testing.T, dir string) []string {
	t.Helper()
	files, err := filepath.Glob(filepath.Join(dir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	return files
}

// TestCorpusSchema checks the committed corpus, the random corpus and the core/ invalid fixtures
// against their JSON schemas (#588; jsonschema/v6).
func TestCorpusSchema(t *testing.T) {
	cs := compileSchema(t, "alert-core-case.schema.json")
	files := append(globJSON(t, corpusDir), globJSON(t, filepath.Join(invalidDir, "core"))...)
	n := 0
	for _, f := range files {
		if filepath.Base(f) == "parity.json" {
			continue
		}
		n++
		if err := validateFile(t, cs, f); err != nil {
			t.Errorf("%s: %v", f, err)
		}
	}
	if n < len(corpusCaseNames)+len(invalidCoreNames) {
		t.Errorf("%d case files, want at least %d", n, len(corpusCaseNames)+len(invalidCoreNames))
	}
	if err := validateFile(t, compileSchema(t, "alert-core-random.schema.json"), randomFile); err != nil {
		t.Errorf("random corpus: %v", err)
	}
}

// TestCorpusInvalid: decodeCase rejects every invalid fixture; the schema rejects every schema/
// file and accepts every core/ file.
func TestCorpusInvalid(t *testing.T) {
	cs := compileSchema(t, "alert-core-case.schema.json")
	for sub, names := range map[string][]string{"schema": invalidSchemaNames, "core": invalidCoreNames} {
		files := globJSON(t, filepath.Join(invalidDir, sub))
		var have []string
		for _, f := range files {
			have = append(have, strings.TrimSuffix(filepath.Base(f), ".json"))
		}
		slices.Sort(have)
		want := slices.Sorted(slices.Values(names))
		if !slices.Equal(have, want) {
			t.Errorf("%s/: files %v, want %v", sub, have, want)
		}
		for _, f := range files {
			raw, err := os.ReadFile(f) //nolint:gosec // files of the committed fixture directory
			if err != nil {
				t.Fatal(err)
			}
			if _, err := decodeCase(f, raw); err == nil {
				t.Errorf("%s/%s: decodeCase accepted it", sub, filepath.Base(f))
			}
			err = validateFile(t, cs, f)
			if sub == "schema" && err == nil {
				t.Errorf("schema/%s: the schema accepted it", filepath.Base(f))
			}
			if sub == "core" && err != nil {
				t.Errorf("core/%s: the schema refused it: %v", filepath.Base(f), err)
			}
		}
	}
}
