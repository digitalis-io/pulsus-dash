package policy

import (
	"strings"
	"testing"
)

// The inhibition rules of §5.1 (s = severity, c = cluster).
var inhibitRules = map[string]string{
	"R1": `{"name":"R1","sourceMatchers":[{"name":"severity","op":"=","value":"critical"}],"targetMatchers":[{"name":"severity","op":"=","value":"warning"}],"equal":["cluster"]}`,
	"R2": `{"name":"R2","sourceMatchers":[{"name":"alertname","op":"=","value":"NodeDown"}],"targetMatchers":[{"name":"severity","op":"=~","value":"warning|info"}],"equal":["node"]}`,
	"R3": `{"name":"R3","sourceMatchers":[{"name":"severity","op":"=~","value":"critical|warning"}],"targetMatchers":[{"name":"severity","op":"=","value":"warning"}],"equal":["cluster"]}`,
	"R4": `{"name":"R4","sourceMatchers":[],"targetMatchers":[{"name":"team","op":"=","value":"x"}],"equal":["svc"]}`,
}

// inhibitCompiled compiles a tree with the named rules, in order.
func inhibitCompiled(t *testing.T, names ...string) *Compiled {
	t.Helper()
	rs := make([]string, 0, len(names))
	for _, n := range names {
		rs = append(rs, inhibitRules[n])
	}
	return mustCompile(t, `{"routes":[],"inhibitRules":[`+strings.Join(rs, ",")+`]}`)
}

// lbls reads "k=v,k=v" ("k=" is an empty value).
func lbls(s string) map[string]string {
	out := map[string]string{}
	if s == "" {
		return out
	}
	short := map[string]string{"s": "severity", "c": "cluster"}
	for _, kv := range strings.Split(s, ",") {
		k, v, _ := strings.Cut(kv, "=")
		if long, ok := short[k]; ok {
			k = long
		}
		out[k] = v
	}
	return out
}

// src is a source with the key's first byte k.
func src(k byte, labels string) Source {
	var key [24]byte
	key[0] = k
	return Source{Key: key, Labels: lbls(labels)}
}

// TestInhibitsTable (#635 §5.1 I1–I13): the first inhibiting rule and its lowest-key source, or
// none; the two-sided rule never lets a target inhibit itself or a source that is also a target.
func TestInhibitsTable(t *testing.T) {
	cases := []struct {
		name   string
		rules  []string
		target string
		srcs   []Source
		want   string // the rule name, "" for none
		key    byte   // the reported source's first key byte, when want is set
	}{
		{"I1", []string{"R1"}, "s=warning,c=a", []Source{src(1, "s=critical,c=a")}, "R1", 1},
		{"I2", []string{"R1"}, "s=warning,c=a", []Source{src(1, "s=critical,c=b")}, "", 0},
		{"I3", []string{"R1"}, "s=warning", []Source{src(1, "s=critical")}, "R1", 1},
		{"I4", []string{"R1"}, "s=warning,c=", []Source{src(1, "s=critical")}, "R1", 1},
		{"I5", []string{"R1"}, "s=warning,c=a", []Source{src(1, "s=critical")}, "", 0},
		{"I6", []string{"R3"}, "s=warning,c=a", []Source{src(1, "s=warning,c=a")}, "", 0},
		{"I7", []string{"R3"}, "s=warning,c=a", []Source{src(1, "s=warning,c=a"), src(2, "s=critical,c=a")}, "R3", 2},
		{"I8", []string{"R3"}, "s=warning,c=a", []Source{src(1, "s=warning,c=a")}, "", 0},
		{"I9", []string{"R4"}, "team=x,svc=1", []Source{src(1, "team=y,svc=1")}, "R4", 1},
		{"I10", []string{"R1", "R2"}, "s=warning,c=a,node=n1", []Source{src(1, "s=critical,c=a"), src(2, "alertname=NodeDown,node=n1")}, "R1", 1},
		{"I11", []string{"R2"}, "s=info,node=n1", []Source{src(1, "alertname=NodeDown,node=n1")}, "R2", 1},
		{"I12", []string{"R1"}, "s=warning,c=a", nil, "", 0},
		{"I13", []string{"R1"}, "s=warning,c=a", []Source{src(2, "s=critical,c=a"), src(1, "s=critical,c=a,x=y")}, "R1", 1},
	}
	for _, c := range cases {
		comp := inhibitCompiled(t, c.rules...)
		set := comp.Sources(c.srcs)
		got := comp.Inhibits(lbls(c.target), set)
		switch {
		case c.want == "" && got != nil:
			t.Errorf("%s: inhibited by %s, want none", c.name, got.RuleName)
		case c.want != "" && got == nil:
			t.Errorf("%s: not inhibited, want %s", c.name, c.want)
		case c.want != "" && (got.RuleName != c.want || got.Source.Key[0] != c.key):
			t.Errorf("%s: inhibited by %s (source %d), want %s (source %d)", c.name, got.RuleName, got.Source.Key[0], c.want, c.key)
		}
		// The trace agrees with Inhibits.
		steps := comp.InhibitTrace(lbls(c.target), set)
		if len(steps) != len(c.rules) {
			t.Errorf("%s: %d trace steps, want %d", c.name, len(steps), len(c.rules))
			continue
		}
		first := ""
		for _, st := range steps {
			if st.Inhibits && first == "" {
				first = st.Name
			}
			if !st.TargetMatched && st.TargetFailed == nil {
				t.Errorf("%s: step %s neither matched nor failed", c.name, st.Name)
			}
		}
		if first != c.want {
			t.Errorf("%s: trace's first inhibiting rule %q, want %q", c.name, first, c.want)
		}
	}
}
