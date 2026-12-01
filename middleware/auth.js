import jwt from 'jsonwebtoken';
import { JWT_SECRET, JWT_EXPIRES_IN, REFRESH_TOKEN_SECRET, REFRESH_TOKEN_EXPIRES_IN } from '../config.js';

export async function authMiddleware(req, res, next) {
  const header = req.headers.authorization;

  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ error: '未登录，请先登录' });
  }

  const token = header.slice(7);

  let payload;
  try {
    payload = jwt.verify(header.slice(7), JWT_SECRET);
    req.user = { id: payload.id, email: payload.email };
  } catch {
    return res.status(401).json({ error: 'Token 无效或已过期' });
  }
  if ( !payload.sid || payload.id == null ) {
    return res.status(401).json({ error: '请重新登录' });
  }
  const { redis } = req.app.locals;
  if ( !redis?.isReady ) {
    return res.status(503).json({ error: '登录服务暂时不可用' });
  }
  let session;
  try {
    const raw = await redis.get(`auth:session:${payload.sid}`);
    session = raw === null ? null : JSON.parse(raw);
  } catch {
    return res.status(503).json({ error: '登录服务暂时不可用' });
  }
  if ( !session || session.userid !== payload.id ) {
    return res.status(401).json({ error: '登录会话已失效，请重新登录' });
  }
  next();
}

export function signToken(user, sid) {
  return jwt.sign(
    { id: user.id, email: user.email, sid },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES_IN }
  );
}

export function signRefreshToken(user, sid) {
  return jwt.sign(
    { id: user.id, email: user.email, sid },
    REFRESH_TOKEN_SECRET,
    { expiresIn: REFRESH_TOKEN_EXPIRES_IN }
  );
}

export function verifyRefreshToken(token) {
  return jwt.verify(token, REFRESH_TOKEN_SECRET);
}