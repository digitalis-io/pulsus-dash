//go:build itest

package dispatch

import (
	"context"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// modelWorker stands for the delivery worker in the random runs of the silences, by its rules (docs/server/alert-delivery.md): the messages of a lane in their order,
// PagerDuty only the latest, ordinary ones at once, a digest after a mute without what is old by then. Those after a mute wait, as they do behind a backlog.
type modelWorker struct {
	r    *rand.Rand
	mode int // of the messages after a mute: they wait for some steps, are sent at once, or nothing is ever sent
	// hears is what each webhook heard last of a pod; tells the message that told a pod after a mute had held it back.
	hears map[string]map[byte]heardLast
	tells map[byte]modelTeller
}

const (
	workerWaits = iota
	workerSends
	workerStops
)

type heardLast struct {
	state  string // in which it fires, "" when it ended
	digest bool
}

type modelTeller struct{ cp, state, key string }

func newModelWorker(seed uint64, k modelKind) modelWorker {
	mode := workerSends
	switch {
	case seed%4 == 0, seed%2 == 0 && k.noWaits:
		mode = workerStops
	case seed%4 == 2 || k.limited:
		mode = workerWaits
	}
	return modelWorker{r: rand.New(rand.NewPCG(seed, 99)), mode: mode, hears: map[string]map[byte]heardLast{}, tells: map[byte]modelTeller{}} //nolint:gosec // reproducible, not a secret
}

// decided are the messages decided since the last call, in the order of their decisions, whether each became a job or joined a digest: contact point, kind,
// payload, the time of the decision's transaction, whether it is put behind others, and its key.
func (m *silenceModel) decided(t *testing.T) [][]string {
	t.Helper()
	rows, err := m.super.Rows(`SELECT x.* FROM (
		SELECT contact_point_id::text, integration_kind, payload::text, created_at::text AS at, after_mute::text, encode(idem_key, 'hex') AS key, id::text
			FROM delivery_jobs WHERE org_id = $1 AND kind = 'notification' AND payload->'digest' IS NULL AND created_at >= $2::timestamptz
		UNION ALL
		SELECT d.contact_point_id::text, d.integration_kind, m.payload::text, v.at::text, (d.cause = 'after_mute')::text, encode(m.idem_key, 'hex'), 'x' || m.seq
			FROM notify_digest_members m JOIN notify_digests d ON d.org_id = m.org_id AND d.id = m.digest_id
			CROSS JOIN LATERAL (SELECT max(v.at) AS at FROM notification_deliveries v WHERE v.org_id = m.org_id AND v.status = 'coalesced' AND v.contact_point_id = d.contact_point_id
				AND v.group_key = sha256(convert_to(m.payload->>'groupKey', 'UTF8')) AND v.at <= (m.payload->>'collectedAt')::timestamptz) v
			WHERE m.org_id = $1 AND v.at >= $2::timestamptz) x
		ORDER BY x.at::timestamptz, x.id`, uuid.UUID(m.org), m.last)
	if err != nil {
		t.Fatal(err)
	}
	var out [][]string
	for _, r := range rows {
		if !m.seen[r[5]] {
			m.seen[r[5]], m.last = true, r[3]
			out = append(out, r)
		}
	}
	return out
}

// waiting are the keys of the messages that wait their turn: put behind others, held or tried by the worker, or in a digest.
func (w *modelWorker) waiting(t *testing.T, m *silenceModel) map[string]bool {
	t.Helper()
	rows, err := m.super.Rows(`SELECT encode(idem_key, 'hex') FROM delivery_jobs WHERE org_id = $1 AND done_at IS NULL AND (after_mute OR last_error IS NOT NULL)
		UNION ALL SELECT encode(m.idem_key, 'hex') FROM notify_digest_members m JOIN notify_digests d ON d.org_id = m.org_id AND d.id = m.digest_id WHERE d.org_id = $1 AND d.state = 'open'
		UNION ALL SELECT k FROM delivery_jobs j, jsonb_array_elements_text(j.payload#>'{digest,keys}') k WHERE j.org_id = $1 AND j.done_at IS NULL`, uuid.UUID(m.org))
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]bool{}
	for _, r := range rows {
		out[r[0]] = true
	}
	return out
}

// unheard is whether the pod, which runs in state, was held back by a silence and is told by a message that waited before the pass and still does, so that cp may
// not be told its end.
func (w *modelWorker) unheard(lh byte, cp, state string, before, after map[string]bool) bool {
	x := w.tells[lh]
	return x.key != "" && x.cp != cp && x.state == state && before[x.key] && after[x.key]
}

// step sends what a worker would by the next pass.
func (w *modelWorker) step(t *testing.T, m *silenceModel) {
	t.Helper()
	if w.mode != workerStops {
		w.send(t, m, w.mode == workerSends || w.r.IntN(4) == 0)
	}
}

// all sends everything, the digests that are still open too.
func (w *modelWorker) all(t *testing.T, m *silenceModel) {
	t.Helper()
	if w.mode == workerStops {
		return
	}
	for range 40 {
		w.send(t, m, true)
		if m.n(t, "SELECT count(*) FROM notify_digests d WHERE org_id = $1 AND state = 'open'", uuid.UUID(m.org)) == 0 {
			return
		}
		m.clock.Add(7 * time.Second)
		m.step(t, 0)
	}
	t.Fatal("digests are still open after 280 s")
}

// send ends the jobs that wait in the order of their creation, the marked ones last and only if marked is set. Else some of their digests are tried and wait for the next attempt.
func (w *modelWorker) send(t *testing.T, m *silenceModel, marked bool) {
	t.Helper()
	rows, err := m.super.Rows(`SELECT j.id::text, j.contact_point_id::text, j.integration_kind, j.payload::text, j.after_mute::text,
			EXISTS (SELECT 1 FROM delivery_jobs n WHERE n.org_id = j.org_id AND n.order_key = j.order_key AND n.order_seq > j.order_seq)::text
		FROM delivery_jobs j WHERE j.org_id = $1 AND j.done_at IS NULL ORDER BY j.after_mute, j.created_at, j.order_seq NULLS LAST, j.id`, uuid.UUID(m.org))
	if err != nil {
		t.Fatal(err)
	}
	end := func(id, status string) {
		storetest.Exec(t, m.tdb.SuperURL, "UPDATE delivery_jobs SET status = $2, done_at = now(), last_error = NULL WHERE id = $1", uuid.MustParse(id), status)
	}
	for _, r := range rows {
		var n notify.Notification
		if err := json.Unmarshal([]byte(r[3]), &n); err != nil {
			t.Fatal(err)
		}
		id, cp := r[0], m.cps[r[1]]
		switch {
		case r[2] == "pagerduty" && r[5] == "true":
			end(id, "expired") // a later one replaces it
			continue
		case r[4] == "true" && !marked:
			if n.Digest != nil && w.r.IntN(2) == 0 {
				storetest.Exec(t, m.tdb.SuperURL, "UPDATE delivery_jobs SET body = 'x', body_hash = sha256('x'), last_error = 'send failed: receiver answered HTTP 503' WHERE id = $1", uuid.MustParse(id))
				storetest.Exec(t, m.tdb.SuperURL, "DELETE FROM notify_digests WHERE org_id = $1 AND job_id = $2 AND state = 'sending'", uuid.UUID(m.org), uuid.MustParse(id))
			}
			continue
		}
		if r[2] == "webhook" {
			if n.Digest == nil {
				w.hear(m, cp, n, false)
			} else {
				var old map[[2]int]bool
				if r[4] == "true" { // the worker's guard
					if err := m.db.Tx(itestCtx(t), m.org, func(ctx context.Context, tx *store.OrgTx) (err error) {
						old, err = tx.ToldNewer(ctx, uuid.MustParse(id))
						return err
					}); err != nil {
						t.Fatal(err)
					}
				}
				for i, x := range n.Digest.Members {
					var as []notify.Alert
					for k, a := range x.Alerts {
						if !old[[2]int{i, k}] {
							as = append(as, a)
						}
					}
					x.Alerts = as
					w.hear(m, cp, x, true)
				}
			}
		}
		end(id, "delivered")
	}
}

// hear is that the webhook of cp gets n. An alert that changed its state is in it twice: as over, and as firing.
func (w *modelWorker) hear(m *silenceModel, cp string, n notify.Notification, digest bool) {
	if w.hears[cp] == nil {
		w.hears[cp] = map[byte]heardLast{}
	}
	said := ""
	for _, status := range []string{"resolved", "firing"} {
		for _, a := range n.Alerts {
			if lh := m.podOf[a.Fingerprint]; a.Status == status && lh != 0 {
				state := ""
				if status == "firing" {
					state = a.Labels["pulsus_state"]
				}
				w.hears[cp][lh] = heardLast{state, digest}
				said += fmt.Sprintf(" %d:%s:%s", lh, a.Labels["pulsus_state"], status)
			}
		}
	}
	m.logf("%s gets%s (digest: %v)", cp, said, digest)
}

// lastWord fails when, with everything sent, nobody heard of a pod that runs, or a webhook heard last of one that is over that it runs.
func (w *modelWorker) lastWord(t *testing.T, m *silenceModel, seed uint64) {
	t.Helper()
	if w.mode == workerStops {
		return
	}
	for lh := byte(1); lh <= modelPods; lh++ {
		known := m.pods[lh] == ""
		for cp, says := range w.hears {
			known = known || says[lh].state == m.pods[lh]
			if m.pods[lh] == "" && says[lh].state != "" && !m.kind.moves { // a contact point that the policy left isn't told in chat
				m.fail(t, seed, "pod %d is over, and the last that %s heard is that it is %s", lh, cp, says[lh].state)
			}
		}
		if !known {
			m.fail(t, seed, "pod %d is %s, and with everything sent nobody heard it", lh, m.pods[lh])
		}
	}
}
