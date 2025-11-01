// server.js — безопасный вход: bcrypt-хеширование + JWT
import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import jwt from 'jsonwebtoken';
import axios from 'axios';
import multer from 'multer';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// __dirname replacement for ES modules
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

import { Low } from 'lowdb';
import { JSONFile } from 'lowdb/node';
import { nanoid } from 'nanoid';
import bcrypt from 'bcryptjs'; // bcryptjs — чистый JS, не требует сборки

const app = express();
app.use(cors({ origin: true, credentials: false }));
app.use(express.json({ limit: '10mb' }));

// ---- LowDB (db.json)
const db = new Low(new JSONFile('./db.json'), { users: [], reports: [] });
await db.read();
db.data ||= { users: [], reports: [] };

// --- Migration: hash any plaintext passwords left in db.json
// This ensures older entries with plain passwords can authenticate via bcrypt
let _migrated = false;
for (const u of db.data.users || []) {
  if (u && typeof u.password === 'string' && !isHashed(u.password)) {
    u.password = bcrypt.hashSync(String(u.password), 10);
    _migrated = true;
  }
}
if (_migrated) await db.write();

// ---- Help: hash password if not hashed
function isHashed(s){
  return typeof s === 'string' && (s.startsWith('$2a$') || s.startsWith('$2b$') || s.startsWith('$2y$'));
}

// Ensure user (create if missing) — stores hashed password
async function ensureUser(username, password, role){
  username = String(username||'').trim();
  if (!username) return;
  const existing = db.data.users.find(x => String(x.username) === username);
  if (existing) {
    // if existing password is plain (not hashed) — upgrade it to hash
    if (password && !isHashed(existing.password)) {
      existing.password = bcrypt.hashSync(String(password), 10);
      existing.role = role || existing.role;
      existing.status = existing.status || 'active';
      await db.write();
    }
    return;
  }
  const h = bcrypt.hashSync(String(password||nanoid(8)), 10);
  db.data.users.push({ id: nanoid(), username, password: h, role: role||'moderator', status: 'active' });
  await db.write();
}

// If you want specific owner from .env, keep it (hashed on insert)
if (process.env.OWNER_USER && process.env.OWNER_PASS) {
  await ensureUser(process.env.OWNER_USER, process.env.OWNER_PASS, 'owner');
}
if (process.env.MOD1_USER && process.env.MOD1_PASS) {
  await ensureUser(process.env.MOD1_USER, process.env.MOD1_PASS, 'moderator');
}

// --- Ensure owner account exists
await ensureUser('Fogel', '120708', 'owner');

// ---- JWT helpers
const JWT_SECRET = process.env.JWT_SECRET || `dev-secret-${nanoid(8)}`;
function signToken(user){
  // short expiry for security; change if needed
  return jwt.sign({ uid: user.id, role: user.role }, JWT_SECRET, { expiresIn: '1d' });
}
function auth(req,res,next){
  const h = req.headers.authorization || '';
  const t = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!t) return res.status(401).json({ error: 'No token' });
  try {
    req.user = jwt.verify(t, JWT_SECRET);
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Bad token' });
  }
}
function requireRole(...roles){
  return (req,res,next)=>{
    if (!req.user || !roles.includes(req.user.role)) return res.status(403).json({error:'Forbidden'});
    next();
  };
}

// ---- Auth
app.post('/api/auth/login', async (req,res)=>{
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'username and password required' });

  // find user by exact username
  const user = db.data.users.find(u => String(u.username) === String(username));
  if (!user) return res.status(401).json({ error: 'Invalid credentials' });

  // password stored hashed — compare with bcrypt
  try {
    const ok = await bcrypt.compare(String(password), String(user.password));
    if (!ok) return res.status(401).json({ error: 'Invalid credentials' });

    // create token and return minimal info
    const token = signToken(user);
    return res.json({ token, role: user.role, username: user.username });
  } catch (e) {
    console.error('bcrypt compare failed', e);
    return res.status(500).json({ error: 'Server error' });
  }
});

// ---- Status (для пинга ботов)
app.get('/api/status', (req,res)=>{
  res.json({
    wa: { ok: true, ts: Date.now() },
    tg: { ok: true, ts: Date.now() }
  });
});

// ---- Telegram Bot API
// Секретный токен для телеграм бота (должен быть в .env файле)
const TG_BOT_TOKEN = process.env.TG_BOT_TOKEN || 'your_bot_token_here';

// Эндпоинт для приема заявок от телеграм бота
app.post('/api/telegram/webhook', express.json(), async (req, res) => {
  // Проверка токена
  const authHeader = req.headers['x-telegram-bot-token'];
  if (authHeader !== TG_BOT_TOKEN) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const { lat, lng, text, photos, user_id, username } = req.body;

    // Проверка обязательных полей
    if (!lat || !lng) {
      return res.status(400).json({ error: 'Missing coordinates' });
    }

    // Создаем новую заявку
    const report = {
      id: nanoid(),
      lat: parseFloat(lat),
      lng: parseFloat(lng),
      address: '', // Можно добавить геокодинг для получения адреса
      comment: text || '',
      category: 'Z', // Базовая категория
      photos: Array.isArray(photos) ? photos : [],
      via: 'telegram',
      ts: Date.now(),
      status: 'pending',
      telegram: {
        user_id,
        username
      }
    };

    // Добавляем заявку в базу
    db.data.reports.push(report);
    await db.write();

    // Отправляем успешный ответ
    res.json(toFeature(report));
  } catch (error) {
    console.error('Telegram webhook error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Ensure uploads directory exists and serve uploaded files
const UPLOADS_DIR = path.join(__dirname, 'uploads');
try{ fs.mkdirSync(UPLOADS_DIR, { recursive: true }); }catch(e){}

const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, UPLOADS_DIR);
  },
  filename: function (req, file, cb) {
    const ext = path.extname(file.originalname) || '';
    cb(null, nanoid() + ext);
  }
});
const upload = multer({ storage });

// ---- Reports
function toFeature(r){
  return {
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [r.lng, r.lat] },
    properties: {
      id: r.id,
      status: r.status || 'pending',
      category: r.category || 'Z',
      address: r.address || '',
      ts: r.ts || Date.now(),
      // legacy: some clients expect "comment", others expect "description"
      comment: r.comment || '',
      description: r.comment || '',
      photos: r.photos || [],
      via: r.via || 'tg'
    }
  };
}

app.get('/api/reports', async (req,res)=>{
  const status = String(req.query.status||'approved');
  const days = Number(req.query.days||7);
  const bbox = (req.query.bbox||'').split(',').map(Number);
  const since = Date.now() - days*24*3600*1000;

  let list = db.data.reports.filter(r => (r.status===status) && (r.ts>=since));
  if (bbox.length===4 && bbox.every(n=>!Number.isNaN(n))){
    const [w,s,e,n] = bbox;
    list = list.filter(r => r.lng>=w && r.lng<=e && r.lat>=s && r.lat<=n);
  }
  res.json({ type:'FeatureCollection', features: list.map(toFeature) });
});

app.post('/api/reports', upload.array('photos', 12), async (req,res)=>{
  // support both JSON (application/json) and multipart/form-data uploads
  const body = req.body || {};
  // parse coords if provided; allow missing coords (reports without coords are accepted for moderation)
  const lat = body.lat !== undefined && body.lat !== '' ? parseFloat(body.lat) : undefined;
  const lng = body.lng !== undefined && body.lng !== '' ? parseFloat(body.lng) : undefined;

  // collect photos: either uploaded files or photos array in JSON
  const photos = [];
  const hostBase = req.protocol + '://' + req.get('host');
  if (Array.isArray(req.files) && req.files.length){
    for (const f of req.files){
      photos.push(hostBase + '/uploads/' + f.filename);
    }
  } else if (body.photos){
    try{
      const parsed = typeof body.photos === 'string' ? JSON.parse(body.photos) : body.photos;
      if (Array.isArray(parsed)) parsed.forEach(p=>photos.push(p));
    }catch(e){ /* ignore */ }
  }

  const r = {
    id: nanoid(),
    lat: typeof lat === 'number' && !Number.isNaN(lat) ? lat : null,
    lng: typeof lng === 'number' && !Number.isNaN(lng) ? lng : null,
    address: body.address||'',
    comment: body.comment||'',
    category: (body.category||'Z').trim(),
    photos: photos,
    via: body.via || 'tg',
    telegram: body.telegram || null,
    ts: Date.now(),
    status: 'pending'
  };
  db.data.reports.push(r);
  await db.write();
  res.json(toFeature(r));
});

// --- Модерация (approve/reject) — только moderator/owner
app.post('/api/reports/:id/approve', auth, requireRole('moderator','owner'), async (req,res)=>{
  const r = db.data.reports.find(x=>x.id===req.params.id);
  if (!r) return res.status(404).json({error:'Not found'});
  r.status='approved'; await db.write();
  res.json(toFeature(r));
});
app.post('/api/reports/:id/reject', auth, requireRole('moderator','owner'), async (req,res)=>{
  const r = db.data.reports.find(x=>x.id===req.params.id);
  if (!r) return res.status(404).json({error:'Not found'});
  r.status='rejected'; await db.write();
  res.json(toFeature(r));
});
// Update report (partial) - used by moderation UI to set coords, category, address, description, measures, ts
app.patch('/api/reports/:id', auth, requireRole('moderator','owner'), async (req,res)=>{
  const r = db.data.reports.find(x=>x.id===req.params.id);
  if (!r) return res.status(404).json({error:'Not found'});
  const body = req.body || {};
  // allow updating these fields
  if (body.lat !== undefined) r.lat = Number(body.lat);
  if (body.lng !== undefined) r.lng = Number(body.lng);
  if (body.address !== undefined) r.address = String(body.address);
  if (body.comment !== undefined) r.comment = String(body.comment);
  if (body.description !== undefined) r.comment = String(body.description);
  if (body.category !== undefined) r.category = String(body.category);
  if (body.measures !== undefined) r.measures = String(body.measures);
  if (body.ts) r.ts = Number(new Date(body.ts).getTime());
  await db.write();
  res.json(toFeature(r));
});

// Delete report
app.delete('/api/reports/:id', auth, requireRole('moderator','owner'), async (req,res)=>{
  const idx = db.data.reports.findIndex(x=>x.id===req.params.id);
  if (idx===-1) return res.status(404).json({error:'Not found'});
  const removed = db.data.reports.splice(idx,1)[0];
  await db.write();
  res.json({ ok:true, id: removed.id });
});

// --- Админ: управление модераторами — только owner
app.get('/api/admin/moderators', auth, requireRole('owner'), async (req,res)=>{
  const mods = db.data.users.filter(u=>u.role==='moderator').map(u=>({id:u.id, username:u.username, status:u.status}));
  res.json({ moderators: mods });
});
app.post('/api/admin/moderators', auth, requireRole('owner'), async (req,res)=>{
  const { username, password } = req.body||{};
  if (!username || !password) return res.status(400).json({error:'username/password required'});
  if (db.data.users.find(u=>u.username===username)) return res.status(409).json({error:'exists'});
  const u = { id:nanoid(), username, password: bcrypt.hashSync(String(password),10), role:'moderator', status:'active' };
  db.data.users.push(u); await db.write();
  res.json({ ok:true, id:u.id });
});
app.post('/api/admin/moderators/invite', auth, requireRole('owner'), async (req,res)=>{
  const { username } = req.body||{};
  if (!username) return res.status(400).json({error:'username required'});
  res.json({ ok:true, inviteLink:`tg://resolve?domain=${encodeURIComponent(username)}` });
});
app.post('/api/admin/moderators/:id/reset-password', auth, requireRole('owner'), async (req,res)=>{
  const u = db.data.users.find(x=>x.id===req.params.id && x.role==='moderator');
  if (!u) return res.status(404).json({error:'not found'});
  u.password = bcrypt.hashSync(nanoid(8), 10); await db.write();
  res.json({ ok:true, newPassword: u.password });
});
app.delete('/api/admin/moderators/:id', auth, requireRole('owner'), async (req,res)=>{
  db.data.users = db.data.users.filter(x=>x.id!==req.params.id); await db.write();
  res.json({ ok:true });
});

// ---- Статика (из текущей папки проекта) + SPA fallback
app.use(express.static(path.join(__dirname)));
app.get("*", (req,res)=> res.sendFile(path.join(__dirname, "index.html")));

// ---- Start
const PORT = Number(process.env.PORT || 5000);
app.listen(PORT, () => console.log(`API listening on http://127.0.0.1:${PORT}`));
