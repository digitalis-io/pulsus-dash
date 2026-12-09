package spec

// MaxBatch is the most specs one POST /alerting/rules/batch carries (#527 §3.1).
const MaxBatch = 8

// CheckBatchEnvelope checks a whole AlertRuleBatch body. Stub until #527 lands.
func CheckBatchEnvelope(body []byte) []FieldError { return nil }

// BatchHash is a batch's request hash. Stub until #527 lands.
func BatchHash(canon [][]byte) [32]byte { return [32]byte{} }
