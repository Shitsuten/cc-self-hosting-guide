'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const nativeApns = require('./native-apns.cjs');

const BASE = process.env.APNS_DATA_DIR || __dirname;
const CHANNELS_FILE = path.join(BASE, 'apns-channels.json');
const HOST = process.env.APNS_BROKER_HOST || '127.0.0.1';
const PORT = Number(process.env.APNS_BROKER_PORT || 3600);

function channelForRequest(req) {
  const match = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  const presentedHash = crypto.createHash('sha256').update(match[1]).digest('hex');
  let channels = [];
  try {
    const stored = JSON.parse(fs.readFileSync(CHANNELS_FILE, 'utf8'));
    channels = Array.isArray(stored) ? stored : stored.channels || [];
  } catch {}
  for (const channel of channels) {
    const storedHash = String(channel.token_hash || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(storedHash)) continue;
    if (crypto.timingSafeEqual(Buffer.from(storedHash, 'hex'), Buffer.from(presentedHash, 'hex'))) {
      return String(channel.id || '');
    }
  }
  return null;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      if (data.length > 64 * 1024) reject(new Error('request body is too large'));
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

http.createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  const pathName = new URL(req.url, 'http://localhost').pathname;
  const channelId = channelForRequest(req);
  if (!channelId) {
    res.writeHead(401); res.end(JSON.stringify({ error: 'invalid native push channel credential' })); return;
  }
  try {
    const body = JSON.parse(await readBody(req));
    if (pathName === '/native-push/v1/register' && req.method === 'POST') {
      const result = nativeApns.registerDevice({ ...body, channel_id: channelId });
      res.writeHead(200); res.end(JSON.stringify(result)); return;
    }
    if (pathName === '/native-push/v1/send' && req.method === 'POST') {
      const result = await nativeApns.sendNativePush({ ...body, channel_id: channelId });
      res.writeHead(200); res.end(JSON.stringify({ ok: true, ...result })); return;
    }
    res.writeHead(404); res.end(JSON.stringify({ error: 'not found' }));
  } catch (error) {
    res.writeHead(400);
    res.end(JSON.stringify({ error: 'native push request failed', detail: String(error.message || error) }));
  }
}).listen(PORT, HOST, () => {
  process.stderr.write(`Ribose APNs broker listening on http://${HOST}:${PORT}\n`);
});
