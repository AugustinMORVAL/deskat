// Transition graph over animations.json `transitions` (pure, no Pixi: used by scripts/brain.check.ts).

/** Shortest pose path [from, ..., to] by BFS over `transitions`, or null when unreachable. */
export function findPath(edges: (id: string) => readonly string[] | undefined, from: string, to: string): string[] | null {
  if (from === to) return [from];
  const prev = new Map<string, string>([[from, from]]);
  const queue = [from];
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i]!;
    for (const next of edges(id) ?? []) {
      if (prev.has(next) || !edges(next)) continue;
      prev.set(next, id);
      if (next === to) {
        const path = [to];
        while (path[0] !== from) path.unshift(prev.get(path[0]!)!);
        return path;
      }
      queue.push(next);
    }
  }
  return null;
}
