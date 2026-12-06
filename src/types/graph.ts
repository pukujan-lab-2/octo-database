/** Shared graph types (Slice 10 / Slice M2 ArcadeDB graph machinery). */

export type GraphLanguage = 'cypher' | 'sql' | 'gremlin';

export interface GraphProjectionRow {
  workspaceId: string;
  schemaVersion: string;
  sourceWatermark: string;
  entityCount: number;
  claimCount: number;
  evidenceCount: number;
  relationCount: number;
  status: 'projected' | 'failed';
  lastError: string | null;
  updatedAt: string;
}

/** The projection bookkeeping a run records: its watermark and counts, or a failure. */
export interface GraphProjectionRecord {
  workspaceId: string;
  schemaVersion: string;
  sourceWatermark: string;
  entityCount: number;
  claimCount: number;
  evidenceCount: number;
  relationCount: number;
  status: 'projected' | 'failed';
  lastError: string | null;
}

/** Catalog row in octo.workspace_graph_namespaces (passwords are AES-256-GCM encrypted). */
export interface GraphNamespaceRecord {
  workspaceId: string;
  namespace: string;
  dbName: string;
  roUser: string;
  roPasswordEnc: string;
  rwUser: string;
  rwPasswordEnc: string;
  createdAt: string;
}

/** Public-safe summary of a provisioned namespace (no credentials or internal DB names). */
export interface GraphNamespaceSummary {
  namespace: string;
  createdAt: string;
}

/** Persistence port injected into GraphClient by the composition root (keeps src/graph free of src/server). */
export interface GraphNamespaceStore {
  getNamespace(workspaceId: string, namespace: string): Promise<GraphNamespaceRecord | null>;
  listNamespaces(workspaceId: string): Promise<GraphNamespaceRecord[]>;
  upsertNamespace(row: Omit<GraphNamespaceRecord, 'createdAt'>): Promise<GraphNamespaceRecord>;
  deleteNamespace(workspaceId: string, namespace: string): Promise<void>;
}

export interface GraphUpsertNode {
  type: string;
  key: string;
  properties?: Record<string, unknown>;
}

export interface GraphUpsertEdge {
  type: string;
  fromType: string;
  fromKey: string;
  toType: string;
  toKey: string;
  key?: string;
  properties?: Record<string, unknown>;
}

export interface GraphUpsertResult {
  namespace: string;
  nodesUpserted: number;
  edgesUpserted: number;
  vertexTypes: string[];
  edgeTypes: string[];
}

export interface GraphSchemaProperty {
  name: string;
  type: string;
}

export interface GraphSchemaType {
  name: string;
  records: number;
  properties: GraphSchemaProperty[];
}

export interface GraphSchemaIndex {
  name: string;
  typeName: string;
  properties: string[];
  unique: boolean;
  indexType: string;
}

export interface GraphSchemaResult {
  namespace: string;
  provisioned: boolean;
  vertexTypes: GraphSchemaType[];
  edgeTypes: GraphSchemaType[];
  indexes: GraphSchemaIndex[];
}
