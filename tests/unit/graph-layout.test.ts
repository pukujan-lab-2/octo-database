import { describe, expect, it } from 'vitest';
import {
  colorForVertexType,
  extractVisualGraphFromRows,
} from '../../frontend/src/lib/graph-layout';

describe('GraphView visual layout & extraction', () => {
  it('extracts deduplicated nodes and directed edges from ArcadeDB Cypher rows and lays them out within bounds', () => {
    const graph = extractVisualGraphFromRows([
      {
        a: { '@rid': '#1:0', '@type': 'Supplier', name: 'Shenzhen Cell Plant' },
        rel: 'SHIPS_TO',
        b: { '@rid': '#2:0', '@type': 'Port', name: 'Rotterdam Hub' },
      },
      {
        a: { '@rid': '#2:0', '@type': 'Port', name: 'Rotterdam Hub' },
        rel: 'DELIVERS_TO',
        b: { '@rid': '#3:0', '@type': 'Market', name: 'Germany EU' },
      },
      // Duplicate edge must be deduplicated cleanly
      {
        a: { '@rid': '#1:0', '@type': 'Supplier', name: 'Shenzhen Cell Plant' },
        rel: 'SHIPS_TO',
        b: { '@rid': '#2:0', '@type': 'Port', name: 'Rotterdam Hub' },
      },
    ]);

    expect(graph.nodes).toHaveLength(3);
    expect(graph.edges).toHaveLength(2);
    for (const node of graph.nodes) {
      expect(node.x).toBeGreaterThanOrEqual(50);
      expect(node.x).toBeLessThanOrEqual(870);
      expect(node.y).toBeGreaterThanOrEqual(50);
      expect(node.y).toBeLessThanOrEqual(490);
    }
    expect(colorForVertexType('Supplier')).toBe(colorForVertexType('Supplier'));
  });

  it('handles standalone vertex rows without edges cleanly', () => {
    const graph = extractVisualGraphFromRows([
      { n: { '@rid': '#10:1', '@type': 'Entity', name: 'Lithium Battery UL2271' } },
      { n: { '@rid': '#10:2', '@type': 'Policy', title: 'NYC Int. 1189-2026' } },
    ]);
    expect(graph.nodes).toHaveLength(2);
    expect(graph.edges).toHaveLength(0);
    expect(graph.nodes.map((n) => n.label).sort()).toEqual([
      'Lithium Battery UL2271',
      'NYC Int. 1189-2026',
    ]);
  });
});
