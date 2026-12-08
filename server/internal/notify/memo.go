package notify

import (
	"sync"

	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// memoPolicy memoises one job's policy results by key and value (a Policy is a pure function).
// It holds at most the job's own values; errors are not memoised.
type memoPolicy struct {
	p  redact.Policy
	mu sync.Mutex
	m  map[[2]string]string
}

func (m *memoPolicy) Apply(key, value string) (string, error) {
	k := [2]string{key, value}
	m.mu.Lock()
	out, ok := m.m[k]
	m.mu.Unlock()
	if ok {
		return out, nil
	}
	out, err := m.p.Apply(key, value)
	if err != nil {
		return "", err
	}
	m.mu.Lock()
	m.m[k] = out
	m.mu.Unlock()
	return out, nil
}
