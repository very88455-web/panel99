require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');
const cookieParser = require('cookie-parser');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const { Pool } = require('pg');
const { Server } = require('socket.io');
const rateLimit = require('express-rate-limit');

const PORT = Number(process.env.PORT || 3000);
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET.length < 32) {
  console.error('JWT_SECRET is required and must be at least 32 characters. Copy .env.example to .env and set it.');
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: true } : undefined
});
const app = express();
const server = http.createServer(app);
const io = new Server(server);
const uploadDir = path.resolve(process.env.UPLOAD_DIR || './uploads');
fs.mkdirSync(uploadDir, { recursive: true });

app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net; font-src 'self' https://fonts.gstatic.com https://cdn.jsdelivr.net; img-src 'self' data:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
  next();
});
app.use(express.json({ limit: '32kb' }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public')));

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false });
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (_req, file, cb) => cb(null, `${crypto.randomUUID()}${path.extname(file.originalname).toLowerCase().slice(0, 10)}`)
  }),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const allowed = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf', 'text/plain']);
    cb(allowed.has(file.mimetype) ? null : new Error('فقط تصویر، PDF و فایل متنی مجاز است.'), allowed.has(file.mimetype));
  }
});

function tokenFor(user) {
  return jwt.sign({ sub: String(user.id), username: user.username }, JWT_SECRET, { expiresIn: '7d', issuer: 'panel99-messenger' });
}
function setAuthCookie(res, token) {
  res.cookie('session', token, {
    httpOnly: true,
    // Set COOKIE_SECURE=true only when served over HTTPS. Docker's local HTTP setup must allow the cookie.
    secure: process.env.COOKIE_SECURE === 'true',
    sameSite: 'lax',
    maxAge: 7 * 24 * 60 * 60 * 1000,
    path: '/'
  });
}
function verifyToken(token) {
  return jwt.verify(token, JWT_SECRET, { issuer: 'panel99-messenger' });
}
function requireAuth(req, res, next) {
  try {
    const payload = verifyToken(req.cookies.session);
    req.userId = payload.sub;
    req.username = payload.username;
    next();
  } catch {
    res.status(401).json({ error: 'برای ادامه وارد حساب شوید.' });
  }
}
function validUsername(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_]{3,24}$/.test(value);
}
async function isMember(chatId, userId) {
  const result = await pool.query('SELECT 1 FROM chat_members WHERE chat_id = $1 AND user_id = $2', [chatId, userId]);
  return result.rowCount > 0;
}
async function createMessage(chatId, senderId, body, file = null) {
  const result = await pool.query(
    `INSERT INTO messages (chat_id, sender_id, body, attachment_name, attachment_path, attachment_type, attachment_size)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id, chat_id, sender_id, body, attachment_name, attachment_type, attachment_size, created_at`,
    [chatId, senderId, body, file?.originalname || null, file?.filename || null, file?.mimetype || null, file?.size || null]
  );
  const msg = result.rows[0];
  const user = await pool.query('SELECT username, display_name FROM users WHERE id = $1', [senderId]);
  return { ...msg, sender_username: user.rows[0].username, sender_name: user.rows[0].display_name,
    attachment_url: msg.attachment_name ? `/api/chats/${chatId}/files/${msg.id}` : null };
}
function publishMessage(message) { io.to(`chat:${message.chat_id}`).emit('message:new', message); }

app.post('/api/auth/register', authLimiter, async (req, res, next) => {
  try {
    const { username, displayName, password } = req.body || {};
    if (!validUsername(username)) return res.status(400).json({ error: 'نام کاربری باید ۳ تا ۲۴ حرف انگلیسی، عدد یا زیرخط باشد.' });
    if (typeof displayName !== 'string' || displayName.trim().length < 2 || displayName.trim().length > 50) return res.status(400).json({ error: 'نام نمایشی باید بین ۲ تا ۵۰ نویسه باشد.' });
    if (typeof password !== 'string' || password.length < 8 || password.length > 72) return res.status(400).json({ error: 'رمز عبور باید حداقل ۸ نویسه باشد.' });
    const hash = await bcrypt.hash(password, 12);
    const result = await pool.query('INSERT INTO users (username, display_name, password_hash) VALUES ($1, $2, $3) RETURNING id, username, display_name', [username.toLowerCase(), displayName.trim(), hash]);
    setAuthCookie(res, tokenFor(result.rows[0]));
    res.status(201).json({ user: result.rows[0] });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'این نام کاربری قبلاً گرفته شده است.' });
    next(error);
  }
});

app.post('/api/auth/login', authLimiter, async (req, res, next) => {
  try {
    const { username, password } = req.body || {};
    if (typeof username !== 'string' || typeof password !== 'string') return res.status(400).json({ error: 'نام کاربری و رمز عبور را وارد کنید.' });
    const result = await pool.query('SELECT id, username, display_name, password_hash FROM users WHERE username = $1', [username.toLowerCase()]);
    if (!result.rowCount || !(await bcrypt.compare(password, result.rows[0].password_hash))) return res.status(401).json({ error: 'نام کاربری یا رمز عبور نادرست است.' });
    const user = result.rows[0];
    setAuthCookie(res, tokenFor(user));
    res.json({ user: { id: user.id, username: user.username, display_name: user.display_name } });
  } catch (error) { next(error); }
});

app.post('/api/auth/logout', (_req, res) => {
  res.clearCookie('session', { httpOnly: true, secure: process.env.COOKIE_SECURE === 'true', sameSite: 'lax', path: '/' });
  res.json({ ok: true });
});
app.get('/api/auth/me', requireAuth, async (req, res, next) => {
  try {
    const result = await pool.query('SELECT id, username, display_name FROM users WHERE id = $1', [req.userId]);
    if (!result.rowCount) return res.status(401).json({ error: 'حساب پیدا نشد.' });
    res.json({ user: result.rows[0] });
  } catch (error) { next(error); }
});

app.get('/api/users', requireAuth, async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim().replace(/^@/, '').slice(0, 24);
    if (!q) return res.json({ users: [] });
    const result = await pool.query(
      'SELECT id, username, display_name FROM users WHERE id <> $1 AND username ILIKE $2 ORDER BY username LIMIT 12',
      [req.userId, `%${q}%`]
    );
    res.json({ users: result.rows });
  } catch (error) { next(error); }
});

app.get('/api/chats', requireAuth, async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT c.id, c.type, c.title, c.created_at,
        COALESCE((SELECT json_agg(json_build_object('id', u.id, 'username', u.username, 'display_name', u.display_name) ORDER BY u.username)
          FROM chat_members cm2 JOIN users u ON u.id = cm2.user_id WHERE cm2.chat_id = c.id AND u.id <> $1), '[]'::json) AS members,
        (SELECT json_build_object('body', m.body, 'created_at', m.created_at, 'sender_name', u.display_name, 'attachment_name', m.attachment_name)
          FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.chat_id = c.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_message
       FROM chats c JOIN chat_members cm ON cm.chat_id = c.id WHERE cm.user_id = $1
       ORDER BY COALESCE((SELECT m.created_at FROM messages m WHERE m.chat_id = c.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1), c.created_at) DESC`, [req.userId]);
    res.json({ chats: result.rows });
  } catch (error) { next(error); }
});

app.post('/api/chats/direct', requireAuth, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { username } = req.body || {};
    if (typeof username !== 'string') return res.status(400).json({ error: 'نام کاربری مخاطب را وارد کنید.' });
    const target = await client.query('SELECT id FROM users WHERE username = $1 AND id <> $2', [username.toLowerCase(), req.userId]);
    if (!target.rowCount) return res.status(404).json({ error: 'کاربری با این نام پیدا نشد.' });
    const otherId = target.rows[0].id;
    const existing = await client.query(
      `SELECT c.id FROM chats c JOIN chat_members a ON a.chat_id = c.id AND a.user_id = $1
       JOIN chat_members b ON b.chat_id = c.id AND b.user_id = $2
       WHERE c.type = 'direct' AND (SELECT COUNT(*) FROM chat_members x WHERE x.chat_id = c.id) = 2 LIMIT 1`, [req.userId, otherId]);
    if (existing.rowCount) return res.json({ chatId: existing.rows[0].id });
    await client.query('BEGIN');
    const chat = await client.query("INSERT INTO chats (type, created_by) VALUES ('direct', $1) RETURNING id", [req.userId]);
    await client.query('INSERT INTO chat_members (chat_id, user_id) VALUES ($1, $2), ($1, $3)', [chat.rows[0].id, req.userId, otherId]);
    await client.query('COMMIT');
    res.status(201).json({ chatId: chat.rows[0].id });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    next(error);
  } finally { client.release(); }
});

app.post('/api/chats/group', requireAuth, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    const usernames = Array.isArray(req.body?.usernames) ? [...new Set(req.body.usernames.map(x => String(x).trim().toLowerCase()))].slice(0, 49) : [];
    if (title.length < 2 || title.length > 80 || !usernames.length) return res.status(400).json({ error: 'نام گروه و دست‌کم یک عضو را وارد کنید.' });
    const users = await client.query('SELECT id, username FROM users WHERE username = ANY($1::text[])', [usernames]);
    if (users.rowCount !== usernames.length) return res.status(400).json({ error: 'یک یا چند نام کاربری پیدا نشد.' });
    await client.query('BEGIN');
    const chat = await client.query("INSERT INTO chats (type, title, created_by) VALUES ('group', $1, $2) RETURNING id", [title, req.userId]);
    const ids = [req.userId, ...users.rows.map(user => user.id)];
    await Promise.all(ids.map(id => client.query('INSERT INTO chat_members (chat_id, user_id) VALUES ($1, $2)', [chat.rows[0].id, id])));
    await client.query('COMMIT');
    res.status(201).json({ chatId: chat.rows[0].id });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    next(error);
  } finally { client.release(); }
});

app.get('/api/chats/:id/messages', requireAuth, async (req, res, next) => {
  try {
    if (!(await isMember(req.params.id, req.userId))) return res.status(403).json({ error: 'دسترسی به این گفتگو ندارید.' });
    const before = req.query.before ? new Date(req.query.before) : null;
    const limit = Math.min(Math.max(Number(req.query.limit) || 40, 1), 100);
    const result = await pool.query(
      `SELECT m.id, m.chat_id, m.sender_id, m.body, m.attachment_name, m.attachment_type, m.attachment_size, m.created_at,
       u.username AS sender_username, u.display_name AS sender_name
       FROM messages m JOIN users u ON u.id = m.sender_id
       WHERE m.chat_id = $1 AND ($2::timestamptz IS NULL OR m.created_at < $2)
       ORDER BY m.created_at DESC, m.id DESC LIMIT $3`, [req.params.id, before && !Number.isNaN(before.valueOf()) ? before : null, limit]);
    res.json({ messages: result.rows.reverse().map(m => ({ ...m, attachment_url: m.attachment_name ? `/api/chats/${m.chat_id}/files/${m.id}` : null })) });
  } catch (error) { next(error); }
});

app.post('/api/chats/:id/upload', requireAuth, (req, res, next) => {
  upload.single('file')(req, res, async error => {
    if (error) return res.status(400).json({ error: error.message || 'بارگذاری فایل ناموفق بود.' });
    try {
      if (!(await isMember(req.params.id, req.userId))) {
        if (req.file) fs.promises.unlink(req.file.path).catch(() => {});
        return res.status(403).json({ error: 'دسترسی به این گفتگو ندارید.' });
      }
      if (!req.file) return res.status(400).json({ error: 'فایلی انتخاب نشده است.' });
      const message = await createMessage(req.params.id, req.userId, '', req.file);
      publishMessage(message);
      res.status(201).json({ message });
    } catch (err) { if (req.file) fs.promises.unlink(req.file.path).catch(() => {}); next(err); }
  });
});

app.get('/api/chats/:chatId/files/:messageId', requireAuth, async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT m.attachment_path, m.attachment_name, m.attachment_type FROM messages m
       JOIN chat_members cm ON cm.chat_id = m.chat_id AND cm.user_id = $1
       WHERE m.id = $2 AND m.chat_id = $3 AND m.attachment_path IS NOT NULL`,
      [req.userId, req.params.messageId, req.params.chatId]);
    if (!result.rowCount) return res.sendStatus(404);
    const file = result.rows[0];
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.attachment_name)}`);
    res.type(file.attachment_type || 'application/octet-stream');
    res.sendFile(path.join(uploadDir, path.basename(file.attachment_path)));
  } catch (error) { next(error); }
});

io.use(async (socket, next) => {
  try {
    const cookies = Object.fromEntries((socket.handshake.headers.cookie || '').split(';').filter(Boolean).map(part => {
      const index = part.indexOf('=');
      return [part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())];
    }));
    const payload = verifyToken(cookies.session);
    const user = await pool.query('SELECT id, username, display_name FROM users WHERE id = $1', [payload.sub]);
    if (!user.rowCount) return next(new Error('unauthorized'));
    socket.user = user.rows[0];
    next();
  } catch { next(new Error('unauthorized')); }
});

const online = new Map();
io.on('connection', socket => {
  const userId = String(socket.user.id);
  online.set(userId, (online.get(userId) || 0) + 1);
  socket.join(`user:${userId}`);
  socket.broadcast.emit('presence', { userId, online: true });

  socket.on('chat:join', async chatId => {
    if (typeof chatId !== 'string' && typeof chatId !== 'number') return;
    if (await isMember(String(chatId), userId)) socket.join(`chat:${chatId}`);
  });
  socket.on('message:send', async (data, ack = () => {}) => {
    try {
      const chatId = String(data?.chatId || '');
      const body = typeof data?.body === 'string' ? data.body.trim() : '';
      if (!/^\d+$/.test(chatId) || !body || body.length > 4000) return ack({ error: 'پیام باید بین ۱ تا ۴۰۰۰ نویسه باشد.' });
      if (!(await isMember(chatId, userId))) return ack({ error: 'دسترسی به این گفتگو ندارید.' });
      const message = await createMessage(chatId, userId, body);
      publishMessage(message);
      ack({ ok: true, message });
    } catch { ack({ error: 'ارسال پیام انجام نشد.' }); }
  });
  socket.on('disconnect', () => {
    const count = (online.get(userId) || 1) - 1;
    if (count <= 0) { online.delete(userId); socket.broadcast.emit('presence', { userId, online: false }); }
    else online.set(userId, count);
  });
});

app.use((error, _req, res, _next) => {
  console.error(error);
  if (res.headersSent) return;
  res.status(500).json({ error: 'خطای داخلی سرور رخ داد.' });
});

async function start() {
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await pool.query(schema);
  server.listen(PORT, '0.0.0.0', () => console.log(`Panel99 Messenger is running on port ${PORT}`));
}
start().catch(error => { console.error('Could not start app:', error); process.exit(1); });
process.on('SIGTERM', () => { server.close(() => pool.end()); });
