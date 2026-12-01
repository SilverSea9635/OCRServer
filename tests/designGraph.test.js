import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPlan,
  validateGraph,
  validateCandidate,
  publicManifest,
} from '../services/designGraph.js';

const node = (id, type, props = {}) => ({ id, type, label: id, props });
const edge = (id, type, source, target, sourcePort = 'items') => ({
  id,
  type,
  source,
  sourcePort,
  target,
  targetPort: 'in',
});
function graph() {
  return {
    schemaVersion: 1,
    nodes: [
      node('main', 'page'),
      node('file', 'upload'),
      node('submit', 'button'),
      node('rule', 'rule', { fieldId: 'file' }),
      node('hint', 'feedback'),
      node('success', 'page'),
      node('ref', 'reference', { text: 'private source' }),
    ],
    edges: [
      edge('c1', 'contains', 'main', 'file'),
      edge('c2', 'contains', 'main', 'submit'),
      edge('c3', 'contains', 'main', 'hint'),
      edge('ref1', 'reference', 'ref', 'main'),
      edge('e1', 'interaction', 'submit', 'rule', 'click'),
      edge('e2', 'interaction', 'rule', 'hint', 'invalid'),
      edge('e3', 'interaction', 'rule', 'success', 'valid'),
    ],
  };
}
function manifest(g) {
  const fixtures = ['invalid', 'valid'].map((port) => {
    const final = port === 'valid' ? 'success' : 'hint',
      endPort = port === 'valid' ? 'enter' : 'show';
    return {
      triggerNodeId: 'submit',
      values: { file: port === 'valid' ? 'file' : '' },
      resultNodeId: final,
      path: [
        { nodeId: 'submit', port: 'click' },
        { nodeId: 'rule', port },
        { nodeId: final, port: endPort },
      ],
    };
  });
  return {
    schemaVersion: 1,
    entryNodeId: 'main',
    graph: g,
    bindings: g.nodes.map((n) => ({ bindingId: n.id, nodeId: n.id })),
    artifacts: Object.fromEntries(g.nodes.map((n) => [n.id, JSON.stringify(n)])),
    fixtures,
  };
}
test('局部生成保留其他草稿编辑及入口顺序', () => {
  const original = manifest(graph()),
    edited = structuredClone(original.graph);
  edited.nodes.find((n) => n.id === 'hint').label = '新提示';
  edited.nodes.find((n) => n.id === 'success').label = '未采用的页面';
  const p = buildPlan(edited, original, ['hint']);
  assert.deepEqual(p.writeNodeIds, ['hint']);
  assert.equal(p.graph.nodes.find((n) => n.id === 'success').label, 'success');
  assert.equal(p.graph.nodes.find((n) => n.id === 'hint').label, '新提示');
  const candidate = manifest(p.graph);
  validateCandidate(p, original, candidate);
  candidate.artifacts.success = '越界产物';
  assert.throws(() => validateCandidate(p, original, candidate), /范围外/);
});
test('包含成环和悬空连线拒绝，参考变化包括目标节点', () => {
  const g = graph(),
    base = manifest(g),
    edited = structuredClone(g);
  edited.edges.find((e) => e.id === 'ref1').target = 'success';
  assert.deepEqual(
    new Set(buildPlan(edited, base, ['ref']).writeNodeIds),
    new Set(['ref', 'main', 'success']),
  );
  g.edges.push(edge('loop', 'contains', 'submit', 'main'));
  assert.throws(() => validateGraph(g), /循环/);
});
test('多目标、多父容器、自定义端口和未接完的图都可生成', () => {
  const g = graph();
  g.edges.push(
    edge('second-parent', 'contains', 'success', 'file'),
    edge('another-target', 'interaction', 'submit', 'hint', 'click'),
    edge('different-ports', 'interaction', 'file', 'hint', '自定义'),
  );
  g.edges = g.edges.filter(e => e.id !== 'no');
  delete g.nodes.find(n => n.id === 'rule').props.fieldId;
  const plan = buildPlan(g, null, []);
  const candidate = manifest(g);
  candidate.fixtures = [];
  assert.deepEqual(validateCandidate(plan, null, candidate).graph, g);
  g.edges.push(edge('cross-type-loop', 'reference', 'hint', 'main'));
  assert.throws(() => validateGraph(g), /循环/);
});

test('发布投影保留样式、移除参考与指令，基线样式不可越权修改', () => {
  const m = manifest(graph());
  m.presentation = { success: { color: '#bb1133' } };
  m.graph.nodes[0].props.instruction = 'private instruction';
  const published = publicManifest(m);
  assert.equal(JSON.stringify(published).includes('private'), false);
  assert.deepEqual(published.presentation, m.presentation);
  const edited = structuredClone(m);
  edited.presentation.success.color = '#ffffff';
  assert.throws(() => validateCandidate(buildPlan(m.graph, m, ['hint']), m, edited), /范围外样式/);
});
test('整图生成和首次生成精确保留用户声明的顺序', () => {
  const base = manifest(graph()),
    draft = structuredClone(base.graph);
  draft.nodes.reverse();
  draft.edges.reverse();
  assert.deepEqual(buildPlan(draft, base, []).graph, draft);
  assert.deepEqual(buildPlan(draft, null, ['main']).graph, draft);
});

test('局部重排包含边，保留其他容器的基线顺序、未生成的属性和编辑', () => {
  const initial = graph();
  initial.nodes.push(node('foot', 'text'), node('credit', 'text'));
  initial.edges.push(
    edge('s1', 'contains', 'success', 'foot'),
    edge('s2', 'contains', 'success', 'credit'),
  );
  const base = manifest(initial),
    draft = structuredClone(initial);
  const order = ['s2', 'c3', 's1', 'c1', 'c2'];
  draft.edges = [
    ...order.map((id) => draft.edges.find((e) => e.id === id)),
    ...draft.edges.filter((e) => !order.includes(e.id)),
  ];
  draft.nodes.find((n) => n.id === 'credit').label = '未采用';
  draft.nodes.push(node('unpublished', 'text'));
  const candidate = buildPlan(draft, base, ['hint']).graph;
  const children = (parent) =>
    candidate.edges
      .filter((e) => e.type === 'contains' && e.source === parent)
      .map((e) => e.target);
  assert.deepEqual(children('main'), ['hint', 'file', 'submit']);
  assert.deepEqual(children('success'), ['foot', 'credit']);
  assert.equal(candidate.nodes.find((n) => n.id === 'credit').label, 'credit');
  assert.equal(
    candidate.nodes.some((n) => n.id === 'unpublished'),
    false,
  );
});

test('部分节点重排保留未选中节点之间的基线次序', () => {
  const base = manifest(graph()),
    draft = structuredClone(base.graph);
  const original = draft.nodes[0];
  draft.nodes = draft.nodes.slice(1).reverse().concat(original);
  const result = buildPlan(draft, base, ['main']).graph.nodes;
  assert.deepEqual(
    result.map((n) => n.id),
    [...base.graph.nodes.slice(1).map((n) => n.id), 'main'],
  );
});

test('新增输入字段可由规则与反馈的属性隐式引用，保留原有的其他草稿编辑', () => {
  for (const [owner, property, value] of [
    ['rule', 'fieldId', 'another'],
    ['hint', 'placement', 'after:another'],
  ]) {
    const base = manifest(graph()),
      draft = structuredClone(base.graph);
    draft.nodes.push(node('another', 'input'));
    draft.edges.push(edge('c4', 'contains', 'main', 'another'));
    draft.nodes.find((n) => n.id === owner).props[property] = value;
    draft.nodes.find((n) => n.id === 'success').label = '其他草稿编辑';
    const plan = buildPlan(draft, base, [owner]);
    assert.deepEqual(new Set(plan.writeNodeIds), new Set([owner, 'another']));
    assert.ok(plan.graph.nodes.some((n) => n.id === 'another'));
    assert.ok(plan.graph.edges.some((e) => e.id === 'c4'));
    assert.equal(plan.graph.nodes.find((n) => n.id === 'success').label, 'success');
  }
});

test('删除字段可单独生成，更新了检查目标时保留相应依赖', () => {
  const base = manifest(graph()),
    draft = structuredClone(base.graph);
  draft.nodes = draft.nodes.filter((n) => n.id !== 'file');
  draft.edges = draft.edges.filter((e) => e.target !== 'file');
  assert.deepEqual(buildPlan(draft, base, ['file']).writeNodeIds, ['file']);
  draft.nodes.push(node('alternative', 'upload'));
  draft.edges.push(edge('ca', 'contains', 'main', 'alternative'));
  draft.nodes.find((n) => n.id === 'rule').props.fieldId = 'alternative';
  assert.deepEqual(
    new Set(buildPlan(draft, base, ['file']).writeNodeIds),
    new Set(['file', 'alternative', 'rule']),
  );
});
