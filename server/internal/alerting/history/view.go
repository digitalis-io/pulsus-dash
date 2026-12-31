package history

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"encoding/json"
	"slices"
	"sync"
	"sync/atomic"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// View is one transaction of the live feed (#640 §4.3): the organisation's policy and instance
// key K, read in that transaction and zeroed when it ends, with the rows encoded as part A shows
// them. A View is valid only inside the function it was passed to, and is not safe for concurrent
// use.
type View struct {
	Tx *store.OrgTx
	rd *reader
	// blocks are the rule keys' ciphers, made under K on first use and dropped when the View's
	// function returns (#670: K never leaves the View, T18-030).
	blocks map[uuid.UUID]cipher.Block
}

// View runs fn in one transaction of org (a READ ONLY snapshot when snapshot is set, else READ
// COMMITTED) with a 5 s statement timeout, its policy and K. Errors are classified as the reads'
// are: *core.HistoryUnavailable with its reason, or a cancelled context.
func (s *Service) View(ctx context.Context, org core.OrgID, snapshot bool, fn func(ctx context.Context, v *View) error) error {
	return s.inTx(ctx, org, store.TxOptions{Snapshot: snapshot}, func(ctx context.Context, tx *store.OrgTx) error {
		return tx.SetStatementTimeout(ctx, statementTimeout)
	}, func(ctx context.Context, rd *reader) error {
		v := &View{Tx: rd.tx, rd: rd}
		defer func() { v.blocks = nil }()
		return fn(ctx, v)
	})
}

// block is rule's id cipher: Kr = HMAC(K, rule) expanded once per View, Kr itself cleared at once.
func (v *View) block(rule uuid.UUID) cipher.Block {
	if b, ok := v.blocks[rule]; ok {
		return b
	}
	kr := ruleKey(v.rd.k, rule)
	defer clear(kr)
	// A 32-byte key always makes an AES-256 cipher: NewCipher fails only on a key of another size.
	b, err := aes.NewCipher(kr)
	if err != nil {
		return nil
	}
	if v.blocks == nil {
		v.blocks = map[uuid.UUID]cipher.Block{}
	}
	v.blocks[rule] = b
	return b
}

// InstanceID is the opaque id of rule's instance lh under K.
func (v *View) InstanceID(rule uuid.UUID, lh [8]byte) string { return idOf(v.block(rule), lh) }

// OpenInstance is the labels hash of the rule's instance with the id, or false for an id that isn't one of the rule's.
func (v *View) OpenInstance(rule uuid.UUID, id string) ([8]byte, bool) {
	lh, err := parseInstanceID(v.rd.k, rule, id)
	return lh, err == nil
}

// Policy is the organisation's redaction policy, by which every shown value goes.
func (v *View) Policy() redact.Policy { return v.rd.pol }

// Instances are the encoded instances of recs, whose keys and labels are given, in their order and as the instance list has them. One that is
// gone meanwhile is left out.
func (v *View) Instances(ctx context.Context, recs []store.InstanceScanRow) ([]json.RawMessage, error) {
	keys, rules := make([]core.InstanceKey, len(recs)), make([]uuid.UUID, 0, len(recs))
	for i, r := range recs {
		keys[i] = core.InstanceKey{Rule: r.Rule, LabelsHash: r.LabelsHash}
		if !slices.Contains(rules, r.Rule) {
			rules = append(rules, r.Rule)
		}
	}
	rows, err := v.Tx.InstancesByKeys(ctx, keys)
	if err != nil {
		return nil, err
	}
	displays, err := v.Tx.RuleDisplays(ctx, rules)
	if err != nil {
		return nil, err
	}
	heads := make(map[uuid.UUID]instanceHead, len(rules))
	for id, d := range displays {
		if heads[id], err = v.rd.head(d.Severity, d.Title, d.Annotations); err != nil {
			return nil, err
		}
	}
	out := make([]json.RawMessage, 0, len(recs))
	for i, k := range keys {
		r, ok := rows[k]
		if !ok {
			continue
		}
		labels, err := redactMap(v.rd.pol, recs[i].Labels)
		if err != nil {
			return nil, err
		}
		b, err := EncodeInstance(v.rd.instance(r, labels, heads[k.Rule]))
		if err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, nil
}

// Row is the feed's encoded row of r (AlertFeedRow: the part A instance without annotations and
// last notification, labels redacted, the ack only when effective) under severity.
func (v *View) Row(r store.InstanceRecord, severity string) ([]byte, error) {
	labels, err := redactMap(v.rd.pol, r.Labels)
	if err != nil {
		return nil, err
	}
	return appendFeedRow(nil, buildInstance(r, v.InstanceID(r.Rule, r.LabelsHash), labels, severity, nil)), nil
}

// removedJSON is a feed row removed: its rule uid and instance id.
type removedJSON struct {
	Rule     string `json:"rule"`
	Instance string `json:"instance"`
}

// Removed is the encoded removal of rule's instance lh.
func (v *View) Removed(ruleUID string, rule uuid.UUID, lh [8]byte) ([]byte, error) {
	return encode(removedJSON{Rule: ruleUID, Instance: v.InstanceID(rule, lh)})
}

// Prepared is a page of feed records with their instance ids, made in a View, and the View's
// policy (immutable): it holds neither K nor the transaction, so it may be encoded after the
// View returns, on other goroutines (#670 §3.3).
type Prepared struct {
	pol           redact.Policy
	recs          []store.InstanceRecord
	ids, severity []string
}

// Prepare makes recs' instance ids under K and captures the policy; severity is each rule's.
func (v *View) Prepare(recs []store.InstanceRecord, severity map[uuid.UUID]string) *Prepared {
	p := &Prepared{pol: v.rd.pol, recs: recs, ids: make([]string, len(recs)), severity: make([]string, len(recs))}
	for i, r := range recs {
		p.ids[i], p.severity[i] = v.InstanceID(r.Rule, r.LabelsHash), severity[r.Rule]
	}
	return p
}

// encodeChunk is the rows Encode hands to one goroutine at a time (and the ctx check interval).
const encodeChunk = 256

// rowBytes is a feed row's usual size, for a chunk's buffer.
const rowBytes = 384

// Encode redacts and encodes the records in order, as View.Row does, on min(workers,
// ⌈n/256⌉) goroutines, each with its own key memo (redact.MapMemo). ctx is checked every 256
// rows. Any error returns nil rows: the one of the lowest chunk that failed (errRedaction for a
// policy failure, errBadLabels for a stored label object that is not one of strings, or ctx's).
func (p *Prepared) Encode(ctx context.Context, workers int) ([]json.RawMessage, error) {
	n := len(p.recs)
	chunks := (n + encodeChunk - 1) / encodeChunk
	workers = max(1, min(workers, chunks))
	rows := make([]json.RawMessage, n)
	errs := make([]error, chunks)
	var next atomic.Int64
	var failed atomic.Bool
	var wg sync.WaitGroup
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			memo := map[string]string{}
			for !failed.Load() {
				c := int(next.Add(1) - 1)
				if c >= chunks {
					return
				}
				if errs[c] = p.encodeChunk(ctx, c, rows, memo); errs[c] != nil {
					failed.Store(true)
					return
				}
			}
		}()
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			return nil, err
		}
	}
	return rows, nil
}

// encodeChunk encodes chunk c's rows into rows, from one buffer.
func (p *Prepared) encodeChunk(ctx context.Context, c int, rows []json.RawMessage, memo map[string]string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	lo, hi := c*encodeChunk, min((c+1)*encodeChunk, len(p.recs))
	buf := make([]byte, 0, (hi-lo)*rowBytes)
	for i := lo; i < hi; i++ {
		r := p.recs[i]
		var m map[string]string // none stored: no labels
		if len(r.Labels) > 0 {
			var err error
			if m, err = decodeLabels(r.Labels); err != nil {
				return err
			}
		}
		labels, err := redact.MapMemo(p.pol, m, memo)
		if err != nil {
			return errRedaction
		}
		start := len(buf)
		buf = appendFeedRow(buf, buildInstance(r, p.ids[i], labels, p.severity[i], nil))
		rows[i] = buf[start:len(buf):len(buf)]
	}
	return nil
}
