export class DagError extends Error {}

/**
 * Validates a dependency graph. `nodes` maps id → deps. Throws on missing deps
 * or cycles. Returns a deterministic topological order (input order as tie-break).
 */
export function topoSort(nodes: ReadonlyMap<string, readonly string[]>): string[] {
  for (const [id, deps] of nodes) {
    for (const d of deps) {
      if (!nodes.has(d)) throw new DagError(`task ${id} depends on unknown task ${d}`);
      if (d === id) throw new DagError(`task ${id} depends on itself`);
    }
  }
  const order: string[] = [];
  const mark = new Map<string, 'visiting' | 'done'>();
  const visit = (id: string, path: string[]): void => {
    const m = mark.get(id);
    if (m === 'done') return;
    if (m === 'visiting') throw new DagError(`dependency cycle: ${[...path, id].join(' → ')}`);
    mark.set(id, 'visiting');
    for (const d of nodes.get(id) ?? []) visit(d, [...path, id]);
    mark.set(id, 'done');
    order.push(id);
  };
  for (const id of nodes.keys()) visit(id, []);
  return order;
}
