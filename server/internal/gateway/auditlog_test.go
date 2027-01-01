package gateway

import (
	"net/url"
	"os"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
	"go.yaml.in/yaml/v3"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The enums of the API are core.AuditActions: an action, a kind or a change that one of them lacks fails here.
func TestAuditEnums(t *testing.T) {
	b, err := os.ReadFile("../../../api/openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Components struct {
			Schemas map[string]struct {
				Enum       []string `yaml:"enum"`
				Properties map[string]struct {
					Enum []string `yaml:"enum"`
				} `yaml:"properties"`
			} `yaml:"schemas"`
		} `yaml:"components"`
	}
	if err := yaml.Unmarshal(b, &doc); err != nil {
		t.Fatal(err)
	}
	want := map[string][]string{}
	for _, a := range core.AuditActions {
		want["AuditAction"] = append(want["AuditAction"], a.Name)
		want["AuditKind"] = append(want["AuditKind"], a.Resource)
		want["AuditChange"] = append(want["AuditChange"], string(a.Change))
	}
	set := func(s []string) []string { return slices.Compact(slices.Sorted(slices.Values(s))) }
	for name, w := range want {
		if got := doc.Components.Schemas[name].Enum; !slices.Equal(set(got), set(w)) || len(got) != len(set(got)) {
			t.Errorf("%s:\n%v\nwant\n%v", name, got, set(w))
		}
	}
	if got := doc.Components.Schemas["AuditEntry"].Properties["change"].Enum; !slices.Equal(set(got), set(want["AuditChange"])) {
		t.Errorf("the change of an entry: %v", got)
	}
}

func TestAuditQuery(t *testing.T) {
	id := uuid.New()
	at := func(ms int64) time.Time { return time.UnixMilli(ms).UTC() }
	for q, want := range map[string]core.AuditFilter{
		"":                     {},
		"actor=" + id.String(): {Actor: id},
		"token=" + id.String() + "&from=0&to=1000":          {Token: id, From: at(0), To: at(1000)},
		"change=alert&change=create&kind=silence&kind=user": {Changes: []core.AuditChange{"alert", "create"}, Kinds: []string{"silence", "user"}},
		"resource=board:b-1&subject=" + id.String():         {Resource: &core.AuditResource{Kind: "board", ID: "b-1"}, Subject: id},
		"resource=alert_instance:r:1":                       {Resource: &core.AuditResource{Kind: "alert_instance", ID: "r:1"}},
		"before=1767225600123456":                           {Before: time.UnixMicro(1767225600123456).UTC()},
	} {
		v, _ := url.ParseQuery(q)
		if f, limit, e := auditQuery(v); e != nil || limit != 50 || !reflect.DeepEqual(f, want) {
			t.Errorf("%s: %+v, %d, %v; want %+v", q, f, limit, e, want)
		}
	}
	for q, param := range map[string]string{"actor=ada": "actor", "actor=": "actor", "token=" + uuid.Nil.String(): "token", "subject=1": "subject", "change=burn": "change", "kind=": "kind", "kind=boards": "kind",
		"resource=board": "resource", "resource=x:1": "resource", "resource=board:": "resource", "from=-1": "from", "to=soon": "to", "before=0": "before", "before=01": "before", "before=99999999999999999999": "before",
		"limit=0": "limit", "limit=201": "limit", "limit=1&limit=2": "limit"} {
		v, _ := url.ParseQuery(q)
		if _, _, e := auditQuery(v); e == nil || (*e.body.Fields)[0].MessageKey != "audit."+param+".invalid" || (*e.body.Fields)[0].Pointer != "/"+param {
			t.Errorf("%s: %+v, want audit.%s.invalid", q, e, param)
		}
	}
}
