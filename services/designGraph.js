import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export class DesignError extends Error {
  constructor(statusCode, message, code = 'invalid_design', details) {
    super(message);
    Object.assign(this, { statusCode, code, details });
  }
}
export const emptyGraph = () => ({ schemaVersion: 1, nodes: [], edges: [] });
const types = new Set(
  'page form input upload button rule feedback text action reference'.split(' '),
);
const relations = new Set(['contains', 'reference', 'interaction']);
const idPattern = /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,95}$/;
const reserved = new Set([
  '__proto__',
  'prototype',
  'constructor',
  'toString',
  'valueOf',
  'hasOwnProperty',
]);
export const isId = (value) =>
  typeof value === 'string' && idPattern.test(value) && !reserved.has(value);
const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
function assert(condition, message) {
  if (!condition) throw new DesignError(422, message);
}
function validateJSON(value, depth = 0) {
  assert(depth < 12, '属性嵌套过深');
  if (Array.isArray(value)) value.forEach((item) => validateJSON(item, depth + 1));
  else if (plain(value))
    for (const [key, item] of Object.entries(value)) {
      assert(!reserved.has(key), '属性名无效');
      validateJSON(item, depth + 1);
    }
}
function acyclic(edges) {
  const adjacency = new Map();
  for (const e of edges) adjacency.set(e.source, [...(adjacency.get(e.source) || []), e.target]);
  const active = new Set(),
    done = new Set();
  function visit(n) {
    assert(!active.has(n), '连线不能形成循环');
    if (done.has(n)) return;
    active.add(n);
    for (const t of adjacency.get(n) || []) visit(t);
    active.delete(n);
    done.add(n);
  }
  for (const n of adjacency.keys()) visit(n);
}
export function validateGraph(graph) {
  assert(
    graph?.schemaVersion === 1 && Array.isArray(graph.nodes) && Array.isArray(graph.edges),
    '设计格式无效',
  );
  assert(
    graph.nodes.length <= 200 &&
      graph.edges.length <= 600 &&
      Buffer.byteLength(JSON.stringify(graph)) <= 512000,
    '设计超出大小限制',
  );
  const ids = new Set(),
    edgeIds = new Set();
  for (const n of graph.nodes) {
    assert(n && isId(n.id) && !ids.has(n.id) && types.has(n.type), '节点标识或类型无效');
    assert(
      typeof n.label === 'string' && n.label.length <= 240 && plain(n.props),
      '节点名称或属性无效',
    );
    validateJSON(n.props);
    ids.add(n.id);
  }
  for (const e of graph.edges) {
    assert(e && isId(e.id) && !edgeIds.has(e.id) && relations.has(e.type), '连线标识或类型无效');
    assert(
      ids.has(e.source) &&
        ids.has(e.target) &&
        typeof e.sourcePort === 'string' &&
        typeof e.targetPort === 'string' &&
        e.sourcePort.length <= 96 &&
        e.targetPort.length <= 96,
      '连线端点无效',
    );
    edgeIds.add(e.id);
  }
  acyclic(graph.edges);
  return graph;
}
export function validateLayout(layout, graph) {
  const ids = new Set(graph.nodes.map((n) => n.id));
  assert(plain(layout) && Object.keys(layout).length <= 200, '画布布局无效');
  for (const [id, point] of Object.entries(layout)) {
    assert(
      ids.has(id) && point && Number.isFinite(point.x) && Number.isFinite(point.y),
      '节点坐标无效',
    );
  }
  return layout;
}
const mapById = (items) => new Map(items.map((item) => [item.id, item]));
const changed = (a, b) => !isDeepStrictEqual(a, b);
function idsForField(value) {
  return Array.isArray(value) ? value.filter((v) => typeof v === 'string') : [];
}

// 沿基线保留未获准项的相对次序。把草稿中的获准项按次序插入，
// 用它前面的保留项数量决定位置；尚未采用的删除仍按基线的位置计数。
function mergeOrder(base, draft, writableIds) {
  const preserved = base.filter((item) => !writableIds.has(item.id));
  const positions = (items) => new Map(items.map((item, index) => [item.id, index]));
  const before = positions(base);
  const after = positions(draft);
  const result = [];
  let cursor = 0;
  for (const item of draft) {
    if (!writableIds.has(item.id)) continue;
    const preceding = preserved.filter((other) =>
      after.has(other.id)
        ? after.get(other.id) < after.get(item.id)
        : before.has(item.id) && before.get(other.id) < before.get(item.id),
    ).length;
    while (cursor < preceding) result.push(preserved[cursor++]);
    result.push(item);
  }
  return [...result, ...preserved.slice(cursor)];
}

function containmentGroups(edges) {
  const groups = new Map();
  for (const edge of edges.filter((e) => e.type === 'contains')) {
    if (!groups.has(edge.source)) groups.set(edge.source, []);
    groups.get(edge.source).push(edge);
  }
  return groups;
}

function containmentGroupsByChild(edges) {
  const groups = new Map();
  for (const edge of edges) {
    if (edge.type !== 'contains') continue;
    if (!groups.has(edge.target)) groups.set(edge.target, new Set());
    groups.get(edge.target).add(edge.source);
  }
  return groups;
}

function composeGraph(base, draft, write) {
  const edgeIds = new Set(
    [...base.edges, ...draft.edges]
      .filter((e) => write.has(e.source) || write.has(e.target))
      .map((e) => e.id),
  );
  const nodes = mergeOrder(base.nodes, draft.nodes, write);
  const edges = mergeOrder(base.edges, draft.edges, edgeIds);
  // 不同容器的连线可交错出现在数组中，但它们不应改变彼此的控件顺序。
  const originalGroups = containmentGroups(base.edges);
  const draftGroups = containmentGroups(draft.edges);
  const ordered = new Map();
  for (const parentId of containmentGroups(edges).keys()) {
    const items = mergeOrder(
      originalGroups.get(parentId) ?? [],
      draftGroups.get(parentId) ?? [],
      edgeIds,
    );
    ordered.set(parentId, items.values());
  }
  return {
    schemaVersion: 1,
    nodes,
    edges: edges.map((e) => (e.type === 'contains' ? ordered.get(e.source).next().value : e)),
  };
}

function fieldReference(node) {
  if (node?.type === 'rule' && typeof node.props.fieldId === 'string') return node.props.fieldId;
  const placement = node?.props.placement;
  if (node?.type === 'feedback' && typeof placement === 'string' && placement.startsWith('after:'))
    return placement.slice(6);
}

function fieldIsAvailable(node) {
  return node?.type === 'input' || node?.type === 'upload';
}

export function buildPlan(draft, baseManifest, targets) {
  validateGraph(draft);
  const base = baseManifest?.graph || emptyGraph();
  const nextNodes = mapById(draft.nodes),
    oldNodes = mapById(base.nodes);
  const allIds = new Set([...oldNodes.keys(), ...nextNodes.keys()]);
  assert(Array.isArray(targets) && targets.every((id) => allIds.has(id)), '目标节点不存在');
  const write = new Set(),
    verify = new Set(),
    reasons = new Map();
  function add(id, reason) {
    if (write.has(id)) return;
    write.add(id);
    reasons.set(id, reason);
  }
  if (!baseManifest || !targets.length)
    for (const id of allIds) add(id, !baseManifest ? '首次生成' : '整图生成');
  else for (const id of targets) add(id, '所选节点');
  const nextEdges = mapById(draft.edges),
    oldEdges = mapById(base.edges);
  const previousParents = containmentGroupsByChild(base.edges);
  const nextParents = containmentGroupsByChild(draft.edges);
  // 保留未选中节点的基线属性，只有真正需要连带写入时才扩大范围。
  for (const id of write) {
    const current = nextNodes.get(id),
      old = oldNodes.get(id);
    const referenced = fieldReference(current);
    if (fieldIsAvailable(nextNodes.get(referenced))) {
      verify.add(referenced);
      if (
        !fieldIsAvailable(oldNodes.get(referenced)) ||
        changed(previousParents.get(referenced), nextParents.get(referenced))
      ) add(referenced, '使用新增或移动的字段');
    }
    if (fieldIsAvailable(old) && !fieldIsAvailable(current)) {
      for (const dependent of base.nodes.filter((n) => fieldReference(n) === id)) {
        verify.add(dependent.id);
        if (fieldReference(nextNodes.get(dependent.id)) !== id)
          add(dependent.id, '关联的字段发生变化');
      }
    }
    for (const e of [...base.edges, ...draft.edges]) {
      if (e.source !== id && e.target !== id) continue;
      const other = e.source === id ? e.target : e.source;
      verify.add(other);
      if (
        changed(oldEdges.get(e.id), nextEdges.get(e.id)) &&
        (!nextNodes.has(other) || !oldNodes.has(other))
      )
        add(other, '连接的节点新增或删除');
      if (
        e.type === 'reference' &&
        e.source === id &&
        (changed(current, old) || changed(oldEdges.get(e.id), nextEdges.get(e.id)))
      )
        add(e.target, '使用了变更的参考或生成依赖');
    }
    if (current && old && changed(current.props?.outputs, old.props?.outputs)) {
      for (const e of draft.edges.filter((e) => e.type === 'interaction' && e.source === id))
        add(e.target, '订阅的端口定义发生变化');
    }
    const writes = new Set([
      ...idsForField(current?.props?.writes),
      ...idsForField(old?.props?.writes),
    ]);
    for (const n of [...base.nodes, ...draft.nodes]) {
      if (fieldReference(n) === id || idsForField(n.props.reads).some((field) => writes.has(field)))
        verify.add(n.id);
    }
  }
  const graph = write.size === allIds.size ? draft : composeGraph(base, draft, write);
  validateGraph(graph);
  return {
    graph,
    writeNodeIds: [...write],
    reuseNodeIds: graph.nodes.filter((n) => !write.has(n.id)).map((n) => n.id),
    verifyNodeIds: [...new Set([...write, ...verify])].filter((id) => nextNodes.has(id)),
    reasons: [...reasons].map(([nodeId, reason]) => ({ nodeId, reason })),
  };
}

export function validateCandidate(plan, base, candidate) {
  assert(
    candidate?.schemaVersion === 1 && !changed(candidate.graph, plan.graph),
    '生成服务修改了冻结的设计或允许范围',
  );
  const ids = new Set(plan.graph.nodes.map((n) => n.id));
  assert(
    (candidate.entryNodeId === null || ids.has(candidate.entryNodeId)) &&
      plain(candidate.artifacts) &&
      Array.isArray(candidate.bindings),
    '生成结果缺少入口或片段',
  );
  assert(
    Object.keys(candidate.artifacts).length === ids.size &&
      [...ids].every(
        (id) =>
          Object.hasOwn(candidate.artifacts, id) && typeof candidate.artifacts[id] === 'string',
      ),
    '片段与设计节点不匹配',
  );
  const bound = new Set(),
    allowed = new Set(plan.writeNodeIds);
  for (const b of candidate.bindings) {
    assert(b && isId(b.bindingId) && !bound.has(b.bindingId) && ids.has(b.nodeId), '交互绑定无效');
    bound.add(b.bindingId);
  }
  const presentation = candidate.presentation ?? {};
  assert(plain(presentation), '样式表无效');
  for (const [id, style] of Object.entries(presentation)) {
    assert(ids.has(id) && plain(style), '样式目标无效');
    for (const [key, value] of Object.entries(style)) {
      const valid = ['text', 'label', 'placeholder'].includes(key)
        ? typeof value === 'string' && value.length <= 8000
        : ['color', 'backgroundColor'].includes(key)
          ? /^#[a-f0-9]{6}$/i.test(value)
          : ['spacing', 'gap'].includes(key)
            ? Number.isInteger(value) && value >= 0 && value <= 64
            : key === 'align' && ['left', 'center', 'right'].includes(value);
      assert(valid, '样式属性无效');
    }
  }
  if (base) {
    for (const id of plan.reuseNodeIds)
      assert(!changed(base.presentation?.[id], presentation[id]), '生成结果修改了范围外样式 ' + id);
    for (const id of plan.reuseNodeIds)
      assert(base.artifacts[id] === candidate.artifacts[id], '生成结果修改了范围外片段 ' + id);
    const fixed = (manifest) =>
      manifest.bindings
        .filter((b) => !allowed.has(b.nodeId))
        .slice()
        .sort((a, b) => a.bindingId.localeCompare(b.bindingId));
    assert(!changed(fixed(base), fixed(candidate)), '生成结果修改了范围外绑定');
  }
  return candidate;
}

export function publicManifest(manifest) {
  // 只发布运行时明确定义的展示/行为属性，不发布参考、提示词、附件标识或上下文。
  const publicProps = new Set([
    'text',
    'title',
    'label',
    'placeholder',
    'inputType',
    'color',
    'background',
    'backgroundColor',
    'accentColor',
    'fieldId',
    'required',
    'message',
    'value',
    'layout',
    'align',
    'position',
    'placement',
    'targetId',
    'heading',
    'description',
    'style',
    'initialValue',
    'action',
    'effect',
    'stateKey',
    'slot',
    'variant',
    'disabled',
    'fontSize',
    'gap',
    'spacing',
    'padding',
    'borderRadius',
    'entry',
  ]);
  const nodes = manifest.graph.nodes
    .filter((n) => n.type !== 'reference')
    .map((n) => ({
      id: n.id,
      type: n.type,
      label: n.label,
      props: Object.fromEntries(
        Object.entries(n.props).filter(
          ([k, v]) => publicProps.has(k) && ['boolean', 'number', 'string'].includes(typeof v),
        ),
      ),
    }));
  const ids = new Set(nodes.map((n) => n.id));
  const edges = manifest.graph.edges
    .filter((e) => e.type !== 'reference' && ids.has(e.source) && ids.has(e.target))
    .map(({ id, type, source, target, sourcePort, targetPort }) => ({
      id,
      type,
      source,
      target,
      sourcePort,
      targetPort,
    }));
  const presentation = Object.fromEntries(
    Object.entries(manifest.presentation ?? {}).filter(([id]) => ids.has(id)),
  );
  return {
    schemaVersion: 1,
    entryNodeId: ids.has(manifest.entryNodeId) ? manifest.entryNodeId : null,
    graph: { schemaVersion: 1, nodes, edges },
    presentation,
    bindings: manifest.bindings
      .filter((b) => ids.has(b.nodeId))
      .map(({ bindingId, nodeId }) => ({ bindingId, nodeId })),
    artifacts: Object.fromEntries(
      nodes.map((n) => [
        n.id,
        createHash('sha256')
          .update(JSON.stringify({ node: n, style: presentation[n.id] }))
          .digest('hex'),
      ]),
    ),
    fixtures: [],
  };
}
