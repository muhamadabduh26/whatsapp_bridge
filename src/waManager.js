import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import Redis from 'ioredis';
import pino from 'pino';
import QRCode from 'qrcode';
import qrcodeTerminal from 'qrcode-terminal';
import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';

const EXT_MAP = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'video/mp4': '.mp4',
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'application/pdf': '.pdf',
};

export function toJid(phoneOrJid) {
  if (!phoneOrJid) return '';
  if (String(phoneOrJid).includes('@')) return String(phoneOrJid);
  const digits = String(phoneOrJid).replace(/\D/g, '');
  return `${digits}@s.whatsapp.net`;
}

export function jidToPhone(jid) {
  if (!jid) return null;
  return String(jid).split('@')[0].split(':')[0].replace(/\D/g, '') || null;
}

function safeId(deviceId) {
  return String(deviceId).replace(/[^a-zA-Z0-9_-]/g, '_');
}

function unwrapMessage(raw) {
  let m = raw;
  for (let i = 0; i < 5 && m; i++) {
    if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
    else if (m.viewOnceMessage?.message) m = m.viewOnceMessage.message;
    else if (m.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;
    else if (m.viewOnceMessageV2Extension?.message) m = m.viewOnceMessageV2Extension.message;
    else if (m.documentWithCaptionMessage?.message) m = m.documentWithCaptionMessage.message;
    else if (m.editedMessage?.message) m = m.editedMessage.message;
    else break;
  }
  return m || {};
}

function extractMessageContent(msg) {
  const m = unwrapMessage(msg.message);
  const keys = Object.keys(m).filter((k) => k !== 'messageContextInfo');
  if (keys.length === 0) return null;
  if (m.protocolMessage || m.senderKeyDistributionMessage || m.reactionMessage) return null;

  if (m.conversation) return { type: 'text', text: m.conversation, caption: null, mediaPart: null };
  if (m.extendedTextMessage?.text) return { type: 'text', text: m.extendedTextMessage.text, caption: null, mediaPart: null };
  if (m.imageMessage) return { type: 'image', text: null, caption: m.imageMessage.caption || null, mediaPart: m.imageMessage };
  if (m.videoMessage) return { type: 'video', text: null, caption: m.videoMessage.caption || null, mediaPart: m.videoMessage };
  if (m.audioMessage) return { type: 'audio', text: null, caption: null, mediaPart: m.audioMessage };
  if (m.documentMessage) return { type: 'document', text: null, caption: m.documentMessage.caption || null, mediaPart: m.documentMessage };
  if (m.stickerMessage) return { type: 'sticker', text: null, caption: null, mediaPart: m.stickerMessage };
  return { type: 'text', text: `[Unsupported message type: ${keys.join(', ')}]`, caption: null, mediaPart: null };
}

export class WaManager {
  constructor({ store, authRoot, mediaRoot, logLevel = 'error', mediaTtlHours = 168 }) {
    this.store = store;
    this.authRoot = path.resolve(authRoot);
    this.mediaRoot = path.resolve(mediaRoot);
    this.logger = pino({ level: logLevel });
    this.mediaTtlMs = Number(mediaTtlHours || 168) * 3600 * 1000;
    this.sessions = new Map();
    this.redisClients = new Map();
  }

  getOrCreateSession(deviceId) {
    let s = this.sessions.get(deviceId);
    if (!s) {
      s = {
        deviceId,
        sock: null,
        isConnected: false,
        isConnecting: false,
        lastQr: null,
        lastQrDataUrl: null,
        phoneNumber: null,
        dailyUsed: 0,
        lastError: null,
        sseClients: new Set(),
        sentByApiIds: new Set(),
        uploads: new Map(),
        incomingMedia: new Map(),
        profilePicCache: new Map(),
        webhookQueue: Promise.resolve(),
        logs: [],
        reconnectTimer: null,
        stoppedManually: false,
        lidToPn: new Map(),
        historySyncId: null,
        historyItems: [],
        historyBatchSeq: 0,
        historyStarted: false,
      };
      this.sessions.set(deviceId, s);
    }
    return s;
  }

  addLog(deviceId, level, message) {
    const s = this.getOrCreateSession(deviceId);
    const entry = { ts: new Date().toISOString(), level, message };
    s.logs.push(entry);
    if (s.logs.length > 60) s.logs.shift();
    const prefix = `[${deviceId}]`;
    if (level === 'error') console.error(prefix, message);
    else console.log(prefix, message);
  }

  broadcastSse(deviceId, payload) {
    const s = this.getOrCreateSession(deviceId);
    const data = `data: ${JSON.stringify(payload)}\n\n`;
    for (const res of s.sseClients) {
      res.write(data);
    }
  }

  authDirFor(deviceId) {
    return path.join(this.authRoot, safeId(deviceId));
  }

  mediaDirFor(deviceId) {
    return path.join(this.mediaRoot, safeId(deviceId));
  }

  getRedisClient(redisCfg) {
    const key = `${redisCfg.host}:${redisCfg.port}:${redisCfg.username || ''}:${redisCfg.password || ''}`;
    let client = this.redisClients.get(key);
    if (!client) {
      client = new Redis({
        host: redisCfg.host || '127.0.0.1',
        port: Number(redisCfg.port || 6379),
        username: redisCfg.username || undefined,
        password: redisCfg.password || undefined,
        lazyConnect: true,
        maxRetriesPerRequest: 2,
      });
      client.on('error', (err) => {
        console.error(`[redis ${key}]`, err.message);
      });
      this.redisClients.set(key, client);
    }
    return client;
  }

  dispatchEvent(deviceId, event, data) {
    const s = this.getOrCreateSession(deviceId);
    s.webhookQueue = s.webhookQueue.then(async () => {
      const device = this.store.get(deviceId);
      if (!device) return;

      const payloadObj = {
        event,
        device_id: device.device_id,
        phone_number: s.phoneNumber,
        timestamp: new Date().toISOString(),
        data,
      };
      const body = JSON.stringify(payloadObj);

      if (device.transport === 'redis') {
        try {
          const client = this.getRedisClient(device.redis);
          if (client.status === 'wait') await client.connect();
          const receivers = await client.publish(device.redis.channel, body);
          this.addLog(deviceId, 'info', `redis PUBLISH ${event} -> ${device.redis.channel} (${receivers} subscribers)`);
        } catch (err) {
          this.addLog(deviceId, 'error', `redis PUBLISH ${event} failed: ${err.message}`);
        }
        return;
      }

      if (!device.webhook_url) {
        this.addLog(deviceId, 'error', `webhook skipped (${event}): webhook_url is empty`);
        return;
      }

      const headers = { 'Content-Type': 'application/json' };
      if (device.webhook_secret) {
        const sig = crypto.createHmac('sha256', device.webhook_secret).update(body).digest('hex');
        headers['X-Webhook-Signature'] = `sha256=${sig}`;
      }

      try {
        const res = await fetch(device.webhook_url, {
          method: 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) {
          const txt = await res.text();
          this.addLog(deviceId, 'error', `webhook ${event} -> HTTP ${res.status}: ${txt.slice(0, 200)}`);
        } else {
          this.addLog(deviceId, 'info', `webhook ${event} -> HTTP ${res.status} OK`);
        }
      } catch (err) {
        const detail = err.cause?.code || err.cause?.message || err.message;
        this.addLog(deviceId, 'error', `webhook ${event} (${device.webhook_url}) failed: ${detail}`);
      }
    });
    return s.webhookQueue;
  }

  async startAllEnabled() {
    for (const device of this.store.list()) {
      if (device.enabled) {
        this.startDevice(device.device_id);
      }
    }
  }

  async resolvePhone(sock, s, remoteJid, altJid = null) {
    if (!remoteJid.endsWith('@lid')) {
      return jidToPhone(remoteJid);
    }
    if (altJid) {
      const pn = jidToPhone(altJid);
      if (pn) {
        s.lidToPn.set(remoteJid, pn);
        return pn;
      }
    }
    if (s.lidToPn.has(remoteJid)) {
      return s.lidToPn.get(remoteJid);
    }
    if (sock.signalRepository?.lidMapping?.getPNForLID) {
      try {
        const pnJid = await sock.signalRepository.lidMapping.getPNForLID(remoteJid);
        const pn = jidToPhone(pnJid);
        if (pn) {
          s.lidToPn.set(remoteJid, pn);
          return pn;
        }
      } catch {
        // ignore
      }
    }
    return jidToPhone(remoteJid);
  }

  async startDevice(deviceId) {
    const device = this.store.get(deviceId);
    if (!device) throw new Error(`Device [${deviceId}] not found`);

    const s = this.getOrCreateSession(deviceId);
    if (s.reconnectTimer) {
      clearTimeout(s.reconnectTimer);
      s.reconnectTimer = null;
    }
    if (s.isConnecting || s.sock) return;

    s.isConnecting = true;
    s.stoppedManually = false;
    s.lastError = null;

    try {
      const authDir = this.authDirFor(deviceId);
      await fs.mkdir(authDir, { recursive: true });
      const { state: authState, saveCreds } = await useMultiFileAuthState(authDir);
      const { version } = await fetchLatestBaileysVersion();

      const sock = makeWASocket({
        version,
        auth: authState,
        logger: this.logger,
        printQRInTerminal: false,
        syncFullHistory: true,
      });

      s.sock = sock;

      sock.ev.on('creds.update', saveCreds);

      sock.ev.on('messaging-history.set', async ({ contacts, messages, syncType, progress, isLatest }) => {
        try {
          // Learn LID -> PN mappings from contacts first
          for (const c of contacts || []) {
            if (c?.id?.endsWith('@lid') && c?.phoneNumber) {
              s.lidToPn.set(c.id, jidToPhone(c.phoneNumber));
            } else if (c?.lid && c?.id?.endsWith('@s.whatsapp.net')) {
              s.lidToPn.set(c.lid, jidToPhone(c.id));
            }
          }

          if (!s.historySyncId) {
            s.historySyncId = crypto.randomUUID();
            s.historyBatchSeq = 0;
            s.historyItems = [];
            s.historyStarted = false;
          }

          const batchItems = [];
          for (const c of contacts || []) {
            const jid = c?.id || '';
            if (!jid || jid.endsWith('@g.us') || jid === 'status@broadcast') continue;
            const phone = jid.endsWith('@lid') ? (s.lidToPn.get(jid) || jidToPhone(c.phoneNumber)) : jidToPhone(jid);
            if (!phone) continue;
            batchItems.push({
              event: 'contact.updated',
              data: {
                phone,
                name: c.name || c.notify || null,
                lid: jid.endsWith('@lid') ? jid : (c.lid || null),
              },
            });
          }

          for (const msg of messages || []) {
            const remoteJid = msg.key?.remoteJid || '';
            if (!remoteJid || remoteJid === 'status@broadcast' || remoteJid.endsWith('@g.us')) continue;
            const messageId = msg.key?.id;
            if (!messageId) continue;
            const extracted = extractMessageContent(msg);
            if (!extracted) continue;

            const phone = await this.resolvePhone(sock, s, remoteJid, msg.key?.remoteJidAlt || msg.key?.senderPn);
            if (!phone) continue;
            const ts = Number(msg.messageTimestamp || Math.floor(Date.now() / 1000));

            if (msg.key?.fromMe) {
              batchItems.push({
                event: 'message.sent_from_device',
                data: {
                  message_id: messageId,
                  to: phone,
                  type: extracted.type,
                  text: extracted.text,
                  caption: extracted.caption,
                  timestamp: ts,
                },
              });
            } else {
              batchItems.push({
                event: 'message.received',
                data: {
                  message_id: messageId,
                  from: phone,
                  from_lid: remoteJid.endsWith('@lid') ? remoteJid : null,
                  from_name: msg.pushName || null,
                  type: extracted.type,
                  text: extracted.text,
                  caption: extracted.caption,
                  media: null,
                  timestamp: ts,
                },
              });
            }
          }

          if (!s.historyStarted) {
            s.historyStarted = true;
            await this.dispatchEvent(deviceId, 'history.sync_started', {
              sync_id: s.historySyncId,
            });
          }

          // Store up to 5000 items for /history recovery endpoint
          for (const item of batchItems) {
            if (s.historyItems.length < 5000) s.historyItems.push(item);
          }

          // Push in chunks of 200 to Laravel webhook/redis
          const CHUNK = 200;
          for (let i = 0; i < batchItems.length; i += CHUNK) {
            s.historyBatchSeq += 1;
            await this.dispatchEvent(deviceId, 'message.history', {
              sync_id: s.historySyncId,
              sync_type: String(syncType ?? 'recent'),
              progress: typeof progress === 'number' ? progress : null,
              batch: s.historyBatchSeq,
              items: batchItems.slice(i, i + CHUNK),
            });
          }

          this.addLog(deviceId, 'info', `History batch: ${batchItems.length} items (progress=${progress ?? '?'}, isLatest=${Boolean(isLatest)})`);

          if (isLatest || progress === 100) {
            await this.dispatchEvent(deviceId, 'history.sync_completed', {
              sync_id: s.historySyncId,
              status: 'completed',
              total_items: s.historyItems.length,
            });
          }
        } catch (err) {
          this.addLog(deviceId, 'error', `History sync error: ${err.message}`);
        }
      });

      sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          s.lastQr = qr;
          s.isConnected = false;
          try {
            s.lastQrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 1 });
          } catch {
            s.lastQrDataUrl = null;
          }
          this.addLog(deviceId, 'info', 'QR code updated (waiting for scan)');
          if (process.env.PRINT_QR_TERMINAL === 'true') {
            qrcodeTerminal.generate(qr, { small: true });
          }
          this.broadcastSse(deviceId, { type: 'qr', qr });
        }

        if (connection === 'open') {
          s.isConnected = true;
          s.isConnecting = false;
          s.lastQr = null;
          s.lastQrDataUrl = null;
          s.lastError = null;
          s.phoneNumber = jidToPhone(sock.user?.id);
          this.addLog(deviceId, 'info', `Connected as +${s.phoneNumber}`);
          this.broadcastSse(deviceId, { type: 'status', status: 'connected' });
        }

        if (connection === 'close') {
          s.isConnected = false;
          s.isConnecting = false;
          s.sock = null;
          const statusCode = lastDisconnect?.error?.output?.statusCode;
          const loggedOut = statusCode === DisconnectReason.loggedOut;
          s.lastError = `Closed (code=${statusCode || 'unknown'})`;
          this.addLog(deviceId, 'info', `Connection closed (code=${statusCode}, loggedOut=${loggedOut})`);
          this.broadcastSse(deviceId, { type: 'status', status: 'disconnected' });

          if (loggedOut) {
            await fs.rm(authDir, { recursive: true, force: true });
            s.phoneNumber = null;
            s.lastQr = null;
            s.lastQrDataUrl = null;
          } else if (!s.stoppedManually && this.store.get(deviceId)?.enabled) {
            s.reconnectTimer = setTimeout(() => this.startDevice(deviceId), 3000);
          }
        }
      });

      sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;

        for (const msg of messages) {
          const remoteJid = msg.key.remoteJid || '';
          if (!remoteJid || remoteJid === 'status@broadcast' || remoteJid.endsWith('@g.us')) continue;

          const messageId = msg.key.id;
          if (!messageId) continue;

          const extracted = extractMessageContent(msg);
          if (!extracted) continue;

          if (msg.key.fromMe) {
            if (s.sentByApiIds.has(messageId)) {
              s.sentByApiIds.delete(messageId);
              continue;
            }
            const toLid = remoteJid.endsWith('@lid') ? remoteJid : null;
            const toPhone = await this.resolvePhone(sock, s, remoteJid, msg.key.remoteJidAlt || msg.key.senderPn);
            await this.dispatchEvent(deviceId, 'message.sent_from_device', {
              message_id: messageId,
              to: toPhone,
              to_lid: toLid,
              type: extracted.type,
              text: extracted.text,
              caption: extracted.caption,
              timestamp: Number(msg.messageTimestamp || Math.floor(Date.now() / 1000)),
            });
            continue;
          }

          let media = null;
          if (extracted.mediaPart) {
            try {
              const buffer = await downloadMediaMessage(msg, 'buffer', {});
              const mediaId = crypto.randomUUID();
              const mimetype = (extracted.mediaPart.mimetype || 'application/octet-stream').split(';')[0].trim();
              const filename = extracted.mediaPart.fileName || `${mediaId}${EXT_MAP[mimetype] || ''}`;
              const mediaDir = this.mediaDirFor(deviceId);
              await fs.mkdir(mediaDir, { recursive: true });
              await fs.writeFile(path.join(mediaDir, mediaId), buffer);
              await fs.writeFile(path.join(mediaDir, `${mediaId}.json`), JSON.stringify({ mimetype, filename }));
              s.incomingMedia.set(mediaId, { buffer, mimetype, filename });

              const thumbBuf = extracted.mediaPart.jpegThumbnail;
              const thumbnail = thumbBuf
                ? `data:image/jpeg;base64,${Buffer.from(thumbBuf).toString('base64')}`
                : null;

              media = {
                thumbnail,
                mimetype,
                original_filename: filename,
                url: `/media/files/${encodeURIComponent(deviceId)}/${mediaId}`,
              };
            } catch (err) {
              this.addLog(deviceId, 'error', `Media download failed: ${err.message}`);
            }
          }

          const fromLid = remoteJid.endsWith('@lid') ? remoteJid : null;
          const fromPhone = await this.resolvePhone(sock, s, remoteJid, msg.key.remoteJidAlt || msg.key.senderPn);

          await this.dispatchEvent(deviceId, 'message.received', {
            message_id: messageId,
            from: fromPhone,
            from_lid: fromLid,
            from_name: msg.pushName || null,
            type: extracted.type,
            text: extracted.text,
            caption: extracted.caption,
            media,
            timestamp: Number(msg.messageTimestamp || Math.floor(Date.now() / 1000)),
          });
        }
      });

      sock.ev.on('messages.update', async (updates) => {
        const statusMap = { 2: 'sent', 3: 'delivered', 4: 'read' };
        for (const item of updates) {
          const code = item.update?.status;
          if (!code || !statusMap[code]) continue;
          await this.dispatchEvent(deviceId, 'message.status', {
            message_id: item.key.id,
            to: jidToPhone(item.key.remoteJid),
            status: statusMap[code],
            status_code: code,
          });
        }
      });
    } catch (err) {
      s.isConnecting = false;
      s.sock = null;
      s.lastError = err.message;
      this.addLog(deviceId, 'error', `Failed to start socket: ${err.message}`);
    }
  }

  async stopDevice(deviceId) {
    const s = this.sessions.get(deviceId);
    if (!s) return;
    s.stoppedManually = true;
    if (s.reconnectTimer) {
      clearTimeout(s.reconnectTimer);
      s.reconnectTimer = null;
    }
    if (s.sock) {
      try {
        s.sock.end(new Error('Stopped'));
      } catch {
        // ignore
      }
      s.sock = null;
    }
    s.isConnected = false;
    s.isConnecting = false;
  }

  async logoutDevice(deviceId) {
    const s = this.getOrCreateSession(deviceId);
    s.stoppedManually = true;
    if (s.reconnectTimer) {
      clearTimeout(s.reconnectTimer);
      s.reconnectTimer = null;
    }
    if (s.sock) {
      try {
        await s.sock.logout();
      } catch {
        // ignore
      }
      s.sock = null;
    }
    s.isConnected = false;
    s.isConnecting = false;
    s.lastQr = null;
    s.lastQrDataUrl = null;
    s.phoneNumber = null;
    await fs.rm(this.authDirFor(deviceId), { recursive: true, force: true });
    this.broadcastSse(deviceId, { type: 'status', status: 'disconnected' });
    this.addLog(deviceId, 'info', 'Logged out and auth cleared');
  }

  async removeDevice(deviceId) {
    await this.stopDevice(deviceId);
    this.sessions.delete(deviceId);
    await this.store.remove(deviceId);
    await fs.rm(this.authDirFor(deviceId), { recursive: true, force: true });
    await fs.rm(this.mediaDirFor(deviceId), { recursive: true, force: true });
  }

  async fetchProfilePicCached(deviceId, phone) {
    const s = this.getOrCreateSession(deviceId);
    const cached = s.profilePicCache.get(phone);
    if (cached && cached.expiresAt > Date.now()) return cached.url;
    if (!s.sock || !s.isConnected) return null;
    try {
      const url = await Promise.race([
        s.sock.profilePictureUrl(toJid(phone), 'image'),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 1500)),
      ]);
      s.profilePicCache.set(phone, { url: url || null, expiresAt: Date.now() + 5 * 60 * 1000 });
      return url || null;
    } catch {
      s.profilePicCache.set(phone, { url: null, expiresAt: Date.now() + 60 * 1000 });
      return null;
    }
  }

  async getMediaFile(deviceId, mediaId) {
    const s = this.getOrCreateSession(deviceId);
    const id = path.basename(mediaId);
    let item = s.incomingMedia.get(id);
    if (!item) {
      const dir = this.mediaDirFor(deviceId);
      const meta = JSON.parse(await fs.readFile(path.join(dir, `${id}.json`), 'utf8'));
      const buffer = await fs.readFile(path.join(dir, id));
      item = { buffer, mimetype: meta.mimetype, filename: meta.filename };
    }
    return item;
  }

  getDeviceSnapshot(device) {
    const s = this.getOrCreateSession(device.device_id);
    return {
      ...device,
      status: s.isConnected ? 'connected' : s.lastQr ? 'qr' : s.isConnecting ? 'connecting' : 'disconnected',
      is_connected: s.isConnected,
      phone_number: s.phoneNumber,
      daily_used: s.dailyUsed,
      qr_data_url: s.lastQrDataUrl,
      last_error: s.lastError,
      logs: s.logs.slice(-20),
    };
  }

  async cleanupMediaCache() {
    const cutoff = Date.now() - this.mediaTtlMs;
    try {
      const deviceDirs = await fs.readdir(this.mediaRoot, { withFileTypes: true });
      for (const d of deviceDirs) {
        if (!d.isDirectory()) continue;
        const dirPath = path.join(this.mediaRoot, d.name);
        const files = await fs.readdir(dirPath, { withFileTypes: true });
        for (const f of files) {
          if (!f.isFile()) continue;
          const filePath = path.join(dirPath, f.name);
          const stat = await fs.stat(filePath);
          if (stat.mtimeMs < cutoff) {
            await fs.unlink(filePath).catch(() => {});
          }
        }
      }
    } catch {
      // mediaRoot might not exist yet
    }
  }
}
