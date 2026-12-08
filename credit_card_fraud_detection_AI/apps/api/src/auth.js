import jwt from 'jsonwebtoken';
import { config } from './config.js';

export function issueSession(res, user) {
  const token = jwt.sign({ sub: user.id, email: user.email, role: user.role, mustChangePassword: Boolean(user.mustChangePassword) }, config.jwtSecret, { expiresIn: '8h' });
  res.cookie(config.cookieName, token, {
    httpOnly: true,
    secure: config.isProduction,
    sameSite: 'strict',
    path: '/',
    maxAge: 8 * 60 * 60 * 1000
  });
}

export function clearSession(res) {
  res.clearCookie(config.cookieName, {
    httpOnly: true,
    secure: config.isProduction,
    sameSite: 'strict',
    path: '/'
  });
}

export function requireAuth(req, res, next) {
  const token = req.cookies?.[config.cookieName];
  if (!token) return res.status(401).json({ error: 'Sign in is required.' });
  try {
    const payload = jwt.verify(token, config.jwtSecret);
    req.user = { id: payload.sub, email: payload.email, role: payload.role, mustChangePassword: Boolean(payload.mustChangePassword) };
    if (req.user.mustChangePassword && !['/api/auth/me', '/api/auth/password', '/api/auth/logout'].includes(req.path)) {
      return res.status(403).json({ error: 'Change your temporary password to continue.' });
    }
    next();
  } catch {
    clearSession(res);
    return res.status(401).json({ error: 'Your session has expired. Sign in again.' });
  }
}

