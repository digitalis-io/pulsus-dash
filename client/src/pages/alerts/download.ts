/** Saves a file, or YAML from its text, as `name` through a Blob's object URL, revoked after the click. */
export function download(what: string | Blob, name: string): void {
  const url = URL.createObjectURL(
    typeof what === 'string' ? new Blob([what], { type: 'application/yaml' }) : what,
  );
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
  } finally {
    URL.revokeObjectURL(url);
  }
}
