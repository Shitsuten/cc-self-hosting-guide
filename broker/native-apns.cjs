'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http2 = require('node:http2');
const path = require('node:path');

const BASE = process.env.APNS_DATA_DIR || __dirname;
const CONFIG_FILE = path.join(BASE, 'apns-config.json');
const DEVICES_FILE = path.join(BASE, 'apns-devices.json');
const ALLOWED_TOPICS = new Set(
  (process.env.APNS_ALLOWED_TOPICS || 'uk.satyricon.ribose')
    .split(',').map(value => value.trim()).filter(Boolean)
);
const TOKEN_TTL_SECONDS = 50 * 60;

const cachedProviderTokens = new Map();

function loadJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}

function saveJSON(file, value) {
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

function normalizeChannelId(value) {
  const channelId = String(value || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(channelId)) {
    throw new Error('invalid native push channel identifier');
  }
  return channelId;
}

function normalizeProvider(provider) {
  if (!provider || typeof provider !== 'object') return null;
  const keyPath = path.resolve(BASE, provider.keyPath || 'AuthKey.p8');
  if (!provider.teamId || !provider.keyId || !fs.existsSync(keyPath)) return null;
  const topics = Array.isArray(provider.topics)
    ? provider.topics.map(String)
    : provider.topic
      ? [String(provider.topic)]
      : [];
  const environment = provider.environment === 'production'
    ? 'production'
    : provider.environment === 'sandbox'
      ? 'sandbox'
      : null;
  return {
    teamId: String(provider.teamId),
    keyId: String(provider.keyId),
    keyPath,
    topics,
    environment,
  };
}

function loadProviders() {
  const config = loadJSON(CONFIG_FILE, null);
  if (!config) return [];
  if (Array.isArray(config.providers)) {
    return config.providers.map(normalizeProvider).filter(Boolean);
  }
  const legacy = normalizeProvider(config);
  return legacy ? [legacy] : [];
}

function providerForDevice(providers, device) {
  const topic = String(device.bundle_id || '');
  const environment = device.environment === 'production' ? 'production' : 'sandbox';
  return providers.find(provider => (
    (!provider.environment || provider.environment === environment)
    && (!provider.topics.length || provider.topics.includes(topic))
  )) || null;
}

function providerToken(config) {
  const now = Math.floor(Date.now() / 1000);
  const cacheKey = `${config.keyId}:${config.keyPath}`;
  const cached = cachedProviderTokens.get(cacheKey);
  if (cached && now - cached.issuedAt < TOKEN_TTL_SECONDS) {
    return cached.token;
  }
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', kid: config.keyId })).toString('base64url');
  const claims = Buffer.from(JSON.stringify({ iss: config.teamId, iat: now })).toString('base64url');
  const signingInput = `${header}.${claims}`;
  const signature = crypto.sign('sha256', Buffer.from(signingInput), {
    key: fs.readFileSync(config.keyPath),
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url');
  const token = `${signingInput}.${signature}`;
  cachedProviderTokens.set(cacheKey, { token, issuedAt: now });
  return token;
}

function registerDevice(registration) {
  const deviceToken = String(registration.device_token || '').toLowerCase();
  const bundleId = String(registration.bundle_id || '');
  const environment = registration.environment === 'production' ? 'production' : 'sandbox';
  const channelId = normalizeChannelId(registration.channel_id);
  if (!/^[0-9a-f]{64,}$/.test(deviceToken)) throw new Error('invalid APNs device token');
  if (!ALLOWED_TOPICS.has(bundleId)) throw new Error('unexpected bundle identifier');

  const devices = loadJSON(DEVICES_FILE, []);
  const entry = {
    device_token: deviceToken,
    bundle_id: bundleId,
    environment,
    channel_id: channelId,
    app_version: registration.app_version || null,
    device_name: registration.device_name || null,
    locale: registration.locale || null,
    time_zone: registration.time_zone || null,
    updated_at: new Date().toISOString(),
  };
  const existingIndex = devices.findIndex(device => (
    device.device_token === deviceToken && device.bundle_id === bundleId
  ));
  if (existingIndex >= 0) devices[existingIndex] = entry;
  else devices.push(entry);
  saveJSON(DEVICES_FILE, devices);
  return {
    ok: true,
    configured: loadProviders().length > 0,
    devices: devices.filter(device => device.channel_id === channelId).length,
    channel_id: channelId,
  };
}

function payloadFor(message) {
  const aps = {};
  if (!message.silent) {
    aps.alert = { title: message.title || 'Ribose', body: message.body || '' };
    aps.sound = 'default';
  }
  if (message.notification_style === 'communication' || message.image_url) {
    aps['mutable-content'] = 1;
  }
  if (message.thread_id) aps['thread-id'] = String(message.thread_id);
  if (message.category) aps.category = String(message.category);
  const badge = Number(message.badge);
  if (Number.isInteger(badge) && badge >= 0) aps.badge = badge;
  if (message.silent || message.command) aps['content-available'] = 1;
  return {
    aps,
    url: message.url || 'satyricon://open',
    command: message.command || undefined,
    event_type: message.event_type || undefined,
    entity_id: message.entity_id || undefined,
    notification_style: message.notification_style || undefined,
    sender_name: message.sender_name || undefined,
    sender_avatar_url: message.sender_avatar_url || undefined,
    conversation_id: message.conversation_id || undefined,
    image_url: message.image_url || undefined,
  };
}

function sendToDevice(device, message, config) {
  const host = device.environment === 'production'
    ? 'api.push.apple.com'
    : 'api.sandbox.push.apple.com';
  return new Promise(resolve => {
    const client = http2.connect(`https://${host}`);
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      client.close();
      resolve(result);
    };
    client.setTimeout(12_000, () => finish({ ok: false, status: 0, reason: 'timeout' }));
    client.on('error', error => finish({ ok: false, status: 0, reason: error.message }));
    const request = client.request({
      ':method': 'POST',
      ':path': `/3/device/${device.device_token}`,
      authorization: `bearer ${providerToken(config)}`,
      'apns-topic': device.bundle_id,
      'apns-push-type': message.silent ? 'background' : 'alert',
      'apns-priority': message.silent ? '5' : '10',
      'apns-expiration': '0',
    });
    let status = 0;
    let responseBody = '';
    request.setEncoding('utf8');
    request.on('response', headers => { status = Number(headers[':status'] || 0); });
    request.on('data', chunk => { responseBody += chunk; });
    request.on('end', () => {
      let reason = '';
      try { reason = JSON.parse(responseBody).reason || ''; } catch {}
      finish({ ok: status === 200, status, reason });
    });
    request.on('error', error => finish({ ok: false, status: 0, reason: error.message }));
    request.end(JSON.stringify(payloadFor(message)));
  });
}

async function sendNativePush(message) {
  const providers = loadProviders();
  const channelId = normalizeChannelId(message.channel_id);
  const devices = loadJSON(DEVICES_FILE, []);
  const selected = devices.filter(device => device.channel_id === channelId);
  if (!providers.length) return { configured: false, sent: 0, failed: 0, devices: selected.length, channel_id: channelId };
  if (!selected.length) return { configured: true, sent: 0, failed: 0, devices: 0, channel_id: channelId };

  const invalidTokens = new Set();
  let sent = 0;
  let failed = 0;
  const errors = {};
  for (const device of selected) {
    const provider = providerForDevice(providers, device);
    const result = provider
      ? await sendToDevice(device, message, provider)
      : { ok: false, status: 0, reason: 'NoProviderConfigured' };
    if (result.ok) sent += 1;
    else {
      failed += 1;
      const reason = result.reason || (result.status ? `HTTP ${result.status}` : 'connection error');
      errors[reason] = (errors[reason] || 0) + 1;
    }
    if (result.status === 410 || (result.status === 400 && ['BadDeviceToken', 'DeviceTokenNotForTopic'].includes(result.reason))) {
      invalidTokens.add(`${device.bundle_id}:${device.device_token}`);
    }
  }
  const survivors = devices.filter(device => !invalidTokens.has(`${device.bundle_id}:${device.device_token}`));
  if (survivors.length !== devices.length) saveJSON(DEVICES_FILE, survivors);
  return {
    configured: true,
    sent,
    failed,
    devices: survivors.filter(device => device.channel_id === channelId).length,
    channel_id: channelId,
    errors,
  };
}

module.exports = { registerDevice, sendNativePush };
