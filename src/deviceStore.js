import fs from 'node:fs/promises';
import path from 'node:path';

export class DeviceStore {
  constructor(dataDir) {
    this.dataDir = path.resolve(dataDir);
    this.filePath = path.join(this.dataDir, 'devices.json');
    this.devices = new Map();
  }

  async init(seedDevice) {
    await fs.mkdir(this.dataDir, { recursive: true });
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : [];
      for (const item of list) {
        if (item?.device_id) {
          this.devices.set(item.device_id, this.normalize(item));
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      if (seedDevice?.device_id) {
        this.devices.set(seedDevice.device_id, this.normalize(seedDevice));
        await this.save();
      }
    }
  }

  normalize(input) {
    const transport = input.transport === 'redis' ? 'redis' : 'url';
    return {
      device_id: String(input.device_id).trim(),
      api_key: String(input.api_key || '').trim(),
      name: String(input.name || input.device_id).trim(),
      enabled: input.enabled !== false,
      transport,
      webhook_url: String(input.webhook_url || '').trim(),
      webhook_secret: String(input.webhook_secret || '').trim(),
      redis: {
        host: String(input.redis?.host || '127.0.0.1').trim(),
        port: Number(input.redis?.port || 6379),
        username: String(input.redis?.username || '').trim(),
        password: String(input.redis?.password || '').trim(),
        channel: String(input.redis?.channel || `wa:inbound:${input.device_id}`).trim(),
      },
    };
  }

  async save() {
    const list = Array.from(this.devices.values());
    await fs.writeFile(this.filePath, JSON.stringify(list, null, 2), 'utf8');
  }

  list() {
    return Array.from(this.devices.values());
  }

  get(deviceId) {
    return this.devices.get(deviceId) || null;
  }

  async upsert(input, originalDeviceId = null) {
    const normalized = this.normalize(input);
    if (!normalized.device_id || !normalized.api_key) {
      throw new Error('device_id and api_key are required');
    }
    if (originalDeviceId && originalDeviceId !== normalized.device_id) {
      this.devices.delete(originalDeviceId);
    }
    this.devices.set(normalized.device_id, normalized);
    await this.save();
    return normalized;
  }

  async remove(deviceId) {
    const existed = this.devices.delete(deviceId);
    if (existed) await this.save();
    return existed;
  }
}
