package templates

import (
	"reflect"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
)

// TestValidate (ALR-064): the save check's message keys.
func TestValidate(t *testing.T) {
	e := New()
	inv := func(m string) []core.FieldIssue {
		return []core.FieldIssue{{Pointer: "/templates/" + m, Key: "contact.templates." + m + ".invalid"}}
	}
	for _, tc := range []struct {
		name string
		o    model.TemplateOverrides
		want []core.FieldIssue
	}{
		{"parse", model.TemplateOverrides{Title: ptr("{{")}, inv("title")},
		{"forbidden", model.TemplateOverrides{Text: ptr("{{now}}")}, inv("text")},
		{"exec", model.TemplateOverrides{Text: ptr("{{ index .Alerts 9 }}")}, inv("text")},
		{"redefinition", model.TemplateOverrides{Text: ptr(`{{ define "pulsus.title" }}x{{ end }}y`)}, inv("text")},
		{"empty", model.TemplateOverrides{Title: ptr("")}, inv("title")},
		{"size", model.TemplateOverrides{Title: ptr(strings.Repeat("x", MaxTemplateBytes+1))}, inv("title")},
		{"budget", model.TemplateOverrides{Text: ptr("{{ range 1000000000 }}x{{ end }}")},
			[]core.FieldIssue{{Pointer: "/templates/text", Key: "contact.templates.text.budget"}}},
		{"valid", model.TemplateOverrides{Title: ptr("{{ .CommonLabels.team }} down"), Text: ptr(`{{ template "pulsus.text" . }}`)}, nil},
	} {
		if got := e.Validate([]string{"webhook", "slack"}, tc.o); !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%s: %v, want %v", tc.name, got, tc.want)
		}
	}
}
