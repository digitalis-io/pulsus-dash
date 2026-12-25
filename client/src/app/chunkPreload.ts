/** Stub (#769): imports the chunk and requests nothing before it. */
export function preloadChunk<T>(load: () => Promise<T>, deps: readonly string[] = []): Promise<T> {
  void deps;
  return load();
}
