package spec

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
)

// MaxBatch is the most specs one POST /alerting/rules/batch carries (#527 §3.1, T16 §5.3).
const MaxBatch = 8

// keyBatchCount is a batch of no spec or of more than MaxBatch.
const keyBatchCount = "rule.batch.count"

// tBatch is the closed AlertRuleBatch: {"rules": [{"spec": …}, …]}; each spec is checked later by
// Parse, with its pointers then prefixed /rules/<i>/spec.
var tBatch = valueType{kind: kObject, shape: []field{
	{"rules", true, valueType{kind: kArray, elem: &tEnvelope}}}}

// CheckBatchEnvelope checks a whole request body of POST /alerting/rules/batch (AlertRuleBatch):
// the raw pass, then one object {"rules": [{"spec": …}, …]} with no other, repeated or wrongly
// cased key and no trailing data, then 1 to MaxBatch items (`/rules rule.batch.count`). The specs
// are not inspected. Pointers are relative to the body.
func CheckBatchEnvelope(body []byte) []FieldError {
	if f := checkRaw(body); f != nil {
		return f
	}
	if f := checkShape(body, tBatch); f != nil {
		return f
	}
	var env struct {
		Rules []json.RawMessage `json:"rules"`
	}
	if err := json.Unmarshal(body, &env); err != nil {
		return []FieldError{{Pointer: "", MessageKey: keyInvalid}}
	}
	if len(env.Rules) < 1 || len(env.Rules) > MaxBatch {
		return []FieldError{{Pointer: "/rules", MessageKey: keyBatchCount}}
	}
	return nil
}

// BatchHash is a batch's request hash for its Idempotency-Key (#527 §3.2): the SHA-256 of
// "batch\n[" ‖ the canonical specs in request order joined by "," ‖ "]". The prefix keeps it
// apart from a single create's hash of the same spec.
func BatchHash(canon [][]byte) [32]byte {
	var b bytes.Buffer
	b.WriteString("batch\n[")
	for i, c := range canon {
		if i > 0 {
			b.WriteByte(',')
		}
		b.Write(c)
	}
	b.WriteByte(']')
	return sha256.Sum256(b.Bytes())
}
