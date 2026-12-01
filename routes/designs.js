import { Router } from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { DesignError } from '../services/designGraph.js';
import * as designs from '../services/designs.js';

const router = Router();
router.use(authMiddleware);
function handle(status, execute) {
  return async (req, res) => {
    try {
      res.status(status).json(await execute(req, req.user.id, req.body ?? {}));
    } catch (error) {
      if (error instanceof DesignError) {
        res
          .status(error.statusCode)
          .json({ error: error.message, code: error.code, details: error.details });
        return;
      }
      console.error('设计请求处理失败：', error.code || error.name);
      res.status(500).json({ error: '设计请求暂时无法完成', code: 'internal_error' });
    }
  };
}
router.get(
  '/',
  handle(200, (_req, user) => designs.listProjects(user)),
);
router.post(
  '/',
  handle(201, (_req, user, body) => designs.createProject(user, body)),
);
router.get(
  '/:id',
  handle(200, ({ params }, user) => designs.getProject(params.id, user)),
);
router.delete(
  '/:id',
  handle(200, ({ params }, user, body) => designs.deleteDraft(params.id, user, body)),
);
router.patch(
  '/:id/draft',
  handle(200, ({ params }, user, body) => designs.saveDraft(params.id, user, body)),
);
router.post(
  '/:id/suggestions',
  handle(200, ({ params }, user, body) => designs.suggest(params.id, user, body)),
);
router.post(
  '/:id/plans',
  handle(201, ({ params }, user, body) => designs.makePlan(params.id, user, body)),
);
router.post(
  '/:id/runs',
  handle(202, ({ params }, user, body) => designs.startRun(params.id, user, body)),
);
router.get(
  '/:id/runs/:runId',
  handle(200, ({ params }, user) => designs.getRun(params.id, user, params.runId)),
);
router.get(
  '/:id/runs/:runId/events',
  handle(200, ({ params, query }, user) =>
    designs.events(params.id, user, params.runId, Number(query.after ?? 0)),
  ),
);
for (const action of ['accept', 'discard', 'cancel']) {
  router.post(
    '/:id/runs/:runId/' + action,
    handle(200, ({ params }, user, body) =>
      designs.transition(params.id, user, params.runId, action, body),
    ),
  );
}
router.get(
  '/:id/versions',
  handle(200, ({ params }, user) => designs.listVersions(params.id, user)),
);
router.get(
  '/:id/versions/:versionId',
  handle(200, ({ params }, user) => designs.getVersion(params.id, user, params.versionId)),
);
router.post(
  '/:id/versions/:versionId/restore',
  handle(200, ({ params }, user, body) => designs.restore(params.id, user, params.versionId, body)),
);
export default router;
