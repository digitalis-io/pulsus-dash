package notify

import (
	"context"
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The token logs of the rate limits (#633, T16-015, §3.5): a log holds Count tokens and each token
// returns Interval after it was spent. The dispatcher's admission log decides whether a
// notification becomes a job or is coalesced into a digest; the worker's send log whether an
// attempt goes out now or is held until the next token.

// RateLimit is one limit: at most Count tokens per Interval.
type RateLimit struct {
	Count    int
	Interval time.Duration
}

// Take drops the tokens e of log with !e.After(now − Interval). With fewer than Count left it
// appends now (keeping the newest Count) and reports ok; otherwise next is the time the oldest
// counted token returns, out[len(out)−Count] + Interval. log is ascending; so is out.
func Take(log []time.Time, now time.Time, rl RateLimit) (out []time.Time, ok bool, next time.Time) {
	cut := now.Add(-rl.Interval)
	i := 0
	for i < len(log) && !log[i].After(cut) {
		i++
	}
	out = slices.Clone(log[i:])
	if rl.Count <= 0 {
		return out, true, now
	}
	if len(out) < rl.Count {
		out = append(out, now)
		if len(out) > rl.Count {
			out = out[len(out)-rl.Count:]
		}
		return out, true, now
	}
	return out, false, out[len(out)-rl.Count].Add(rl.Interval)
}

// TakeAll takes one token from every log of lim at now in tx: the logs are locked in key order
// (RateBuckets) and written, under fence, only when every one has a token. due is the latest next
// of the full logs (now when all are ok). A probe takes nothing and writes nothing.
func TakeAll(ctx context.Context, tx *store.OrgTx, lim map[string]RateLimit, now time.Time, fence int64, probe bool) (bool, time.Time, error) {
	if len(lim) == 0 {
		return true, now, nil
	}
	keys := make([]string, 0, len(lim))
	for k := range lim {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	logs, err := tx.RateBuckets(ctx, keys)
	if err != nil {
		return false, time.Time{}, err
	}
	ok, due := true, now
	outs := make(map[string][]time.Time, len(keys))
	for _, k := range keys {
		out, kok, next := Take(logs[k], now, lim[k])
		outs[k] = out
		if !kok {
			ok = false
			if next.After(due) {
				due = next
			}
		}
	}
	if !ok || probe {
		return ok, due, nil
	}
	for _, k := range keys {
		if err := tx.PutRateBucket(ctx, k, outs[k], now, fence); err != nil {
			return false, time.Time{}, err
		}
	}
	return true, now, nil
}

// Limits are the logs of one integration under prefix ("a" admission, "s" send): the contact
// point's integration limit rl ('<prefix>:i:<cp>:<uid>') and its destination host's limit
// ('<prefix>:h:<host>') when host is known and limited.
func Limits(prefix string, cp uuid.UUID, uid string, rl *core.ContactPointRateLimit, host string, hosts map[string]RateLimit) map[string]RateLimit {
	out := map[string]RateLimit{}
	if rl != nil && rl.Count > 0 && rl.IntervalSeconds > 0 {
		out[fmt.Sprintf("%s:i:%s:%s", prefix, cp, uid)] = RateLimit{Count: rl.Count, Interval: time.Duration(rl.IntervalSeconds) * time.Second}
	}
	if host != "" {
		if h, ok := hosts[host]; ok {
			out[prefix+":h:"+host] = h
		}
	}
	return out
}

// AfterMuteLimits are lim for a message that only tells alerts after a mute (ADR-0098): it also needs a token of logs of its own
// ('<prefix>:m:…'), each with half the count and at least one, so half of the limit stays for new alerts.
func AfterMuteLimits(lim map[string]RateLimit) map[string]RateLimit {
	out := maps.Clone(lim)
	for k, rl := range lim {
		prefix, rest, _ := strings.Cut(k, ":")
		out[prefix+":m:"+rest] = RateLimit{Count: max(1, rl.Count/2), Interval: rl.Interval}
	}
	return out
}
