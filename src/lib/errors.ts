// What a failed call said, without the "Error: " a wrapper may add.

export function errorText(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.replace(/^Error:\s*/, '') || 'Something went wrong';
}
