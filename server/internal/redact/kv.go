package redact

import (
	"sort"
	"strconv"
)

// Map redacts a label or annotation map (T16-019): each key passes the policy as a value with no
// key name and each value passes it under its original key name. Keys are taken in sorted
// original order; a redacted key equal to one already kept gets the first free suffix "#2",
// "#3", …, so two keys that mask alike are both kept and a render is deterministic. Any error
// is ErrPolicy, and nothing is returned. The result is never nil.
func Map(p Policy, m map[string]string) (map[string]string, error) { return MapMemo(p, m, nil) }

// MapMemo is Map with keys, a memo of Apply("", k) shared across calls with one policy (nil:
// none). Same output and errors as Map; the memo only skips repeated key Applies (#670 §3.2). A
// memo is not safe for concurrent use: one per goroutine.
func MapMemo(p Policy, m map[string]string, keys map[string]string) (map[string]string, error) {
	sorted := make([]string, 0, len(m))
	for k := range m {
		sorted = append(sorted, k)
	}
	sort.Strings(sorted)
	out := make(map[string]string, len(m))
	for _, k := range sorted {
		nk, ok := keys[k]
		if !ok {
			var err error
			if nk, err = p.Apply("", k); err != nil {
				return nil, ErrPolicy
			}
			if keys != nil {
				keys[k] = nk
			}
		}
		if _, taken := out[nk]; taken {
			for i := 2; ; i++ {
				if _, taken := out[nk+"#"+strconv.Itoa(i)]; !taken {
					nk += "#" + strconv.Itoa(i)
					break
				}
			}
		}
		v, err := p.Apply(k, m[k])
		if err != nil {
			return nil, ErrPolicy
		}
		out[nk] = v
	}
	return out, nil
}
