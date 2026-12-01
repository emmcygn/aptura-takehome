/** Merges what the modules define; throws if two of them define the same name. */
export function mergeUnique<T>(what: string, parts: readonly Record<string, T>[]): Map<string, T> {
  const merged = new Map<string, T>();
  for (const part of parts) {
    for (const [name, value] of Object.entries(part)) {
      if (merged.has(name)) throw new Error(`${what} "${name}" is defined twice`);
      merged.set(name, value);
    }
  }
  return merged;
}

/** `<entity>.<verb>`, as the database checks it. */
export const DOTTED_NAME = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;
