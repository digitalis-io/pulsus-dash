//go:build itest

package dispatch

import (
	"context"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// modelWorker stands for the delivery worker in the random runs of the silences, by its rules (docs/server/alert-delivery.md): the messages of a lane in their order, but one that is put off
// lets later ones pass, which take its ends over; PagerDuty only the latest; what an old message says is left out by the worker's own check. Those after a mute wait, as they do behind a
// backlog. With a limit there are fewer send tokens than messages, and any message may be tried in vain and put off.
type modelWorker struct {
	seed uint64
	r    *rand.Rand
	mode int  // of the messages after a mute: they wait for some steps, are sent at once, or nothing is ever sent
	hard bool // send tokens, and attempts in vain
	// hears is what each webhook heard last of a pod; tells the message that told a pod after a mute had held it back.
	hears map[string]map[byte]heardLast
	tells map[byte]modelTeller
	// The oracle of the one rule: nth is the number of a message by its key, in the order of the decisions; told what each contact point got of each group; pages the
	// latest message of each lane of PagerDuty.
	nth   map[string]int
	told  map[string][]modelNews
	pages map[string]int
}

// modelNews is what a contact point got of a group: the message's number, the pods that fire in it, as state and start, and those that it knows to go on without telling them.
type modelNews struct {
	nth     int
	fires   map[byte]string
	carries map[byte]bool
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
	return modelWorker{seed: seed, r: rand.New(rand.NewPCG(seed, 99)), mode: mode, hard: k.limited && !k.noWaits, hears: map[string]map[byte]heardLast{}, tells: map[byte]modelTeller{}, //nolint:gosec // reproducible, not a secret
		nth: map[string]int{}, told: map[string][]modelNews{}, pages: map[string]int{}}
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
			m.worker.nth[r[5]] = len(m.worker.nth) + 1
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
		w.send(t, m, w.mode == workerSends || w.r.IntN(4) == 0, false)
	}
}

// all sends everything, the digests that are still open too.
func (w *modelWorker) all(t *testing.T, m *silenceModel) {
	t.Helper()
	if w.mode == workerStops {
		return
	}
	for range 40 {
		w.send(t, m, true, true)
		if m.n(t, "SELECT count(*) FROM notify_digests d WHERE org_id = $1 AND state = 'open'", uuid.UUID(m.org)) == 0 {
			return
		}
		m.clock.Add(7 * time.Second)
		m.step(t, 0)
	}
	t.Fatal("digests are still open after 280 s")
}

// modelJob is a job that waits.
type modelJob struct {
	id, cp, cpID, uid, kind, lane, key string
	seq                                int64
	at                                 time.Time
	n                                  notify.Notification
	marked, off                        bool // after a mute; put off
}

const modelPutOff = "last_error = 'send failed: receiver answered HTTP 503'"

// send sends the jobs that wait, the ordinary ones first and the marked ones only if marked is set. With everything set none is put off, and there are tokens for all.
func (w *modelWorker) send(t *testing.T, m *silenceModel, marked, everything bool) {
	t.Helper()
	rows, err := m.super.Rows(`SELECT j.id::text, j.contact_point_id::text, j.integration_kind, j.payload::text, j.after_mute::text, coalesce(encode(j.order_key, 'hex'), ''),
			coalesce(j.order_seq, 0)::text, encode(j.idem_key, 'hex'), (j.last_error IS NOT NULL)::text, (extract(epoch FROM j.created_at) * 1000000)::bigint::text, j.integration_uid
		FROM delivery_jobs j WHERE j.org_id = $1 AND j.done_at IS NULL ORDER BY j.after_mute, j.created_at, j.order_seq NULLS LAST, j.id`, uuid.UUID(m.org))
	if err != nil {
		t.Fatal(err)
	}
	set := func(j *modelJob, sql string) {
		storetest.Exec(t, m.tdb.SuperURL, "UPDATE delivery_jobs SET "+sql+" WHERE id = $1", uuid.MustParse(j.id))
	}
	var jobs []*modelJob
	for _, r := range rows {
		j := &modelJob{id: r[0], cpID: r[1], cp: m.cps[r[1]], kind: r[2], uid: r[10], marked: r[4] == "true", lane: r[5], key: r[7], off: r[8] == "true" && !everything}
		var us int64
		_, _ = fmt.Sscan(r[6], &j.seq)
		_, _ = fmt.Sscan(r[9], &us)
		j.at = time.UnixMicro(us)
		if err := json.Unmarshal([]byte(r[3]), &j.n); err != nil {
			t.Fatal(err)
		}
		if j.off && w.r.IntN(2) == 0 {
			j.off = false
		}
		jobs = append(jobs, j)
	}
	tokens := len(jobs)
	if w.hard && !everything {
		w.r.Shuffle(len(jobs), func(i, k int) { jobs[i], jobs[k] = jobs[k], jobs[i] })
		slices.SortStableFunc(jobs, func(a, b *modelJob) int { return modelRank(a) - modelRank(b) })
		tokens = w.r.IntN(3)
	}
	for again := true; again; {
		again = false
		for i, j := range jobs {
			if j == nil || j.off {
				continue
			}
			var earlier []*modelJob // of its lane, the latest first
			waits, replaced := false, false
			for _, o := range jobs {
				if o == nil || o == j || j.lane == "" || o.lane != j.lane {
					continue
				}
				if o.seq < j.seq {
					earlier = append(earlier, o)
					waits = waits || !o.off && w.blocks(o, j)
				} else {
					replaced = replaced || j.kind == "pagerduty"
					waits = waits || !o.off && w.givesWay(j, o)
				}
			}
			switch {
			case replaced:
				set(j, "status = 'expired', done_at = now(), last_error = 'superseded: newer notification'")
				jobs[i] = nil
				continue
			case waits && j.kind != "pagerduty":
				continue
			case j.marked && !marked && (w.hard || j.n.Digest == nil || w.r.IntN(2) != 0):
				j.off = true // for this step: it waits for a slot
				continue
			case tokens == 0:
				set(j, "last_error = 'waiting for a send token'")
				j.off = true
				continue
			case j.marked && !marked, w.hard && !everything && w.r.IntN(5) == 0: // tried in vain
				set(j, "body = 'x', body_hash = sha256('x'), "+modelPutOff)
				storetest.Exec(t, m.tdb.SuperURL, "DELETE FROM notify_digests WHERE org_id = $1 AND job_id = $2 AND state = 'sending'", uuid.UUID(m.org), uuid.MustParse(j.id))
				j.off = true
				tokens--
				continue
			}
			w.deliver(t, m, j, earlier)
			set(j, "status = 'delivered', done_at = now(), last_error = NULL")
			jobs[i] = nil
			for k, o := range jobs {
				if o != nil && slices.Contains(earlier, o) {
					set(o, "status = 'expired', done_at = now(), last_error = 'superseded: newer notification'")
					jobs[k] = nil
				}
			}
			tokens, again = tokens-1, true
		}
	}
}

func modelRank(j *modelJob) int {
	if j.marked {
		return 1
	}
	return 0
}

// blocks is whether j waits for o, an earlier one of its lane that isn't put off.
func (w *modelWorker) blocks(o, j *modelJob) bool { return !o.marked || j.marked }

// givesWay is whether j waits for o, a later one of its lane that isn't put off.
func (w *modelWorker) givesWay(j, o *modelJob) bool { return j.marked && !o.marked }

// deliver is that the receiver gets j, which passes the earlier ones of its lane.
func (w *modelWorker) deliver(t *testing.T, m *silenceModel, j *modelJob, earlier []*modelJob) {
	t.Helper()
	if j.kind == "pagerduty" {
		if at := j.lane; w.pages[at] > w.nth[j.key] {
			m.fail(t, w.seed, "PagerDuty gets message %d of an incident after %d", w.nth[j.key], w.pages[at])
		} else {
			w.pages[at] = w.nth[j.key]
		}
		return
	}
	if j.n.Digest != nil {
		old := w.old(t, m, j, j.n)
		for i, x := range j.n.Digest.Members {
			w.hear(t, m, j, w.nth[j.n.Digest.Keys[i]], x, old[i], nil)
		}
		return
	}
	n := j.n
	// The worker takes over the ends that only the messages it passes tell (ADR-0086 §3).
	slices.SortFunc(earlier, func(a, b *modelJob) int { return int(b.seq - a.seq) })
	seen, from := map[string]bool{}, map[int]int{} // from: of the alerts taken over, by index, the number of the message that told them
	id := func(a notify.Alert) string { return a.Key + a.Labels["pulsus_state"] }
	for _, a := range n.Alerts {
		seen[id(a)] = true
	}
	for _, o := range earlier {
		for _, a := range o.n.Alerts {
			if a.Status != "firing" && !seen[id(a)] {
				from[len(n.Alerts)] = w.nth[o.key]
				n.Alerts = append(slices.Clone(n.Alerts), a)
				n.Took = append(n.Took, notify.TookRef{AlertRef: notify.AlertRef{Key: a.Key, State: a.Labels["pulsus_state"], StartsAt: a.StartsAt}, Seq: o.seq, At: o.at})
			}
			seen[id(a)] = true
		}
	}
	w.hear(t, m, j, w.nth[j.key], n, w.old(t, m, j, n)[0], from)
}

// old are the alerts, by member and index, that the worker leaves out, by its own check.
func (w *modelWorker) old(t *testing.T, m *silenceModel, j *modelJob, n notify.Notification) [][]bool {
	t.Helper()
	of := notify.NewsOf{ContactPoint: uuid.MustParse(j.cpID), Integration: j.uid, CreatedAt: j.at}
	if j.lane != "" {
		of.Lane, of.Seq = []byte(j.lane), j.seq
	}
	var out [][]bool
	if err := m.db.Tx(itestCtx(t), m.org, func(ctx context.Context, tx *store.OrgTx) error {
		old, found, err := notify.OldNews(ctx, tx, of, &n)
		if found {
			out = old
		}
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if out == nil {
		out = make([][]bool, 1)
		if n.Digest != nil {
			out = make([][]bool, len(n.Digest.Members))
		}
	}
	return out
}

// hear is that the webhook of cp gets the message n of the job j, the nth, without the alerts old; from has the numbers of alerts that came from others. An alert that changed its state is in it twice: as over, and as firing. It fails when anything in it is
// older than what the contact point got of the group before.
func (w *modelWorker) hear(t *testing.T, m *silenceModel, j *modelJob, nth int, n notify.Notification, old []bool, from map[int]int) {
	t.Helper()
	cp, to, digest := j.cp, j.cpID+j.uid+n.GroupKey, j.n.Digest != nil
	if w.hears[cp] == nil {
		w.hears[cp] = map[byte]heardLast{}
	}
	was := w.told[to]
	news := modelNews{nth: nth, fires: map[byte]string{}, carries: map[byte]bool{}}
	for _, c := range n.Carried {
		lh, err := strconv.ParseUint(c.Key[46:], 16, 8)
		if err != nil {
			t.Fatal(err)
		}
		news.carries[byte(lh)] = true
	}
	said := ""
	for _, status := range []string{"resolved", "firing"} {
		for i, a := range n.Alerts {
			lh := m.podOf[a.Fingerprint]
			if a.Status != status || lh == 0 {
				continue
			}
			state, is := "", a.Labels["pulsus_state"]+a.StartsAt.UTC().Format(time.RFC3339Nano)
			if status == "firing" {
				state, news.fires[lh] = a.Labels["pulsus_state"], is
			}
			if old != nil && old[i] {
				continue
			}
			w.hears[cp][lh] = heardLast{state, digest}
			said += fmt.Sprintf(" %d:%s:%s", lh, a.Labels["pulsus_state"], status)
			var latest modelNews
			nth := nth
			if at, ok := from[i]; ok {
				nth = at
			}
			for _, o := range was {
				if o.nth > nth && status != "firing" && (o.fires[lh] != "" || o.carries[lh]) {
					m.fail(t, w.seed, "%s gets the end of pod %d in message %d, and got in %d that it fires", cp, lh, nth, o.nth)
				}
				if o.nth > latest.nth {
					latest = o
				}
			}
			if latest.nth > nth && status == "firing" && latest.fires[lh] != is && !latest.carries[lh] {
				m.fail(t, w.seed, "%s gets in message %d that pod %d is %s, and got in %d that it is %q", cp, nth, lh, is, latest.nth, latest.fires[lh])
			}
		}
	}
	w.told[to] = append(was, news)
	m.logf("%s gets %d%s (digest: %v)", cp, nth, said, digest)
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
