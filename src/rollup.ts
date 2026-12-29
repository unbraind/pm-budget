import { assembleWorkspaceRelationshipGraph, hierarchyAncestors, hierarchyDescendants } from '@unbrained/pm-cli/sdk/graph';
import type { ItemMetadata } from '@unbrained/pm-cli/sdk/runtime';
import { reject } from './errors.ts';

/** Use the host relationship ontology for scalar and structured parent edges. */
export function graphFor(items: readonly ItemMetadata[]) {
  return assembleWorkspaceRelationshipGraph(items).graph;
}

/** Return a complete bounded walk or refuse to aggregate incomplete data. */
export function relatives(graph: ReturnType<typeof graphFor>, id: string, direction: 'up' | 'down', limit = 10_000): string[] {
  const walk = direction === 'up' ? hierarchyAncestors : hierarchyDescendants;
  const result = walk(graph, id, { limit, maxDepth: limit });
  if (result.meta.truncated) reject('corpus_incomplete', 'The hierarchy exceeds the supported traversal bounds', 'Scope the tracker to a smaller project');
  return result.value;
}
