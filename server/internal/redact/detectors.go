package redact

import "regexp"

// emailPattern matches an e-mail address anywhere in a value (#572's pattern).
var emailPattern = regexp.MustCompile(`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`)
