package templates

import (
	"sort"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/gotmpl"
)

// The data model a template sees (T16 §4.11): the reference alerting data model plus .Incident
// and .RCA. Every type has its Go fields and methods (the standard executor's view, used by the
// differential corpus) and TmplField (the in-house executor's view), which charges every copy to
// the execution's budget before it is made: a Visit and Alloc(DeepSize) per element.

// The DeepSize headers of the model's elements (each at least its unsafe.Sizeof).
const (
	alertHeader = 120
	pairHeader  = 32
	strHeader   = 16
	entryHeader = 16
)

// KV is a label or annotation set.
type KV map[string]string

// Pair is one name and value.
type Pair struct{ Name, Value string }

// Pairs is a list of pairs, in name order when made by SortedPairs.
type Pairs []Pair

// Alert is one alert. EndsAt is zero while firing.
type Alert struct {
	Status       string
	Labels       KV
	Annotations  KV
	StartsAt     time.Time
	EndsAt       time.Time
	GeneratorURL string
	Fingerprint  string
	// New: no delivered message to this integration has carried the alert as firing since it began
	// (#783); false also when that is not known.
	New bool
}

// Alerts is a notification's alerts.
type Alerts []Alert

// RCA is the root cause card (empty until the RCA engine fills it, T15).
type RCA struct {
	Sentence, Impact, Origin, Change, Confidence string
	Evidence                                     []string
}

// Incident is the incident of an incident group's notification (#694): ID its number (INC-n),
// Title the routed alerts' common alertname; both empty for any other notification.
type Incident struct{ ID, Title string }

// Data is the root of a template.
type Data struct {
	Receiver, Status, NotificationReason, ExternalURL string
	Alerts                                            Alerts
	FiringCount, ResolvedCount                        int
	GroupLabels, CommonLabels, CommonAnnotations      KV
	RouteLabels                                       KV
	Incident                                          Incident
	RCA                                               RCA
	Test                                              bool
	// AlertName is what the notification is named after (#776, alertName): a rule's name, or
	// "name + 2 more"; "" when no alert has one. It is over every alert selected for sending, also
	// when a render carries fewer.
	AlertName string
	// NewCount is the firing alerts among Alerts that are New (#783).
	NewCount int
}

// ---- the standard executor's methods ----

// SortedPairs is the pairs in name order.
func (kv KV) SortedPairs() Pairs {
	out := make(Pairs, 0, len(kv))
	for _, k := range kv.Keys() {
		out = append(out, Pair{k, kv[k]})
	}
	return out
}

// Names is the sorted names.
func (kv KV) Names() []string { return kv.SortedPairs().Names() }

// Values is the values in name order.
func (kv KV) Values() []string { return kv.SortedPairs().Values() }

// Remove is a copy without the given names.
func (kv KV) Remove(keys []string) KV {
	out := make(KV, len(kv))
	for k, v := range kv {
		out[k] = v
	}
	for _, k := range keys {
		delete(out, k)
	}
	return out
}

// Names is each pair's name.
func (ps Pairs) Names() []string {
	out := make([]string, 0, len(ps))
	for _, p := range ps {
		out = append(out, p.Name)
	}
	return out
}

// Values is each pair's value.
func (ps Pairs) Values() []string {
	out := make([]string, 0, len(ps))
	for _, p := range ps {
		out = append(out, p.Value)
	}
	return out
}

// Firing is the firing alerts.
func (as Alerts) Firing() Alerts { return as.with("firing") }

// Resolved is the resolved alerts.
func (as Alerts) Resolved() Alerts { return as.with("resolved") }

func (as Alerts) with(status string) Alerts {
	out := Alerts{}
	for _, a := range as {
		if a.Status == status {
			out = append(out, a)
		}
	}
	return out
}

// ---- the in-house executor's view ----

// Keys is the sorted names.
func (kv KV) Keys() []string {
	out := make([]string, 0, len(kv))
	for k := range kv {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// Get is the value of a name ("" when absent: missingkey=zero).
func (kv KV) Get(k string) (any, bool) {
	v, ok := kv[k]
	return v, ok
}

// Len is the number of pairs.
func (kv KV) Len() int { return len(kv) }

// DeepSize is the KV's copy size.
func (kv KV) DeepSize() int {
	n := strHeader
	for k, v := range kv {
		n += entryHeader + len(k) + len(v)
	}
	return n
}

// TmplField is SortedPairs, Names, Values and Remove; a name is otherwise a key.
func (kv KV) TmplField(c *gotmpl.Call, name string, args []any) (any, error) {
	switch name {
	case "SortedPairs", "Names", "Values":
		if len(args) != 0 {
			return nil, errArgs
		}
		ps, err := kv.sortedPairs(c)
		if err != nil {
			return nil, err
		}
		if name == "SortedPairs" {
			return ps, nil
		}
		return ps.TmplField(c, name, nil)
	case "Remove":
		if len(args) != 1 {
			return nil, errArgs
		}
		drop, ok := args[0].([]string)
		if !ok {
			return nil, errArgs
		}
		// The kept entries are counted and charged (with the map's buckets) before the copy is
		// made; nothing is sorted.
		kept, size := 0, 48
		for k, v := range kv {
			if err := c.Visit(); err != nil {
				return nil, err
			}
			if err := c.Step(len(drop) / 64); err != nil {
				return nil, err
			}
			if !contains(drop, k) {
				kept++
				size += entryHeader + len(k) + len(v)
			}
		}
		if err := c.Alloc(size + entryHeader*kept); err != nil {
			return nil, err
		}
		out := make(KV, kept)
		for k, v := range kv {
			if !contains(drop, k) {
				out[k] = v
			}
		}
		return out, nil
	}
	return nil, gotmpl.ErrNoField
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

func (kv KV) sortedPairs(c *gotmpl.Call) (Pairs, error) {
	if err := c.Alloc(strHeader * (len(kv) + 1)); err != nil {
		return nil, err
	}
	keys := kv.Keys()
	for _, k := range keys {
		if err := c.Visit(); err != nil {
			return nil, err
		}
		if err := c.Alloc(pairHeader + len(k) + len(kv[k])); err != nil {
			return nil, err
		}
	}
	out := make(Pairs, 0, len(keys))
	for _, k := range keys {
		out = append(out, Pair{k, kv[k]})
	}
	return out, nil
}

// Len, At and Slice make Pairs a list.
func (ps Pairs) Len() int              { return len(ps) }
func (ps Pairs) At(i int) any          { return &ps[i] }
func (ps Pairs) Slice(i, j, k int) any { return ps[i:j:k] }

// Cap is the pairs' capacity.
func (ps Pairs) Cap() int { return cap(ps) }

// DeepSize is the pairs' copy size.
func (ps Pairs) DeepSize() int {
	n := strHeader
	for _, p := range ps {
		n += p.DeepSize()
	}
	return n
}

// TmplField is Names and Values.
func (ps Pairs) TmplField(c *gotmpl.Call, name string, args []any) (any, error) {
	switch name {
	case "Names", "Values":
	default:
		return nil, gotmpl.ErrNoField
	}
	if len(args) != 0 {
		return nil, errArgs
	}
	out, err := c.Strings(len(ps))
	if err != nil {
		return nil, err
	}
	for _, p := range ps {
		if err := c.Visit(); err != nil {
			return nil, err
		}
		s := p.Name
		if name == "Values" {
			s = p.Value
		}
		if err := c.Alloc(len(s)); err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, nil
}

// DeepSize is a pair's copy size.
func (p Pair) DeepSize() int { return pairHeader + len(p.Name) + len(p.Value) }

// TmplEqual compares two pairs by value (a Pair is comparable).
func (p *Pair) TmplEqual(other any) bool {
	o, ok := other.(*Pair)
	return ok && *p == *o
}

var pairFields = []string{"Name", "Value"}

// TmplFields lists the pair's fields.
func (p Pair) TmplFields() []string { return pairFields }

// TmplField is Name and Value.
func (p Pair) TmplField(_ *gotmpl.Call, name string, args []any) (any, error) {
	if len(args) != 0 {
		return nil, errArgs
	}
	switch name {
	case "Name":
		return p.Name, nil
	case "Value":
		return p.Value, nil
	}
	return nil, gotmpl.ErrNoField
}

// Len, At and Slice make Alerts a list.
func (as Alerts) Len() int              { return len(as) }
func (as Alerts) At(i int) any          { return &as[i] }
func (as Alerts) Slice(i, j, k int) any { return as[i:j:k] }

// Cap is the alerts' capacity.
func (as Alerts) Cap() int { return cap(as) }

// DeepSize is the alerts' copy size.
func (as Alerts) DeepSize() int {
	n := strHeader
	for i := range as {
		n += as[i].DeepSize()
	}
	return n
}

// TmplField is Firing and Resolved: copies, charged per alert kept.
func (as Alerts) TmplField(c *gotmpl.Call, name string, args []any) (any, error) {
	var status string
	switch name {
	case "Firing":
		status = "firing"
	case "Resolved":
		status = "resolved"
	default:
		return nil, gotmpl.ErrNoField
	}
	if len(args) != 0 {
		return nil, errArgs
	}
	n := 0
	for i := range as {
		if err := c.Visit(); err != nil {
			return nil, err
		}
		if as[i].Status == status {
			if err := c.Alloc(as[i].DeepSize()); err != nil {
				return nil, err
			}
			n++
		}
	}
	out := make(Alerts, 0, n)
	for _, a := range as {
		if a.Status == status {
			out = append(out, a)
		}
	}
	return out, nil
}

// DeepSize is an alert's copy size.
func (a *Alert) DeepSize() int {
	return alertHeader + len(a.Status) + len(a.GeneratorURL) + len(a.Fingerprint) + a.Labels.DeepSize() - strHeader +
		a.Annotations.DeepSize() - strHeader
}

var alertFields = []string{"Status", "Labels", "Annotations", "StartsAt", "EndsAt", "GeneratorURL", "Fingerprint", "New"}

// TmplFields lists the alert's fields.
func (a *Alert) TmplFields() []string { return alertFields }

// TmplField is the alert's fields.
func (a *Alert) TmplField(_ *gotmpl.Call, name string, args []any) (any, error) {
	if len(args) != 0 {
		return nil, errArgs
	}
	switch name {
	case "Status":
		return a.Status, nil
	case "Labels":
		return a.Labels, nil
	case "Annotations":
		return a.Annotations, nil
	case "StartsAt":
		return a.StartsAt, nil
	case "EndsAt":
		return a.EndsAt, nil
	case "GeneratorURL":
		return a.GeneratorURL, nil
	case "Fingerprint":
		return a.Fingerprint, nil
	case "New":
		return a.New, nil
	}
	return nil, gotmpl.ErrNoField
}

var rcaFields = []string{"Sentence", "Impact", "Origin", "Change", "Confidence", "Evidence"}

// TmplFields lists the card's fields.
func (r *RCA) TmplFields() []string { return rcaFields }

// TmplField is the card's fields.
func (r *RCA) TmplField(_ *gotmpl.Call, name string, args []any) (any, error) {
	if len(args) != 0 {
		return nil, errArgs
	}
	switch name {
	case "Sentence":
		return r.Sentence, nil
	case "Impact":
		return r.Impact, nil
	case "Origin":
		return r.Origin, nil
	case "Change":
		return r.Change, nil
	case "Confidence":
		return r.Confidence, nil
	case "Evidence":
		return r.Evidence, nil
	}
	return nil, gotmpl.ErrNoField
}

// TmplEqual compares two incidents by value (an Incident is comparable).
func (in *Incident) TmplEqual(other any) bool {
	o, ok := other.(*Incident)
	return ok && *in == *o
}

var incidentFields = []string{"ID", "Title"}

// TmplFields lists the incident's fields.
func (in *Incident) TmplFields() []string { return incidentFields }

// TmplField is the incident's fields.
func (in *Incident) TmplField(_ *gotmpl.Call, name string, args []any) (any, error) {
	if len(args) != 0 {
		return nil, errArgs
	}
	switch name {
	case "ID":
		return in.ID, nil
	case "Title":
		return in.Title, nil
	}
	return nil, gotmpl.ErrNoField
}

// TmplPointer marks the root as a pointer: the standard executor receives *Data.
func (d *Data) TmplPointer() {}

var dataFields = []string{"Receiver", "Status", "NotificationReason", "ExternalURL", "Alerts", "FiringCount", "ResolvedCount",
	"GroupLabels", "CommonLabels", "CommonAnnotations", "RouteLabels", "Incident", "RCA", "Test", "AlertName", "NewCount"}

// TmplFields lists the root's fields.
func (d *Data) TmplFields() []string { return dataFields }

// TmplField is the root's fields.
func (d *Data) TmplField(_ *gotmpl.Call, name string, args []any) (any, error) {
	if len(args) != 0 {
		return nil, errArgs
	}
	switch name {
	case "Receiver":
		return d.Receiver, nil
	case "Status":
		return d.Status, nil
	case "NotificationReason":
		return d.NotificationReason, nil
	case "ExternalURL":
		return d.ExternalURL, nil
	case "Alerts":
		return d.Alerts, nil
	case "FiringCount":
		return d.FiringCount, nil
	case "ResolvedCount":
		return d.ResolvedCount, nil
	case "GroupLabels":
		return d.GroupLabels, nil
	case "CommonLabels":
		return d.CommonLabels, nil
	case "CommonAnnotations":
		return d.CommonAnnotations, nil
	case "RouteLabels":
		return d.RouteLabels, nil
	case "Incident":
		return &d.Incident, nil
	case "RCA":
		return &d.RCA, nil
	case "Test":
		return d.Test, nil
	case "AlertName":
		return d.AlertName, nil
	case "NewCount":
		return d.NewCount, nil
	}
	return nil, gotmpl.ErrNoField
}
