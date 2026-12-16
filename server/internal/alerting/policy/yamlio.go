package policy

import (
	"bytes"
	"errors"
	"io"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"go.yaml.in/yaml/v3"
)

// The YAML route-block import and export (#635 §3.5, T16-025): a route block as other alerting
// systems write it (route with inhibit_rules, or a bare route block) converted into the tree, its
// timings kept as written; and a tree written back the same way.

// The import's message codes (§3.3, §3.5).
const (
	CodeImportYAML              = "policy.import.yaml"
	CodeImportUnsupported       = "policy.import.unsupported"
	CodeImportMatcher           = "policy.import.matcher"
	CodeImportReceiverUnknown   = "policy.import.receiver_unknown"
	CodeImportReceiverAmbiguous = "policy.import.receiver_ambiguous"
)

// Point is a live contact point as the import resolves receivers and the export names them.
type Point struct {
	UID, Name string
	Default   bool
}

// ImportReceiver is a receiver of the imported document and the contact point it resolved to (nil:
// the default, at the root).
type ImportReceiver struct {
	Name string  `json:"name"`
	UID  *string `json:"uid"`
}

// Imported is a converted document: the tree, the top-level keys ignored and the receivers.
type Imported struct {
	Tree      Tree
	Ignored   []string
	Receivers []ImportReceiver
}

// YAMLError is a document that is not one plain YAML document (400 policy.import.yaml): Line is
// 1-based, 0 when unknown.
type YAMLError struct{ Line int }

func (e *YAMLError) Error() string { return "policy: the document is not plain YAML" }

// ImportField is one refused field of an import: its pointer into the tree, its code and the
// document line it came from (0 when unknown).
type ImportField struct {
	Pointer string `json:"pointer"`
	Code    string `json:"code"`
	Line    int    `json:"line"`
}

// ImportError is a document that does not convert or validate (422).
type ImportError struct{ Fields []ImportField }

func (e *ImportError) Error() string { return "policy: the document does not import" }

// yamlLine reads the line of a yaml.v3 error ("yaml: line N: …"), 0 when it names none.
var yamlLine = regexp.MustCompile(`line (\d+)`)

// plainTags are the tags a plain document's nodes resolve to; any other tag, an alias or an anchor
// is refused.
var plainTags = map[string]bool{"!!str": true, "!!int": true, "!!float": true, "!!bool": true, "!!null": true, "!!map": true, "!!seq": true,
	"!!timestamp": true}

// lineOfErr is the line a yaml.v3 error names, else def.
func lineOfErr(err error, def int) int {
	if err == nil {
		return def
	}
	if m := yamlLine.FindStringSubmatch(err.Error()); m != nil {
		if l, e := strconv.Atoi(m[1]); e == nil {
			return l
		}
	}
	return def
}

// readDocument reads raw as exactly one plain YAML document.
func readDocument(raw []byte) (*yaml.Node, error) {
	dec := yaml.NewDecoder(bytes.NewReader(raw))
	var doc yaml.Node
	if err := dec.Decode(&doc); err != nil {
		return nil, &YAMLError{Line: lineOfErr(err, 1)}
	}
	var next yaml.Node
	if err := dec.Decode(&next); !errors.Is(err, io.EOF) {
		return nil, &YAMLError{Line: lineOfErr(err, next.Line)}
	}
	if len(doc.Content) != 1 {
		return nil, &YAMLError{Line: doc.Line}
	}
	if err := checkPlain(doc.Content[0]); err != nil {
		return nil, err
	}
	return doc.Content[0], nil
}

// checkPlain refuses aliases, anchors, explicit or unusual tags and repeated mapping keys.
func checkPlain(n *yaml.Node) error {
	if n.Kind == yaml.AliasNode || n.Anchor != "" || !plainTags[n.ShortTag()] || (n.Style&yaml.TaggedStyle != 0 && n.ShortTag() != "!!str") {
		return &YAMLError{Line: n.Line}
	}
	if n.Kind == yaml.MappingNode {
		seen := map[string]bool{}
		for i := 0; i+1 < len(n.Content); i += 2 {
			k := n.Content[i]
			if k.Kind != yaml.ScalarNode || seen[k.Value] {
				return &YAMLError{Line: k.Line}
			}
			seen[k.Value] = true
		}
	}
	for _, c := range n.Content {
		if err := checkPlain(c); err != nil {
			return err
		}
	}
	return nil
}

// converter turns the document's nodes into a tree, recording each pointer's line.
type converter struct {
	points    []Point
	lines     map[string]int
	errs      []ImportField
	receivers []ImportReceiver
	seenRcv   map[string]bool
}

func (c *converter) fail(p, code string, n *yaml.Node) {
	c.errs = append(c.errs, ImportField{Pointer: p, Code: code, Line: n.Line})
}

func (c *converter) at(p string, n *yaml.Node) { c.lines[p] = n.Line }

// pairs are a mapping's key and value nodes.
func pairs(n *yaml.Node) [][2]*yaml.Node {
	var out [][2]*yaml.Node
	for i := 0; i+1 < len(n.Content); i += 2 {
		out = append(out, [2]*yaml.Node{n.Content[i], n.Content[i+1]})
	}
	return out
}

// ImportYAML converts a route block (§3.5) into a tree and validates it: the top level is route
// (with inhibit_rules; other keys are ignored) or a bare route block. A document that is not one
// plain YAML document (an alias, an anchor, a repeated key, another tag, several documents) is a
// *YAMLError; a field that does not convert or validate is in an *ImportError with its line.
func ImportYAML(raw []byte, points []Point) (Imported, error) {
	top, err := readDocument(raw)
	if err != nil {
		return Imported{}, err
	}
	c := &converter{points: points, lines: map[string]int{}, seenRcv: map[string]bool{}}
	if top.Kind != yaml.MappingNode {
		return Imported{}, &ImportError{Fields: []ImportField{{Pointer: "", Code: CodeSchema, Line: top.Line}}}
	}
	route, rules := top, (*yaml.Node)(nil)
	ignored := []string{}
	for _, kv := range pairs(top) {
		if kv[0].Value == "route" {
			route = kv[1]
		}
	}
	if route != top {
		for _, kv := range pairs(top) {
			switch kv[0].Value {
			case "route":
			case "inhibit_rules":
				rules = kv[1]
			default:
				ignored = append(ignored, kv[0].Value)
			}
		}
	}
	slices.Sort(ignored)
	t := Tree{Routes: []Route{}}
	if route.Kind != yaml.MappingNode {
		c.fail("", CodeSchema, route)
	} else {
		t.Receiver, t.Settings, t.Routes = c.node(route, "", true, nil)
		if t.GroupBy == nil {
			gb := []string{} // an omitted root group_by: one group (T16-025)
			t.GroupBy = &gb
		}
	}
	if rules != nil {
		t.InhibitRules = c.inhibitRules(rules)
	}
	im := Imported{Tree: t, Ignored: ignored, Receivers: c.receivers}
	if im.Receivers == nil {
		im.Receivers = []ImportReceiver{}
	}
	if c.errs == nil {
		live := map[string]bool{}
		for _, p := range points {
			live[p.UID] = true
		}
		for _, fe := range Validate(t, func(uid string) bool { return live[uid] }) {
			c.errs = append(c.errs, ImportField{Pointer: fe.Pointer, Code: fe.Code, Line: c.lineOf(fe.Pointer)})
		}
	}
	if c.errs != nil {
		sortImportFields(c.errs)
		return Imported{}, &ImportError{Fields: c.errs}
	}
	return im, nil
}

// sortImportFields orders the fields by pointer, as sortFields does.
func sortImportFields(fs []ImportField) {
	order := make([]FieldError, len(fs))
	for i, f := range fs {
		order[i] = FieldError{Pointer: f.Pointer, Code: strconv.Itoa(i)}
	}
	sortFields(order)
	out := make([]ImportField, len(fs))
	for i, o := range order {
		j, _ := strconv.Atoi(o.Code)
		out[i] = fs[j]
	}
	copy(fs, out)
}

// lineOf is the line of the longest recorded prefix of p.
func (c *converter) lineOf(p string) int {
	for {
		if l, ok := c.lines[p]; ok {
			return l
		}
		i := strings.LastIndexByte(p, '/')
		if i < 0 {
			return 0
		}
		p = p[:i]
	}
}

// node converts one route node's fields; r is the child route being filled (nil at the root,
// where matchers, continue and name are policy.root.invalid).
func (c *converter) node(n *yaml.Node, p string, root bool, r *Route) (*string, Settings, []Route) {
	var rcv *string
	var s Settings
	routes := []Route{}
	var match, matchRE, list []Matcher
	c.at(p, n)
	for _, kv := range pairs(n) {
		k, v := kv[0], kv[1]
		switch k.Value {
		case "receiver":
			c.at(p+"/receiver", v)
			if v.Kind != yaml.ScalarNode {
				c.fail(p+"/receiver", CodeSchema, v)
				continue
			}
			rcv = c.receiver(v, p+"/receiver", root)
		case "group_by":
			c.at(p+"/groupBy", v)
			gb, ok := scalars(v)
			if !ok {
				c.fail(p+"/groupBy", CodeSchema, v)
				continue
			}
			s.GroupBy = &gb
		case "group_wait", "group_interval", "repeat_interval":
			name := map[string]string{"group_wait": "groupWait", "group_interval": "groupInterval", "repeat_interval": "repeatInterval"}[k.Value]
			c.at(p+"/"+name, v)
			if v.Kind != yaml.ScalarNode {
				c.fail(p+"/"+name, CodeSchema, v)
				continue
			}
			d := v.Value // as written: ParseDuration checks it in Validate
			switch name {
			case "groupWait":
				s.GroupWait = &d
			case "groupInterval":
				s.GroupInterval = &d
			default:
				s.RepeatInterval = &d
			}
		case "owner_of_origin":
			c.at(p+"/ownerOfOrigin", v)
			b, ok := yamlBool(v)
			if !ok {
				c.fail(p+"/ownerOfOrigin", CodeSchema, v)
				continue
			}
			s.OwnerOfOrigin = &b
		case "routes":
			routes = c.children(v, p)
		case "matchers", "match", "match_re", "continue", "name":
			if root {
				c.fail(p+"/"+k.Value, CodeRoot, k)
				continue
			}
			switch k.Value {
			case "matchers":
				list = c.matcherList(v, p+"/matchers", len(match)+len(matchRE))
			case "match":
				match = c.matchMap(v, p+"/matchers", "=", 0)
			case "match_re":
				matchRE = c.matchMap(v, p+"/matchers", "=~", len(match))
			case "continue":
				b, ok := yamlBool(v)
				if !ok {
					c.fail(p+"/continue", CodeSchema, v)
					continue
				}
				r.Continue = b
			default:
				if v.Kind != yaml.ScalarNode {
					c.fail(p+"/name", CodeSchema, v)
					continue
				}
				r.Name = v.Value
			}
		default:
			c.fail(p+"/"+escapePointer(k.Value), CodeImportUnsupported, k)
		}
	}
	if r != nil {
		r.Matchers = append(append(append([]Matcher{}, match...), matchRE...), list...)
	}
	return rcv, s, routes
}

// children converts a routes sequence below p.
func (c *converter) children(v *yaml.Node, p string) []Route {
	routes := []Route{}
	if v.Kind != yaml.SequenceNode {
		c.fail(p+"/routes", CodeSchema, v)
		return routes
	}
	for i, ch := range v.Content {
		cp := p + "/routes/" + strconv.Itoa(i)
		if ch.Kind != yaml.MappingNode {
			c.fail(cp, CodeSchema, ch)
			continue
		}
		child := Route{Matchers: []Matcher{}, Routes: []Route{}}
		child.Receiver, child.Settings, child.Routes = c.node(ch, cp, false, &child)
		routes = append(routes, child)
	}
	return routes
}

// receiver resolves a receiver: a live contact point by uid, else the one with that name; the
// root's default is nil.
func (c *converter) receiver(v *yaml.Node, p string, root bool) *string {
	name := v.Value
	var found []Point
	for _, pt := range c.points {
		if pt.UID == name {
			found = []Point{pt}
			break
		}
		if pt.Name == name {
			found = append(found, pt)
		}
	}
	switch len(found) {
	case 0:
		c.fail(p, CodeImportReceiverUnknown, v)
		return nil
	case 1:
	default:
		c.fail(p, CodeImportReceiverAmbiguous, v)
		return nil
	}
	pt := found[0]
	var uid *string
	if !root || !pt.Default {
		u := pt.UID
		uid = &u
	}
	if !c.seenRcv[name] {
		c.seenRcv[name] = true
		c.receivers = append(c.receivers, ImportReceiver{Name: name, UID: uid})
	}
	return uid
}

// scalars reads a sequence of scalars.
func scalars(n *yaml.Node) ([]string, bool) {
	if n.Kind != yaml.SequenceNode {
		return nil, false
	}
	out := make([]string, 0, len(n.Content))
	for _, e := range n.Content {
		if e.Kind != yaml.ScalarNode {
			return nil, false
		}
		out = append(out, e.Value)
	}
	return out, true
}

func yamlBool(n *yaml.Node) (bool, bool) {
	if n.Kind != yaml.ScalarNode || n.ShortTag() != "!!bool" {
		return false, false
	}
	var b bool
	if err := n.Decode(&b); err != nil {
		return false, false
	}
	return b, true
}

// matchMap reads a legacy match or match_re mapping as matchers of op, sorted by name; their
// pointers start at index from.
func (c *converter) matchMap(n *yaml.Node, p, op string, from int) []Matcher {
	if n.Kind != yaml.MappingNode {
		c.fail(p, CodeImportMatcher, n)
		return nil
	}
	var out []Matcher
	ps := pairs(n)
	slices.SortFunc(ps, func(a, b [2]*yaml.Node) int { return strings.Compare(a[0].Value, b[0].Value) })
	for i, kv := range ps {
		if kv[1].Kind != yaml.ScalarNode {
			c.fail(p+"/"+strconv.Itoa(from+i), CodeImportMatcher, kv[1])
			continue
		}
		c.at(p+"/"+strconv.Itoa(from+i), kv[0])
		out = append(out, Matcher{Name: kv[0].Value, Op: op, Value: kv[1].Value})
	}
	return out
}

// matcherList reads a matchers list: each item one matcher, or several in braces separated by
// commas; their pointers start at index from.
func (c *converter) matcherList(n *yaml.Node, p string, from int) []Matcher {
	if n.Kind != yaml.SequenceNode {
		c.fail(p, CodeImportMatcher, n)
		return nil
	}
	var out []Matcher
	for i, e := range n.Content {
		ip := p + "/" + strconv.Itoa(from+i)
		if e.Kind != yaml.ScalarNode {
			c.fail(ip, CodeImportMatcher, e)
			continue
		}
		ms, ok := parseMatcherText(e.Value)
		if !ok {
			c.fail(ip, CodeImportMatcher, e)
			continue
		}
		for range ms {
			c.at(p+"/"+strconv.Itoa(from+len(out)), e)
			out = append(out, Matcher{})
		}
		copy(out[len(out)-len(ms):], ms)
	}
	return out
}

var importLabelName = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]*`)

// parseMatcherText reads `name op value` matchers, optionally in braces and comma-separated; a
// value is a double-quoted string with Go escapes, or the text up to the next comma, trimmed.
func parseMatcherText(s string) ([]Matcher, bool) {
	s = strings.TrimSpace(s)
	if strings.HasPrefix(s, "{") {
		if !strings.HasSuffix(s, "}") {
			return nil, false
		}
		s = strings.TrimSpace(s[1 : len(s)-1])
	}
	var out []Matcher
	for s != "" {
		name := importLabelName.FindString(s)
		if name == "" {
			return nil, false
		}
		s = strings.TrimLeft(s[len(name):], " ")
		op := ""
		for _, o := range []string{"=~", "!~", "!=", "="} {
			if strings.HasPrefix(s, o) {
				op = o
				break
			}
		}
		if op == "" {
			return nil, false
		}
		s = strings.TrimLeft(s[len(op):], " ")
		var value string
		if strings.HasPrefix(s, `"`) {
			end := 1
			for end < len(s) && s[end] != '"' {
				if s[end] == '\\' {
					end++
				}
				end++
			}
			if end >= len(s) {
				return nil, false
			}
			v, err := strconv.Unquote(s[:end+1])
			if err != nil {
				return nil, false
			}
			value, s = v, strings.TrimLeft(s[end+1:], " ")
		} else {
			i := strings.IndexByte(s, ',')
			if i < 0 {
				i = len(s)
			}
			value, s = strings.TrimSpace(s[:i]), s[i:]
		}
		out = append(out, Matcher{Name: name, Op: op, Value: value})
		if s == "" {
			break
		}
		if s[0] != ',' {
			return nil, false
		}
		s = strings.TrimSpace(s[1:])
		if s == "" {
			return nil, false
		}
	}
	return out, len(out) > 0
}

// inhibitRules converts inhibit_rules: source_matchers, target_matchers, equal, name and the
// legacy source_match(_re) and target_match(_re).
func (c *converter) inhibitRules(n *yaml.Node) []InhibitRule {
	if n.Kind != yaml.SequenceNode {
		c.fail("/inhibitRules", CodeSchema, n)
		return nil
	}
	out := make([]InhibitRule, 0, len(n.Content))
	for i, rn := range n.Content {
		p := "/inhibitRules/" + strconv.Itoa(i)
		r := InhibitRule{SourceMatchers: []Matcher{}, TargetMatchers: []Matcher{}, Equal: []string{}}
		if rn.Kind != yaml.MappingNode {
			c.fail(p, CodeSchema, rn)
			continue
		}
		c.at(p, rn)
		var sm, smRE, sl, tm, tmRE, tl []Matcher
		for _, kv := range pairs(rn) {
			k, v := kv[0], kv[1]
			switch k.Value {
			case "name":
				if v.Kind != yaml.ScalarNode {
					c.fail(p+"/name", CodeSchema, v)
					continue
				}
				c.at(p+"/name", v)
				r.Name = v.Value
			case "equal":
				eq, ok := scalars(v)
				if !ok {
					c.fail(p+"/equal", CodeSchema, v)
					continue
				}
				c.at(p+"/equal", v)
				r.Equal = eq
			case "source_match":
				sm = c.matchMap(v, p+"/sourceMatchers", "=", 0)
			case "source_match_re":
				smRE = c.matchMap(v, p+"/sourceMatchers", "=~", len(sm))
			case "source_matchers":
				sl = c.matcherList(v, p+"/sourceMatchers", len(sm)+len(smRE))
			case "target_match":
				tm = c.matchMap(v, p+"/targetMatchers", "=", 0)
			case "target_match_re":
				tmRE = c.matchMap(v, p+"/targetMatchers", "=~", len(tm))
			case "target_matchers":
				tl = c.matcherList(v, p+"/targetMatchers", len(tm)+len(tmRE))
			default:
				c.fail(p+"/"+escapePointer(k.Value), CodeImportUnsupported, k)
			}
		}
		r.SourceMatchers = append(append(append(r.SourceMatchers, sm...), smRE...), sl...)
		r.TargetMatchers = append(append(append(r.TargetMatchers, tm...), tmRE...), tl...)
		out = append(out, r)
	}
	return out
}

// ExportYAML writes the tree as a route block (§3.5): route (the root's receiver the default's uid
// when nil; set fields only; durations as stored) and inhibit_rules.
func ExportYAML(t Tree, points []Point) ([]byte, error) {
	route := &yaml.Node{Kind: yaml.MappingNode}
	rcv := t.Receiver
	if rcv == nil {
		for _, p := range points {
			if p.Default {
				u := p.UID
				rcv = &u
			}
		}
	}
	exportNode(route, "", nil, false, rcv, t.Settings, t.Routes)
	doc := &yaml.Node{Kind: yaml.MappingNode}
	addKey(doc, "route", route)
	if len(t.InhibitRules) > 0 {
		rules := &yaml.Node{Kind: yaml.SequenceNode}
		for _, r := range t.InhibitRules {
			n := &yaml.Node{Kind: yaml.MappingNode}
			if r.Name != "" {
				addKey(n, "name", yamlStr(r.Name))
			}
			addKey(n, "source_matchers", matcherSeq(r.SourceMatchers))
			addKey(n, "target_matchers", matcherSeq(r.TargetMatchers))
			addKey(n, "equal", flowSeq(r.Equal))
			rules.Content = append(rules.Content, n)
		}
		addKey(doc, "inhibit_rules", rules)
	}
	var b bytes.Buffer
	enc := yaml.NewEncoder(&b)
	enc.SetIndent(2)
	if err := enc.Encode(doc); err != nil {
		return nil, err
	}
	if err := enc.Close(); err != nil {
		return nil, err
	}
	return b.Bytes(), nil
}

func yamlStr(s string) *yaml.Node { return &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: s} }

func addKey(m *yaml.Node, k string, v *yaml.Node) { m.Content = append(m.Content, yamlStr(k), v) }

func flowSeq(xs []string) *yaml.Node {
	n := &yaml.Node{Kind: yaml.SequenceNode, Style: yaml.FlowStyle}
	for _, x := range xs {
		n.Content = append(n.Content, yamlStr(x))
	}
	return n
}

func matcherSeq(ms []Matcher) *yaml.Node {
	n := &yaml.Node{Kind: yaml.SequenceNode, Style: yaml.FlowStyle}
	for _, m := range ms {
		n.Content = append(n.Content, &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: matcherText(m), Style: yaml.SingleQuotedStyle})
	}
	return n
}

func yamlBoolNode(b bool) *yaml.Node {
	return &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!bool", Value: strconv.FormatBool(b)}
}

// exportNode fills m with a node's set fields.
func exportNode(m *yaml.Node, name string, matchers []Matcher, cont bool, rcv *string, s Settings, routes []Route) {
	if name != "" {
		addKey(m, "name", yamlStr(name))
	}
	if matchers != nil {
		addKey(m, "matchers", matcherSeq(matchers))
	}
	if cont {
		addKey(m, "continue", yamlBoolNode(true))
	}
	if rcv != nil {
		addKey(m, "receiver", yamlStr(*rcv))
	}
	if s.GroupBy != nil {
		addKey(m, "group_by", flowSeq(*s.GroupBy))
	}
	for _, d := range []struct {
		k string
		v *string
	}{{"group_wait", s.GroupWait}, {"group_interval", s.GroupInterval}, {"repeat_interval", s.RepeatInterval}} {
		if d.v != nil {
			addKey(m, d.k, yamlStr(*d.v))
		}
	}
	if s.OwnerOfOrigin != nil {
		addKey(m, "owner_of_origin", yamlBoolNode(*s.OwnerOfOrigin))
	}
	if len(routes) > 0 {
		seq := &yaml.Node{Kind: yaml.SequenceNode}
		for _, r := range routes {
			n := &yaml.Node{Kind: yaml.MappingNode}
			ms := r.Matchers
			if ms == nil {
				ms = []Matcher{}
			}
			exportNode(n, r.Name, ms, r.Continue, r.Receiver, r.Settings, r.Routes)
			seq.Content = append(seq.Content, n)
		}
		addKey(m, "routes", seq)
	}
}
