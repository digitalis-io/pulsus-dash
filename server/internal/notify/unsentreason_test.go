package notify

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestUnsentReasonOfEveryText (#765 review r2 #1): every fixed text of the worker (a constant msg…) that
// a notification can end with has a reason other than internal, which the contact point's card words as
// a server error. A new text fails here until it has one, or is listed below.
func TestUnsentReasonOfEveryText(t *testing.T) {
	// A server error: nothing the reader can correct.
	internal := map[string]bool{"msgInternal": true, "msgMarkFailed": true, "msgStuck": true}
	// Never the cause of an ended notification: a hold, a deferral or a note on a row, or a replaced
	// one, which counts only for a try that failed and then has that try's cause.
	never := map[string]bool{"msgRedactionOK": true, "msgLostUnknown": true, "msgRulePaused": true, "msgSendToken": true, "msgLaneHeld": true,
		"msgLaneNewer": true, "msgSuperseded": true, "msgNewer": true, "msgTicketSettle": true, "msgGroupBusy": true, "msgSentUnread": true}
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	texts := map[string]string{}
	for _, name := range files {
		if strings.HasSuffix(name, "_test.go") {
			continue
		}
		f, err := parser.ParseFile(token.NewFileSet(), name, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		for _, d := range f.Decls {
			g, ok := d.(*ast.GenDecl)
			if !ok || g.Tok != token.CONST {
				continue
			}
			for _, s := range g.Specs {
				v, ok := s.(*ast.ValueSpec)
				if !ok {
					continue
				}
				for i, n := range v.Names {
					if !strings.HasPrefix(n.Name, "msg") {
						continue
					}
					texts[n.Name] = ""
					if i < len(v.Values) {
						if l, ok := v.Values[i].(*ast.BasicLit); ok {
							texts[n.Name] = strings.Trim(l.Value, `"`)
						}
					}
				}
			}
		}
	}
	if len(texts) < 25 {
		t.Fatalf("%d fixed texts found, want all of the worker's", len(texts))
	}
	for name, text := range texts {
		if never[name] {
			continue
		}
		if text == "" {
			t.Errorf("%s is not a string literal: list it, or read its text here", name)
			continue
		}
		if r := UnsentReason(text); (r == "internal") != internal[name] {
			t.Errorf("%s (%q) has the reason %s, want internal %v", name, text, r, internal[name])
		}
	}
	// The API declares every reason.
	b, err := os.ReadFile("../../../api/openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	_, schema, _ := strings.Cut(string(b), "\n    DeliveryFailure:")
	_, enum, _ := strings.Cut(schema, "\n        reason:")
	_, enum, _ = strings.Cut(enum, "enum: [")
	enum, _, _ = strings.Cut(enum, "]")
	for name, text := range texts {
		if r := UnsentReason(text); !never[name] && !strings.Contains(", "+enum+",", ", "+r+",") {
			t.Errorf("the API does not declare %s", r)
		}
	}
}
