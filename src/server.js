import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import multer from 'multer';
import { DeviceStore } from './deviceStore.js';
import { WaManager, toJid } from './waManager.js';

// Load optional .env file without extra dependencies
try {
  const envRaw = await fs.readFile(path.resolve('.env'), 'utf8');
  for (const line of envRaw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx === -1) continue;
    const key = trimmed.slice(0, idx).trim();
    const val = trimmed.slice(idx + 1).trim();
    if (!(key in process.env)) process.env[key] = val;
  }
} catch {
  // .env is optional
}

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 3100);
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'change-me-on-vps';

const store = new DeviceStore(process.env.DATA_DIR || './data');
await store.init({
  device_id: process.env.DEVICE_ID || 'local-baileys',
  api_key: process.env.API_KEY || 'local-dev-key',
  name: 'Default Local Baileys',
  transport: 'url',
  webhook_url: process.env.LARAVEL_WEBHOOK_URL || 'http://127.0.0.1:8000/webhooks/whatsapp',
  webhook_secret: process.env.WEBHOOK_SECRET || 'local-webhook-secret',
});

const manager = new WaManager({
  store,
  authRoot: process.env.AUTH_DIR || './auth_info',
  mediaRoot: process.env.MEDIA_CACHE_DIR || './media_cache',
  logLevel: process.env.LOG_LEVEL || 'error',
  mediaTtlHours: Number(process.env.MEDIA_TTL_HOURS || 168),
});

const app = express();
app.use(express.json());
const upload = multer({ storage: multer.memoryStorage() });
const rawChunkParser = express.raw({ type: () => true, limit: '20mb' });

const DEFAULT_CHUNK_SIZE = Number(process.env.UPLOAD_CHUNK_SIZE || 1048576); // 1 MiB
const UPLOAD_TTL_MS = Number(process.env.UPLOAD_TTL_MS || 3600 * 1000); // 1 hour
const pendingUploads = new Map();

function signChunkUrl({ uploadId, index, expiresSec, secret }) {
  const payload = `${uploadId}:${index}:${expiresSec}`;
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

function verifyChunkSignature({ uploadId, index, expiresSec, sig, secret }) {
  if (!sig || !expiresSec) return false;
  const expected = signChunkUrl({ uploadId, index, expiresSec, secret });
  const sigBuf = Buffer.from(String(sig), 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expBuf.length) return false;
  return crypto.timingSafeEqual(sigBuf, expBuf);
}

function cleanupExpiredPendingUploads() {
  const now = Date.now();
  for (const [id, item] of pendingUploads.entries()) {
    if (now > item.expiresAt) {
      pendingUploads.delete(id);
    }
  }
}

function setUploadCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, PUT, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Api-Key, X-Device-Id, X-Requested-With');
}

// Basic Auth middleware for Web UI & Admin API
function requireAdminAuth(req, res, next) {
  const header = req.header('Authorization') || '';
  if (!header.startsWith('Basic ')) {
    res.setHeader('WWW-Authenticate', 'Basic realm="WhatsApp Baileys Bridge"');
    return res.status(401).send('Authentication required');
  }
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const idx = decoded.indexOf(':');
  const user = idx === -1 ? '' : decoded.slice(0, idx);
  const pass = idx === -1 ? '' : decoded.slice(idx + 1);
  if (user !== ADMIN_USER || pass !== ADMIN_PASSWORD) {
    res.setHeader('WWW-Authenticate', 'Basic realm="WhatsApp Baileys Bridge"');
    return res.status(401).send('Invalid credentials');
  }
  next();
}

// Health check
app.get('/healthz', (req, res) => {
  res.json({ ok: true, devices: store.list().length });
});

// Web UI (protected)
app.get('/', requireAdminAuth, (req, res) => {
  res.sendFile(path.resolve('public/index.html'));
});

// Admin API (protected)
app.get('/admin/api/devices', requireAdminAuth, (req, res) => {
  const items = store.list().map((d) => manager.getDeviceSnapshot(d));
  res.json({ data: items });
});

app.post('/admin/api/devices', requireAdminAuth, async (req, res) => {
  try {
    const device = await store.upsert(req.body);
    if (device.enabled) manager.startDevice(device.device_id);
    res.json({ data: manager.getDeviceSnapshot(device) });
  } catch (err) {
    res.status(422).json({ message: err.message });
  }
});

app.put('/admin/api/devices/:deviceId', requireAdminAuth, async (req, res) => {
  try {
    const prevId = req.params.deviceId;
    if (!store.get(prevId)) return res.status(404).json({ message: 'Device not found' });
    const device = await store.upsert(req.body, prevId);
    if (prevId !== device.device_id) {
      await manager.stopDevice(prevId);
    }
    if (device.enabled) manager.startDevice(device.device_id);
    else await manager.stopDevice(device.device_id);
    res.json({ data: manager.getDeviceSnapshot(device) });
  } catch (err) {
    res.status(422).json({ message: err.message });
  }
});

app.post('/admin/api/devices/:deviceId/connect', requireAdminAuth, async (req, res) => {
  const device = store.get(req.params.deviceId);
  if (!device) return res.status(404).json({ message: 'Device not found' });
  await manager.startDevice(device.device_id);
  res.json({ data: manager.getDeviceSnapshot(device) });
});

app.post('/admin/api/devices/:deviceId/logout', requireAdminAuth, async (req, res) => {
  const device = store.get(req.params.deviceId);
  if (!device) return res.status(404).json({ message: 'Device not found' });
  await manager.logoutDevice(device.device_id);
  res.json({ data: manager.getDeviceSnapshot(device) });
});

app.delete('/admin/api/devices/:deviceId', requireAdminAuth, async (req, res) => {
  const device = store.get(req.params.deviceId);
  if (!device) return res.status(404).json({ message: 'Device not found' });
  await manager.removeDevice(device.device_id);
  res.json({ ok: true });
});

// Media file serving for Laravel DownloadWaMediaJob
app.get('/media/files/:deviceId/:mediaId', async (req, res) => {
  try {
    const item = await manager.getMediaFile(req.params.deviceId, req.params.mediaId);
    res.setHeader('Content-Type', item.mimetype);
    res.send(item.buffer);
  } catch {
    res.status(404).json({ message: 'Media not found' });
  }
});

// Solaris Device API auth middleware
function requireDeviceAuth(req, res, next) {
  const deviceId = req.header('X-Device-Id');
  const apiKey = req.header('X-Api-Key');
  const device = deviceId ? store.get(deviceId) : null;
  if (!device || device.api_key !== apiKey) {
    return res.status(401).json({ message: 'Invalid X-Device-Id or X-Api-Key' });
  }
  req.waDevice = device;
  req.waSession = manager.getOrCreateSession(device.device_id);
  next();
}

app.get('/me', requireDeviceAuth, (req, res) => {
  const d = req.waDevice;
  const s = req.waSession;
  res.json({
    data: {
      id: d.device_id,
      name: d.name,
      phone_number: s.phoneNumber,
      is_connected: s.isConnected,
      daily_used: s.dailyUsed,
      quota: null,
    },
  });
});

app.post('/me/connect', requireDeviceAuth, async (req, res) => {
  await manager.startDevice(req.waDevice.device_id);
  res.json({ message: 'Connecting' });
});

app.post('/me/logout', requireDeviceAuth, async (req, res) => {
  await manager.logoutDevice(req.waDevice.device_id);
  res.json({ message: 'Logged out' });
});

app.get('/me/qr', requireDeviceAuth, (req, res) => {
  const d = req.waDevice;
  const s = req.waSession;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  s.sseClients.add(res);
  if (!s.sock && !s.isConnecting) {
    manager.startDevice(d.device_id);
  }

  if (s.isConnected) {
    res.write(`data: ${JSON.stringify({ type: 'status', status: 'connected' })}\n\n`);
  } else if (s.lastQr) {
    res.write(`data: ${JSON.stringify({ type: 'qr', qr: s.lastQr })}\n\n`);
  }

  req.on('close', () => {
    s.sseClients.delete(res);
  });
});

app.post('/messages/send/text', requireDeviceAuth, async (req, res) => {
  const s = req.waSession;
  if (!s.sock || !s.isConnected) {
    return res.status(503).json({ message: 'WhatsApp device is not connected' });
  }
  const { to, message } = req.body;
  const sent = await s.sock.sendMessage(toJid(to), { text: String(message || '') });
  const messageId = sent?.key?.id || crypto.randomUUID();
  s.sentByApiIds.add(messageId);
  s.dailyUsed += 1;
  res.json({ data: { message_id: messageId } });
});

app.post('/media/upload/direct', requireDeviceAuth, upload.single('file'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ message: 'No file uploaded' });
  }
  const s = req.waSession;
  const uploadId = crypto.randomUUID();
  const filename = req.body?.filename || req.file.originalname;
  const mimetype = req.body?.mimetype || req.file.mimetype;
  s.uploads.set(uploadId, {
    buffer: req.file.buffer,
    filename,
    mimetype,
    size: req.file.size,
  });
  res.json({
    data: {
      upload_id: uploadId,
      filename,
      mimetype,
      size: req.file.size,
    },
  });
});

app.post('/media/upload/init-signed', requireDeviceAuth, (req, res) => {
  cleanupExpiredPendingUploads();
  const filename = String(req.body?.filename || 'file');
  const mimetype = String(req.body?.mimetype || 'application/octet-stream');
  const size = Math.max(0, Number(req.body?.size ?? req.body?.file_size ?? 0));
  const chunkSize = DEFAULT_CHUNK_SIZE;
  const totalChunks = Math.max(1, Math.ceil(size / chunkSize));
  const uploadId = crypto.randomUUID();
  const expiresAtMs = Date.now() + UPLOAD_TTL_MS;
  const expiresSec = Math.floor(expiresAtMs / 1000);
  const secret = process.env.UPLOAD_SIGNING_SECRET || req.waDevice.api_key;

  const chunks = [];
  for (let i = 0; i < totalChunks; i += 1) {
    const start = i * chunkSize;
    const end = size > 0 ? Math.min(size, (i + 1) * chunkSize) : chunkSize;
    const chunkBytes = end - start;
    const sig = signChunkUrl({ uploadId, index: i, expiresSec, secret });
    chunks.push({
      index: i,
      url: `/media/upload/${uploadId}/chunk?index=${i}&expires=${expiresSec}&sig=${sig}`,
      start,
      end,
      offset: start,
      size: chunkBytes,
    });
  }

  pendingUploads.set(uploadId, {
    uploadId,
    deviceId: req.waDevice.device_id,
    filename,
    mimetype,
    size,
    chunkSize,
    totalChunks,
    chunks: new Map(),
    expiresAt: expiresAtMs,
    secret,
  });

  res.json({
    data: {
      upload_id: uploadId,
      total_chunks: totalChunks,
      chunk_size: chunkSize,
      chunks,
      expires_at: expiresAtMs,
    },
  });
});

function parseChunkBody(req, res, next) {
  setUploadCorsHeaders(res);
  if (req.is('multipart/form-data')) {
    return upload.any()(req, res, next);
  }
  return rawChunkParser(req, res, next);
}

function handleChunkUpload(req, res) {
  setUploadCorsHeaders(res);
  const { uploadId } = req.params;
  const pending = pendingUploads.get(uploadId);
  if (!pending) {
    return res.status(404).json({ message: 'Upload session not found' });
  }
  if (Date.now() > pending.expiresAt) {
    pendingUploads.delete(uploadId);
    return res.status(410).json({ message: 'Upload session expired' });
  }

  const rawIndex = req.query.index ?? req.body?.index;
  const index = Number.parseInt(String(rawIndex), 10);
  if (!Number.isInteger(index) || index < 0 || index >= pending.totalChunks) {
    return res.status(400).json({ message: 'Invalid chunk index' });
  }

  const headerDeviceId = req.header('X-Device-Id');
  const headerApiKey = req.header('X-Api-Key');
  const device = headerDeviceId ? store.get(headerDeviceId) : null;
  const hasDeviceAuth = Boolean(
    device && device.device_id === pending.deviceId && device.api_key === headerApiKey
  );

  if (!hasDeviceAuth) {
    const expiresSec = req.query.expires;
    const sig = req.query.sig;
    const expiresMs = Number(expiresSec) * 1000;
    const validSig =
      Number.isFinite(expiresMs) &&
      Date.now() <= expiresMs &&
      verifyChunkSignature({ uploadId, index, expiresSec, sig, secret: pending.secret });
    if (!validSig) {
      return res.status(401).json({ message: 'Invalid or expired chunk signature' });
    }
  }

  const chunkBuffer = req.files?.[0]?.buffer ?? (Buffer.isBuffer(req.body) ? req.body : null);
  if (!chunkBuffer) {
    manager.addLog(
      pending.deviceId,
      'error',
      `Chunk ${index} rejected for ${uploadId}: no buffer (content-type=${req.header('content-type') || 'none'})`
    );
    return res.status(400).json({ message: 'No chunk data uploaded' });
  }
  if (pending.size > 0 && chunkBuffer.length === 0) {
    manager.addLog(
      pending.deviceId,
      'error',
      `Chunk ${index} rejected for ${uploadId}: 0 bytes received (expected total ${pending.size} bytes, content-type=${req.header('content-type') || 'none'}, content-length=${req.header('content-length') || 'none'})`
    );
    return res.status(400).json({ message: 'Empty chunk received' });
  }

  pending.chunks.set(index, chunkBuffer);
  manager.addLog(
    pending.deviceId,
    'info',
    `Chunk ${index + 1}/${pending.totalChunks} received for ${uploadId}: ${chunkBuffer.length} bytes (content-type=${req.header('content-type') || 'none'})`
  );

  res.json({
    data: {
      upload_id: uploadId,
      index,
      received: chunkBuffer.length,
      uploaded_chunks: pending.chunks.size,
      total_chunks: pending.totalChunks,
    },
  });
}

app.options('/media/upload/:uploadId/chunk', (req, res) => {
  setUploadCorsHeaders(res);
  res.sendStatus(204);
});
app.post('/media/upload/:uploadId/chunk', parseChunkBody, handleChunkUpload);
app.put('/media/upload/:uploadId/chunk', parseChunkBody, handleChunkUpload);

app.post('/media/upload/:uploadId/complete', requireDeviceAuth, (req, res) => {
  const { uploadId } = req.params;
  const pending = pendingUploads.get(uploadId);
  if (!pending || pending.deviceId !== req.waDevice.device_id) {
    return res.status(404).json({ message: 'Upload session not found' });
  }
  if (Date.now() > pending.expiresAt) {
    pendingUploads.delete(uploadId);
    return res.status(410).json({ message: 'Upload session expired' });
  }

  const missingChunks = [];
  const orderedBuffers = [];
  for (let i = 0; i < pending.totalChunks; i += 1) {
    const chunk = pending.chunks.get(i);
    if (!chunk) {
      missingChunks.push(i);
    } else {
      orderedBuffers.push(chunk);
    }
  }

  if (missingChunks.length > 0) {
    return res.status(422).json({
      message: 'Missing chunks',
      missing_chunks: missingChunks,
    });
  }

  const buffer = Buffer.concat(orderedBuffers);
  pendingUploads.delete(uploadId);

  req.waSession.uploads.set(uploadId, {
    buffer,
    filename: pending.filename,
    mimetype: pending.mimetype,
    size: buffer.length,
  });

  manager.addLog(req.waDevice.device_id, 'info', `Media upload completed: ${pending.filename} (${buffer.length} bytes, upload_id=${uploadId})`);

  res.json({
    data: {
      upload_id: uploadId,
      filename: pending.filename,
      mimetype: pending.mimetype,
      size: buffer.length,
    },
  });
});

app.post('/messages/send/media', requireDeviceAuth, async (req, res) => {
  const s = req.waSession;
  if (!s.sock || !s.isConnected) {
    return res.status(503).json({ message: 'WhatsApp device is not connected' });
  }
  const to = req.body?.to;
  const uploadId = req.body?.upload_id || req.body?.uploadId;
  const caption = req.body?.caption;
  const item = s.uploads.get(uploadId);
  if (!item) {
    manager.addLog(req.waDevice.device_id, 'error', `send/media failed: upload_id ${uploadId} not found`);
    return res.status(404).json({ message: 'Upload not found' });
  }

  let payload;
  if (item.mimetype.startsWith('image/')) {
    payload = { image: item.buffer, caption: caption || undefined, mimetype: item.mimetype };
  } else if (item.mimetype.startsWith('video/')) {
    payload = { video: item.buffer, caption: caption || undefined, mimetype: item.mimetype };
  } else if (item.mimetype.startsWith('audio/')) {
    payload = { audio: item.buffer, mimetype: item.mimetype };
  } else {
    payload = { document: item.buffer, fileName: item.filename, mimetype: item.mimetype, caption: caption || undefined };
  }

  try {
    const sent = await s.sock.sendMessage(toJid(to), payload);
    s.uploads.delete(uploadId);
    const messageId = sent?.key?.id || crypto.randomUUID();
    s.sentByApiIds.add(messageId);
    s.dailyUsed += 1;
    manager.addLog(req.waDevice.device_id, 'info', `Media sent to ${to}: ${item.filename} (id=${messageId})`);
    res.json({ data: { message_id: messageId } });
  } catch (err) {
    manager.addLog(req.waDevice.device_id, 'error', `send/media to ${to} failed: ${err.message}`);
    res.status(500).json({ message: err.message || 'Failed to send media' });
  }
});

app.post('/messages/typing/start', requireDeviceAuth, async (req, res) => {
  const s = req.waSession;
  if (s.sock && s.isConnected && req.body?.to) {
    await s.sock.sendPresenceUpdate(req.body.type || 'composing', toJid(req.body.to));
  }
  res.json({ message: 'OK' });
});

app.post('/messages/typing/stop', requireDeviceAuth, async (req, res) => {
  const s = req.waSession;
  if (s.sock && s.isConnected && req.body?.to) {
    await s.sock.sendPresenceUpdate('paused', toJid(req.body.to));
  }
  res.json({ message: 'OK' });
});

app.post('/messages/read', requireDeviceAuth, async (req, res) => {
  const s = req.waSession;
  if (s.sock && s.isConnected && req.body?.to && Array.isArray(req.body?.messageIds)) {
    const jid = toJid(req.body.to);
    const keys = req.body.messageIds.map((id) => ({ remoteJid: jid, id }));
    await s.sock.readMessages(keys);
  }
  res.json({ message: 'OK' });
});

app.get('/contacts/:phone/check', requireDeviceAuth, async (req, res) => {
  const s = req.waSession;
  if (!s.sock || !s.isConnected) {
    return res.status(503).json({ message: 'WhatsApp device is not connected' });
  }
  const phone = String(req.params.phone).replace(/\D/g, '');
  const results = await s.sock.onWhatsApp(phone);
  const match = results?.[0];
  if (!match?.exists) {
    return res.status(404).json({ message: 'Not on WhatsApp' });
  }
  res.json({ data: { phone, jid: match.jid } });
});

app.get('/contacts/:phone/profile-picture', requireDeviceAuth, async (req, res) => {
  const url = await manager.fetchProfilePicCached(req.waDevice.device_id, req.params.phone);
  res.json({ data: { url } });
});

app.post('/contacts/profile-pictures', requireDeviceAuth, async (req, res) => {
  const phones = Array.isArray(req.body?.phones) ? req.body.phones : [];
  const entries = await Promise.all(
    phones.map(async (phone) => [phone, await manager.fetchProfilePicCached(req.waDevice.device_id, phone)])
  );
  res.json({ data: Object.fromEntries(entries) });
});

app.get('/history', requireDeviceAuth, (req, res) => {
  const s = req.waSession;
  const limit = Math.min(Math.max(Number(req.query.limit || 500), 1), 500);
  const offset = Math.max(Number(req.query.cursor || 0), 0);
  const slice = s.historyItems.slice(offset, offset + limit);
  const nextOffset = offset + slice.length;
  const hasMore = nextOffset < s.historyItems.length;

  res.json({
    data: { items: slice },
    meta: {
      has_more: hasMore,
      next_cursor: hasMore ? String(nextOffset) : null,
      sync_id: s.historySyncId,
      total_items: s.historyItems.length,
    },
  });
});

app.listen(PORT, HOST, () => {
  console.log(`[whatsapp-baileys-bridge] Multi-device bridge listening on http://${HOST}:${PORT}`);
  console.log(`[whatsapp-baileys-bridge] Web UI: http://${HOST}:${PORT}/ (user: ${ADMIN_USER})`);
  manager.startAllEnabled();
  setInterval(() => manager.cleanupMediaCache(), 6 * 3600 * 1000);
  setInterval(cleanupExpiredPendingUploads, 15 * 60 * 1000);
});
