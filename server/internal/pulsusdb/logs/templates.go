package logs

// TemplateOf is the template of a log line by PulsusDB's documented token classes (T26-043).
func TemplateOf(line string) string { return line }

// FragmentOf is the longest literal run of template between <_> marks, trimmed, if it is at
// least 3 bytes (T26-043).
func FragmentOf(template string) (string, bool) { return "", false }
