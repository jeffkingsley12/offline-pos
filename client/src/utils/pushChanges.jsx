// pushChanges.jsx
// Deterministic DAG-based sync executor
// Guarantees: zero invalid operations, causal ordering, no retries

/**
 * Normalize operations (remove ambiguity like "upsert").
 * FIX: Use explicit null-coalescing so that missing and zero are both
 * treated as "not yet on the server".
 */
function normalizeOps(pending) {
  return pending.map(op => {
    if (op.op === 'upsert') {
      return {
        ...op,
        op: (op.base_version == null || op.base_version === 0) ? 'create' : 'update',
      };
    }
    return op;
  });
}

/**
 * Build dependency graph.
 * FIX: dep keys are `entity:id` strings. Store the raw id alongside the key
 * so resolvers don't need to re-parse it.
 */
function buildGraph(ops) {
  const graph = new Map();

  for (const op of ops) {
    graph.set(op.local_id, {
      op,
      deps: new Map(),   // depKey → { entity, id }
      resolvedDeps: new Set(),
    });
  }

  for (const node of graph.values()) {
    const { op } = node;
    if (op.entity === 'sale') {
      for (const item of op.data?.items ?? []) {
        if (item.product_id) {
          const key = `product:${item.product_id}`;
          node.deps.set(key, { entity: 'product', id: item.product_id });
        }
      }
    }
    if (op.entity === 'inventory_transaction' && op.data?.product_id) {
      const key = `product:${op.data.product_id}`;
      node.deps.set(key, { entity: 'product', id: op.data.product_id });
    }
  }
  return graph;
}

/**
 * Resolve dependencies using the ID-mapping store and the pending store.
 * FIX: Use correct API methods: idMappingStore.get(), getByServerId(),
 * and pendingChangesStore.getByEntity().
 */
async function resolveDependencies(graph, idMappingStore, pendingStore, entityStores = {}) {
  const missingCreates = [];
  const scheduledCreates = new Set();

  for (const [nodeId, node] of graph) {
    for (const [depKey, { entity, id }] of node.deps) {
      let mapping = await idMappingStore.get(id);
      if (!mapping) {
        mapping = await idMappingStore.getByServerId(id);
      }

      if (mapping) {
        node.resolvedDeps.add(`${entity}:${mapping.server_id}`);
        continue;
      }

      const pendingRecord = await pendingStore.getByEntity(entity, id);
      if (pendingRecord) {
        node.resolvedDeps.add(`PENDING_CREATE:${entity}:${id}`);
        continue;
      }

      const localRecord = await fetchLocalEntity(entity, id, entityStores);
      if (localRecord) {
        node.resolvedDeps.add(`PENDING_CREATE:${entity}:${id}`);
        if (!scheduledCreates.has(`${entity}:${id}`)) {
          scheduledCreates.add(`${entity}:${id}`);
          missingCreates.push({ entity, id, data: localRecord });
        }
        continue;
      }

      throw new Error(
        `Unresolvable dependency: ${entity}:${id} (needed by node ${nodeId})`
      );
    }
  }
  return missingCreates;
}

/**
 * Helper: fetch the raw entity from its canonical IDB store.
 */
async function fetchLocalEntity(entity, id, storeMap = {}) {
  const store = storeMap[entity];
  if (!store) return null;
  return store.getById(id);
}

/**
 * Inject synthetic CREATE operations for entities that were found locally
 * but are not in the pending queue.
 */
function injectCreates(graph, missingCreates) {
  for (const item of missingCreates) {
    const opId = `create_${item.entity}_${item.id}`;
    if (graph.has(opId)) continue;
    graph.set(opId, {
      op: {
        local_id: opId,
        entity: item.entity,
        op: 'create',
        data: item.data,
        base_version: 0,
        _injected: true,
      },
      deps: new Map(),
      resolvedDeps: new Set(),
    });
  }
}

/**
 * Topological sort (DFS, deterministic).
 * FIX: Handle PENDING_CREATE entries robustly and throw on missing nodes.
 */
function topoSort(graph) {
  const visited = new Set();
  const visiting = new Set();
  const result = [];

  function visit(nodeId) {
    if (visited.has(nodeId)) return;
    if (visiting.has(nodeId)) {
      throw new Error(`Cycle detected in dependency graph at node: ${nodeId}`);
    }
    visiting.add(nodeId);

    const node = graph.get(nodeId);
    if (!node) {
      throw new Error(
        `topoSort: referenced node "${nodeId}" does not exist in graph`
      );
    }

    for (const dep of node.resolvedDeps) {
      if (dep.startsWith('PENDING_CREATE:')) {
        const withoutPrefix = dep.slice('PENDING_CREATE:'.length);
        const colonIdx = withoutPrefix.indexOf(':');
        const entity = withoutPrefix.slice(0, colonIdx);
        const id = withoutPrefix.slice(colonIdx + 1);
        const createNodeId = `create_${entity}_${id}`;

        if (!graph.has(createNodeId)) {
          throw new Error(
            `topoSort: PENDING_CREATE dep "${dep}" has no corresponding ` +
            `injected graph node "${createNodeId}". injectCreates may have failed.`
          );
        }
        visit(createNodeId);
      }
    }

    visiting.delete(nodeId);
    visited.add(nodeId);
    result.push(node);
  }

  for (const nodeId of graph.keys()) {
    visit(nodeId);
  }
  return result;
}

/**
 * Replace local IDs with server IDs before sending an operation.
 */
async function resolveOpIds(op, idMappingStore) {
  if (op.entity === 'sale' && Array.isArray(op.data?.items)) {
    op.data.items = await Promise.all(
      op.data.items.map(async item => {
        const mapping =
          (await idMappingStore.get(item.product_id)) ??
          (await idMappingStore.getByServerId(item.product_id));
        if (!mapping) {
          throw new Error(
            `resolveOpIds: no mapping for product "${item.product_id}" ` +
            `(sale ${op.local_id}). Dependency resolution should have caught this.`
          );
        }
        return { ...item, product_id: mapping.server_id };
      })
    );
  }
  if (op.entity === 'inventory_transaction' && op.data?.product_id) {
    const mapping =
      (await idMappingStore.get(op.data.product_id)) ??
      (await idMappingStore.getByServerId(op.data.product_id));
    if (!mapping) {
      throw new Error(
        `resolveOpIds: no mapping for product "${op.data.product_id}" ` +
        `(inventory_transaction ${op.local_id}).`
      );
    }
    op.data.product_id = mapping.server_id;
  }
  return op;
}

/**
 * Execute the sorted plan against the server API.
 * FIX: Use correct idMappingStore methods: get() and set().
 */
async function executePlan(plan, api, idMappingStore) {
  const results = [];

  for (const node of plan) {
    const op = node.op;

    if (op.op === 'create') {
      const entityLocalId = op.data?.id ?? op.local_id;
      const existing = await idMappingStore.get(entityLocalId);
      if (existing) continue;
    }

    const resolvedOp = await resolveOpIds(
      JSON.parse(JSON.stringify(op)),
      idMappingStore
    );

    const res = await api.push(resolvedOp);

    if (!res || res.status !== 'ok') {
      throw new Error(
        `Sync failed for ${op.entity}:${op.local_id} → ${res?.error ?? 'unknown error'}`
      );
    }

    if (op.op === 'create') {
      const entityLocalId = op.data?.id ?? op.local_id;
      await idMappingStore.set(entityLocalId, res.server_id, op.entity);
    }

    results.push({
      local_id: op.local_id,
      server_id: res.server_id ?? null,
      entity: op.entity,
      _injected: op._injected ?? false,
    });
  }
  return results;
}

/**
 * Main entry point.
 */
export async function pushChanges({
  pendingStore,
  idMappingStore,
  api,
  entityStores = {},
}) {
  const pending = await pendingStore.getAll();
  if (!pending.length) {
    return { pushed: 0 };
  }

  const normalized = normalizeOps(pending);
  const graph = buildGraph(normalized);

  const missingCreates = await resolveDependencies(
    graph,
    idMappingStore,
    pendingStore,
    entityStores
  );

  injectCreates(graph, missingCreates);
  const plan = topoSort(graph);
  const results = await executePlan(plan, api, idMappingStore);

  const realLocalIds = results
    .filter(r => !r._injected)
    .map(r => r.local_id);
  await Promise.all(realLocalIds.map(id => pendingStore.remove(id)));

  return {
    pushed: realLocalIds.length,
    injected: results.filter(r => r._injected).length,
  };
}

export { fetchLocalEntity };