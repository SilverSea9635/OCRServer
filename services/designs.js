import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { pool, AGENT_SERVICE_URL } from '../config.js';
import { agentHeaders } from './agent_sessions.js';
import { getWorkById } from './works.js';
import { describeImageWithMiMo } from './chat.js';
import { ModelProfileError, resolveModelProfile } from './modelProfiles.js';
import {
  buildPlan,
  DesignError,
  emptyGraph,
  isId,
  publicManifest,
  validateCandidate,
  validateGraph,
  validateLayout,
} from './designGraph.js';

const json = (value) => (typeof value === 'string' ? JSON.parse(value) : value);
const stringify = JSON.stringify;
const active = new Map();
let sweeping = false;

function requireValue(condition, message, status = 400, code = 'invalid_request') {
  if (!condition) throw new DesignError(status, message, code);
}
async function transaction(action) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await action(conn);
    await conn.commit();
    return result;
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
}
async function one(db, sql, params) {
  const [[row]] = await db.execute(sql, params);
  return row;
}
async function project(db, id, userId, lock = false) {
  const row = await one(
    db,
    'SELECT * FROM design_projects WHERE id=? AND user_id=?' + (lock ? ' FOR UPDATE' : ''),
    [id, userId],
  );
  requireValue(row, '设计项目不存在', 404, 'not_found');
  return row;
}
async function planById(db, id, projectId) {
  requireValue(typeof id === 'string', '缺少生成计划');
  const row = await one(db, 'SELECT * FROM design_plans WHERE id=? AND project_id=?', [
    id,
    projectId,
  ]);
  requireValue(row, '生成计划不存在', 404, 'not_found');
  return row;
}
function findRun(db, id, projectId, lock) {
  return one(
    db,
    'SELECT * FROM design_runs WHERE id=? AND project_id=?' + (lock ? ' FOR UPDATE' : ''),
    [id, projectId],
  );
}
async function runById(db, id, projectId, lock = false) {
  const row = await findRun(db, id, projectId, lock);
  requireValue(row, '生成任务不存在', 404, 'not_found');
  return row;
}
function projectView(row, activeRunId = null) {
  return {
    projectId: row.id,
    title: row.title,
    draftRevision: row.draft_revision,
    currentVersionId: row.current_version_id,
    activeRunId,
    graph: json(row.graph_json),
    layout: json(row.layout_json),
  };
}
function runView(row) {
  return {
    runId: row.id,
    status: row.status,
    candidateVersionId: row.candidate_id,
    versionId: row.status === 'accepted' ? row.candidate_id : null,
    manifest: json(row.manifest_json),
    diagnostics: json(row.diagnostics_json) || [],
  };
}
async function emit(db, id, type, data = {}) {
  await db.execute('INSERT INTO design_run_events(run_id,event_type,event_json) VALUES(?,?,?)', [
    id,
    type,
    stringify(data),
  ]);
}
function checkRevision(row, draftRevision, baseVersionId = row.current_version_id) {
  if (row.draft_revision !== draftRevision || row.current_version_id !== baseVersionId)
    throw new DesignError(409, '设计或已采用版本已更新，请重新对照后重试', 'revision_conflict', {
      draftRevision: row.draft_revision,
      currentVersionId: row.current_version_id,
    });
}
async function pinImages(db, kind, ownerId, userId, graph) {
  const ids = [
    ...new Set(
      graph.nodes
        .filter((n) => n.type === 'reference' && n.props.attachmentId != null)
        .map((n) => n.props.attachmentId),
    ),
  ].sort();
  requireValue(ids.length <= 20, '最多关联 20 张参考图');
  for (const id of ids) {
    requireValue(typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id), '参考图 ID 无效');
    const row = await one(
      db,
      "SELECT id FROM image_attachments WHERE id=? AND user_id=? AND state='ready' FOR UPDATE",
      [id, userId],
    );
    requireValue(row, '参考图不存在或无权使用', 404, 'not_found');
  }
  await releaseImages(db, kind, ownerId);
  for (const id of ids)
    await db.execute(
      'INSERT INTO design_image_refs(owner_kind,owner_id,attachment_id) VALUES(?,?,?)',
      [kind, ownerId, id],
    );
}
function releaseImages(db, kind, id) {
  return db.execute('DELETE FROM design_image_refs WHERE owner_kind=? AND owner_id=?', [kind, id]);
}
export async function createProject(userId, input = {}) {
  let startingGraph = input.graph ?? emptyGraph(),
    sourceId = null,
    title = input.title;
  if (input.sourceWorkId != null) {
    requireValue(
      Number.isSafeInteger(input.sourceWorkId) && input.sourceWorkId > 0,
      '来源作品编号无效',
    );
    const source = await getWorkById(input.sourceWorkId, userId);
    requireValue(
      source?.kind === 'design' && source.manifest,
      '来源设计作品不存在或不可访问',
      404,
      'not_found',
    );
    const safe = publicManifest(source.manifest);
    startingGraph = {
      ...safe.graph,
      nodes: safe.graph.nodes.map((n) => ({
        ...n,
        props: { ...safe.presentation?.[n.id], ...n.props },
      })),
    };
    sourceId = source.id;
    title = title ?? source.title;
  }
  const graph = validateGraph(startingGraph),
    layout = validateLayout(input.layout ?? {}, graph),
    id = randomUUID();
  return transaction(async (db) => {
    await db.execute(
      'INSERT INTO design_projects(id,user_id,title,source_work_id,graph_json,layout_json) VALUES(?,?,?,?,?,?)',
      [id, userId, titleOf(title), sourceId, stringify(graph), stringify(layout)],
    );
    await pinImages(db, 'draft', id, userId, graph);
    return projectView(await project(db, id, userId));
  });
}
function titleOf(title) {
  requireValue(title == null || typeof title === 'string', '标题无效');
  return title?.trim().slice(0, 120) || '未命名设计';
}
export async function listProjects(userId) {
  const [rows] = await pool.execute(
    'SELECT id,title,draft_revision,current_version_id,updated_at FROM design_projects WHERE user_id=? ORDER BY updated_at DESC,id',
    [userId],
  );
  return {
    projects: rows.map((r) => ({
      projectId: r.id,
      title: r.title,
      draftRevision: r.draft_revision,
      currentVersionId: r.current_version_id,
      updatedAt: r.updated_at,
    })),
  };
}
async function getProjectView(db, row) {
  const running = await one(
    db,
    "SELECT id FROM design_runs WHERE project_id=? AND status IN ('queued','running','candidate_ready') ORDER BY created_at DESC,id LIMIT 1",
    [row.id],
  );
  return projectView(row, running?.id);
}
export async function getProject(id, userId) {
  return getProjectView(pool, await project(pool, id, userId));
}
export async function deleteDraft(id, userId, input) {
  const expectedTime = Date.parse(input.expectedUpdatedAt);
  requireValue(Number.isFinite(expectedTime), '缺少有效的草稿更新时间');
  const runningIds = await transaction(async (db) => {
    const row = await project(db, id, userId, true);
    requireValue(row.current_version_id == null, '项目已有采用的版本，无法删除草稿', 409, 'version_adopted');
    requireValue(
      new Date(row.updated_at).getTime() === expectedTime,
      '草稿已更新，请确认最新版本后再删除',
      409,
      'revision_conflict',
    );

    const [runs] = await db.execute('SELECT id FROM design_runs WHERE project_id=? FOR UPDATE', [id]);
    await db.execute(
      "DELETE refs FROM design_image_refs AS refs JOIN design_runs AS runs ON runs.id=refs.owner_id WHERE refs.owner_kind='run' AND runs.project_id=?",
      [id],
    );
    await releaseImages(db, 'draft', id);
    // 先删除任务及其事件，再由项目级联删除生成计划。
    await db.execute('DELETE FROM design_runs WHERE project_id=?', [id]);
    await db.execute('DELETE FROM design_projects WHERE id=? AND user_id=?', [id, userId]);
    return runs.map(run => run.id);
  });
  for (const runId of runningIds) active.get(runId)?.abort();
  return { deleted: true };
}
export async function saveDraft(id, userId, input) {
  return transaction(async (db) => {
    const row = await project(db, id, userId, true);
    checkRevision(row, input.expectedDraftRevision);
    const before = json(row.graph_json),
      graph = validateGraph(input.graph ?? before);
    const previousLayout = json(row.layout_json);
    const ids = new Set(graph.nodes.map((n) => n.id));
    const layout = validateLayout(
      input.layout ??
        Object.fromEntries(Object.entries(previousLayout).filter(([k]) => ids.has(k))),
      graph,
    );
    const revision = row.draft_revision + Number(!isDeepStrictEqual(before, graph));
    await pinImages(db, 'draft', id, userId, graph);
    await db.execute(
      'UPDATE design_projects SET title=?,graph_json=?,layout_json=?,draft_revision=? WHERE id=?',
      [
        input.title === undefined ? row.title : titleOf(input.title),
        stringify(graph),
        stringify(layout),
        revision,
        id,
      ],
    );
    return getProjectView(db, await project(db, id, userId));
  });
}
async function designModel(userId, modelProfileId, db) {
  try {
    return await resolveModelProfile(userId, modelProfileId, db);
  } catch (error) {
    if (error instanceof ModelProfileError) {
      throw new DesignError(error.status, error.message, 'model_profile_error');
    }
    throw error;
  }
}
async function designAgent(action, userId, body, signal) {
  const path = '/internal/design/' + action,
    options = {
      method: 'POST', path, userId, secret: process.env.INTERNAL_API_TOKEN, modelConfig: body.modelConfig,
    };
  const url = new URL(path, AGENT_SERVICE_URL);
  url.searchParams.set('userId', String(userId));
  const timeout = AbortSignal.timeout(120000);
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: agentHeaders(options),
      body: stringify({ ...body, userId: String(userId) }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch {
    throw new DesignError(503, '生成服务暂不可用，请重试', 'agent_unavailable');
  }
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = response.status === 409 ? 'scope_change_required' : 'generation_failed';
    const diagnostic =
      result.diagnostics?.[0]?.message ||
      result.error ||
      (typeof result.detail === 'string'
        ? result.detail
        : result.detail?.message || result.message);
    throw new DesignError(
      response.status >= 500 ? 503 : response.status,
      typeof diagnostic === 'string' ? diagnostic.slice(0, 500) : '生成服务无法完成当前请求',
      code,
    );
  }
  return result;
}
async function references(projectId, userId, graph, targets) {
  const selected = new Set(targets);
  const linked = new Set(
    graph.edges
      .filter((e) => e.type === 'reference' && (!selected.size || selected.has(e.target)))
      .map((e) => e.source),
  );
  const refs = [];
  for (const n of graph.nodes) {
    if (n.type !== 'reference' || !linked.has(n.id)) continue;
    let text = typeof n.props.text === 'string' ? n.props.text : '';
    if (n.props.attachmentId) {
      try {
        text +=
          '\n' +
          (await describeImageWithMiMo(
            [{ type: 'image', attachmentId: n.props.attachmentId }],
            userId,
          ));
      } catch {
        // 截图描述不可用时使用已有文字继续生成。
      }
    }
    if (text.trim()) refs.push({ nodeId: n.id, projectId, text: text.trim().slice(0, 12000) });
  }
  return refs;
}
export async function suggest(id, userId, input) {
  const row = await project(pool, id, userId);
  checkRevision(row, input.expectedDraftRevision);
  const instruction = typeof input.instruction === 'string' ? input.instruction.trim() : '',
    targets = input.targetNodeIds ?? [],
    graph = json(row.graph_json);
  requireValue(
    typeof instruction === 'string' && instruction.length > 0 && instruction.length <= 8000,
    '请输入有效设计要求',
  );
  requireValue(
    Array.isArray(targets) && targets.every((id) => graph.nodes.some((n) => n.id === id)),
    '目标节点无效',
  );
  const modelConfig = await designModel(userId, input.modelProfileId);
  const result = await designAgent('suggest', userId, {
    projectId: id,
    modelConfig,
    instruction,
    graph,
    targetNodeIds: targets,
    references: await references(id, userId, graph, targets),
  });
  validateGraph(result.graph);
  if (targets.length) {
    const allowed = new Set(targets),
      fixed = (g) =>
        g.nodes
          .filter((n) => !allowed.has(n.id))
          .slice()
          .sort((a, b) => a.id.localeCompare(b.id));
    const lockedEdges = (g) =>
      g.edges
        .filter((e) => !allowed.has(e.source) && !allowed.has(e.target))
        .slice()
        .sort((a, b) => a.id.localeCompare(b.id));
    requireValue(
      isDeepStrictEqual(fixed(graph), fixed(result.graph)) &&
        isDeepStrictEqual(lockedEdges(graph), lockedEdges(result.graph)),
      '建议超出所选范围，请重新选择范围',
      409,
      'scope_change_required',
    );
  }
  return { graph: result.graph };
}
async function version(db, projectId, id) {
  const row = await one(db, 'SELECT * FROM design_versions WHERE id=? AND project_id=?', [
    id,
    projectId,
  ]);
  requireValue(row, '版本不存在', 404, 'not_found');
  return row;
}
export async function makePlan(id, userId, input) {
  return transaction(async (db) => {
    const row = await project(db, id, userId, true);
    requireValue(Object.hasOwn(input, 'baseVersionId'), '缺少基线版本');
    checkRevision(row, input.draftRevision, input.baseVersionId);
    const base = row.current_version_id
      ? json((await version(db, id, row.current_version_id)).manifest_json)
      : null;
    const { graph, ...scope } = buildPlan(json(row.graph_json), base, input.targetNodeIds ?? []);
    const planId = randomUUID();
    await db.execute(
      'INSERT INTO design_plans(id,project_id,draft_revision,base_version_id,plan_json) VALUES(?,?,?,?,?)',
      [planId, id, row.draft_revision, row.current_version_id, stringify({ graph, ...scope })],
    );
    return { planId, ...scope };
  });
}
export async function startRun(id, userId, input) {
  requireValue(
    typeof input.idempotencyKey === 'string' &&
      /^[a-zA-Z0-9.:-]{1,128}$/.test(input.idempotencyKey),
    '缺少有效的幂等键',
  );
  const result = await transaction(async (db) => {
    const row = await project(db, id, userId, true);
    const previous = await one(
      db,
      'SELECT * FROM design_runs WHERE project_id=? AND request_key=?',
      [id, input.idempotencyKey],
    );
    if (previous) {
      requireValue(
        previous.plan_id === input.planId && previous.model_profile_id === input.modelProfileId,
        '幂等键已用于不同计划或模型',
        409,
        'idempotency_conflict',
      );
      return runView(previous);
    }
    const plan = await planById(db, input.planId, id);
    checkRevision(row, plan.draft_revision, plan.base_version_id);
    await designModel(userId, input.modelProfileId, db);
    const runId = randomUUID();
    await db.execute(
      "INSERT INTO design_runs(id,project_id,plan_id,request_key,model_profile_id,status) VALUES(?,?,?,?,?,'queued')",
      [runId, id, plan.id, input.idempotencyKey, input.modelProfileId],
    );
    await pinImages(db, 'run', runId, userId, json(plan.plan_json).graph);
    await emit(db, runId, 'queued');
    return { runId, status: 'queued' };
  });
  if (result.status === 'queued') void processQueue().catch(reportWorker);
  return result;
}
async function executeRun(item) {
  const controller = new AbortController();
  active.set(item.runId, controller);
  const heartbeat = setInterval(async () => {
    try {
      const [res] = await pool.execute(
        "UPDATE design_runs SET lease_at=NOW(3) WHERE id=? AND status='running'",
        [item.runId],
      );
      if (!res.affectedRows) controller.abort();
    } catch {
      /* 下一次心跳或过期扫描会处理断连。 */
    }
  }, 10000);
  heartbeat.unref();
  try {
    const base = item.baseId
      ? json((await version(pool, item.projectId, item.baseId)).manifest_json)
      : null;
    const plan = item.plan;
    const modelConfig = await designModel(item.userId, item.modelProfileId);
    const result = await designAgent(
      'generate',
      item.userId,
      {
        projectId: item.projectId,
        runId: item.runId,
        modelConfig,
        graph: plan.graph,
        targetNodeIds: plan.writeNodeIds,
        baseManifest: base,
        references: await references(item.projectId, item.userId, plan.graph, plan.writeNodeIds),
      },
      controller.signal,
    );
    const manifest = validateCandidate(plan, base, result.manifest);
    const diagnostics = Array.isArray(result.diagnostics) ? result.diagnostics : [];
    await transaction(async (db) => {
      const row = await findRun(db, item.runId, item.projectId, true);
      if (row?.status !== 'running') return;
      await db.execute(
        "UPDATE design_runs SET status='candidate_ready',candidate_id=?,manifest_json=?,diagnostics_json=? WHERE id=?",
        [randomUUID(), stringify(manifest), stringify(diagnostics), item.runId],
      );
      await emit(db, item.runId, 'candidate_ready', { nodeIds: plan.writeNodeIds });
    });
  } catch (error) {
    await transaction(async (db) => {
      const row = await findRun(db, item.runId, item.projectId, true);
      if (row?.status !== 'running') return;
      const diagnostic = {
        severity: 'error',
        code: error.code || 'verification_failed',
        message: error.message?.slice(0, 600) || '生成失败',
      };
      await db.execute("UPDATE design_runs SET status='failed',diagnostics_json=? WHERE id=?", [
        stringify([diagnostic]),
        item.runId,
      ]);
      await emit(db, item.runId, 'failed', { diagnostics: [diagnostic] });
      await releaseImages(db, 'run', item.runId);
    });
  } finally {
    clearInterval(heartbeat);
    active.delete(item.runId);
  }
}
function reportWorker(error) {
  console.error('设计任务处理失败：', error.code || error.name);
}
export async function processQueue() {
  if (sweeping) return;
  sweeping = true;
  try {
    const [expired] = await pool.query(
      "SELECT id,project_id FROM design_runs WHERE status='running' AND lease_at<DATE_SUB(NOW(3),INTERVAL 5 MINUTE) LIMIT 10",
    );
    for (const r of expired)
      await transaction(async (db) => {
        const [updated] = await db.execute(
          "UPDATE design_runs SET status='failed',diagnostics_json=? WHERE id=? AND status='running' AND lease_at<DATE_SUB(NOW(3),INTERVAL 5 MINUTE)",
          [
            stringify([
              { severity: 'error', code: 'worker_interrupted', message: '任务中断，可重新生成' },
            ]),
            r.id,
          ],
        );
        if (updated.affectedRows) {
          await emit(db, r.id, 'failed', { code: 'worker_interrupted' });
          await releaseImages(db, 'run', r.id);
        }
      });
    if (active.size >= 2) return;
    const [queued] = await pool.query(
      "SELECT id FROM design_runs WHERE status='queued' ORDER BY created_at,id LIMIT 2",
    );
    for (const r of queued) {
      if (active.size >= 2) break;
      const item = await transaction(async (db) => {
        const [res] = await db.execute(
          "UPDATE design_runs SET status='running',lease_at=NOW(3) WHERE id=? AND status='queued'",
          [r.id],
        );
        if (!res.affectedRows) return null;
        const data = await one(
          db,
          'SELECT r.id,r.project_id,r.model_profile_id,d.user_id,p.base_version_id,p.plan_json FROM design_runs r JOIN design_projects d ON d.id=r.project_id JOIN design_plans p ON p.id=r.plan_id WHERE r.id=?',
          [r.id],
        );
        await emit(db, r.id, 'running');
        return {
          runId: r.id,
          projectId: data.project_id,
          userId: data.user_id,
          modelProfileId: data.model_profile_id,
          baseId: data.base_version_id,
          plan: json(data.plan_json),
        };
      });
      if (item) void executeRun(item).catch(reportWorker);
    }
  } finally {
    sweeping = false;
  }
}
export async function getRun(id, userId, runId) {
  await project(pool, id, userId);
  return runView(await runById(pool, runId, id));
}
export async function events(id, userId, runId, after) {
  const run = await getRun(id, userId, runId);
  requireValue(Number.isSafeInteger(after) && after >= 0, '事件序号无效');
  const [rows] = await pool.execute(
    'SELECT seq,event_type,event_json FROM design_run_events WHERE run_id=? AND seq>? ORDER BY seq LIMIT 200',
    [runId, after],
  );
  return {
    status: run.status,
    events: rows.map((row) => ({
      runId,
      seq: Number(row.seq),
      type: row.event_type,
      ...json(row.event_json),
    })),
  };
}
export async function transition(id, userId, runId, action, input = {}) {
  const result = await transaction(async (db) => {
    const p = await project(db, id, userId, true),
      row = await runById(db, runId, id, true);
    const next = { accept: 'accepted', cancel: 'cancelled', discard: 'discarded' }[action];
    if (row.status === next) return runView(row);
    if (action === 'accept') {
      requireValue(row.status === 'candidate_ready', '候选未就绪', 409, 'invalid_state');
      requireValue(Object.hasOwn(input, 'expectedCurrentVersion'), '缺少基线版本');
      checkRevision(p, input.expectedDraftRevision, input.expectedCurrentVersion);
      const plan = await planById(db, row.plan_id, id);
      checkRevision(p, plan.draft_revision, plan.base_version_id);
      await db.execute(
        'INSERT INTO design_versions(id,project_id,parent_id,run_id,manifest_json) VALUES(?,?,?,?,?)',
        [row.candidate_id, id, p.current_version_id, runId, stringify(json(row.manifest_json))],
      );
      await db.execute('UPDATE design_projects SET current_version_id=? WHERE id=?', [
        row.candidate_id,
        id,
      ]);
      await db.execute(
        "UPDATE design_image_refs SET owner_kind='version',owner_id=? WHERE owner_kind='run' AND owner_id=?",
        [row.candidate_id, runId],
      );
    } else {
      const allowed = action === 'discard' ? ['candidate_ready'] : ['queued', 'running'];
      requireValue(allowed.includes(row.status), '任务状态已变化', 409, 'invalid_state');
      await releaseImages(db, 'run', runId);
    }
    await db.execute('UPDATE design_runs SET status=? WHERE id=?', [next, runId]);
    await emit(db, runId, next);
    return runView({ ...row, status: next });
  });
  if (action === 'cancel') active.get(runId)?.abort();
  return result;
}
export async function listVersions(id, userId) {
  await project(pool, id, userId);
  const [rows] = await pool.execute(
    'SELECT id,parent_id,created_at FROM design_versions WHERE project_id=? ORDER BY created_at DESC,id',
    [id],
  );
  return {
    versions: rows.map((row) => ({
      versionId: row.id,
      parentVersionId: row.parent_id,
      createdAt: row.created_at,
    })),
  };
}
export async function getVersion(id, userId, versionId) {
  await project(pool, id, userId);
  const row = await version(pool, id, versionId);
  return { versionId: row.id, parentVersionId: row.parent_id, manifest: json(row.manifest_json) };
}
export async function restore(id, userId, versionId, input) {
  return transaction(async (db) => {
    const p = await project(db, id, userId, true);
    requireValue(
      p.current_version_id === input.expectedCurrentVersion,
      '当前版本已改变',
      409,
      'revision_conflict',
    );
    await version(db, id, versionId);
    await db.execute('UPDATE design_projects SET current_version_id=? WHERE id=?', [versionId, id]);
    return getProjectView(db, await project(db, id, userId));
  });
}
export async function publishedSnapshot(projectId, userId, versionId) {
  requireValue(isId(projectId) && isId(versionId), '设计与版本标识无效');
  const p = await project(pool, projectId, userId);
  const row = await version(pool, projectId, versionId);
  const source = p.source_work_id ? await getWorkById(p.source_work_id, userId) : null;
  return { manifest: publicManifest(json(row.manifest_json)), sourceWorkId: source?.id ?? null };
}
