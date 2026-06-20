import crypto from 'node:crypto';
import express from 'express';
import { getStore } from '@edgeone/pages-blob';

const app = express();
let pagesStore;
const MAX_PLAINTEXT_BYTES = 64 * 1024;
const MAX_CIPHERTEXT_CHARS = Math.ceil(((MAX_PLAINTEXT_BYTES + 16) * 4) / 3) + 16;
const ROOM_ID_PATTERN = /^[a-f0-9]{64}$/;
const OPAQUE_ID_PATTERN = /^[A-Za-z0-9_-]{20,120}$/;
const ENGLISH_ERRORS = {
  '需要访问密码。': 'An access password is required.',
  '密码不正确。': 'Incorrect password.',
  '房间标识无效。': 'Invalid room ID.',
  '标识无效。': 'Invalid identifier.',
  '房间标识不匹配。': 'Room IDs do not match.',
  '缺少房间凭据。': 'Missing room credential.',
  '房间不存在或已销毁。': 'Room does not exist or was destroyed.',
  '房间已销毁。': 'Room was destroyed.',
  '房间已过期。': 'Room has expired.',
  '没有该房间的访问权限。': 'You do not have access to this room.',
  '房间尚未完成配对。': 'Room pairing is not complete.',
  '房间密钥无效。': 'Invalid room key.',
  '房间不存在。': 'Room does not exist.',
  '此邀请已被使用。': 'This invitation has already been used.',
  '消息标识无效。': 'Invalid message ID.',
  '消息密文无效或超出 64 KiB 限制。': 'Invalid ciphertext or message exceeds the 64 KiB limit.',
  '不能确认自己发送的消息。': 'You cannot acknowledge a message you sent.',
  '接口不存在。': 'API endpoint not found.',
  '服务器暂时不可用。': 'The server is temporarily unavailable.',
};

function blob() {
  pagesStore ??= getStore({ name: 'cloud-clipboard', consistency: 'strong' });
  return pagesStore;
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function jsonError(status, message) {
  return new HttpError(status, message);
}

function now() {
  return Date.now();
}

function roomTtlMs() {
  const configured = Number(process.env.ROOM_TTL_SECONDS);
  const seconds = Number.isInteger(configured) && configured > 0 ? configured : 1800;
  return seconds * 1000;
}

function randomSecret(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function hash(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function sameHash(left, right) {
  if (!left || !right || left.length !== right.length) return false;
  return crypto.timingSafeEqual(Buffer.from(left), Buffer.from(right));
}

function accessPassword() {
  return process.env.ACCESS_PASSWORD || '';
}

function passwordRequired() {
  return accessPassword().length > 0;
}

function parseCookies(header = '') {
  return Object.fromEntries(
    header
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const separator = part.indexOf('=');
        return separator === -1 ? [part, ''] : [part.slice(0, separator), part.slice(separator + 1)];
      }),
  );
}

function signSession(payload) {
  return crypto.createHmac('sha256', accessPassword()).update(payload).digest('base64url');
}

function sessionCookie() {
  const payload = Buffer.from(JSON.stringify({ v: 1, createdAt: now(), nonce: randomSecret(12) })).toString('base64url');
  return `cc_access=${payload}.${signSession(payload)}; Path=/; HttpOnly; Secure; SameSite=Strict`;
}

function hasValidSession(req) {
  if (!passwordRequired()) return true;
  const raw = parseCookies(req.headers.cookie).cc_access;
  if (!raw) return false;
  const separator = raw.lastIndexOf('.');
  if (separator === -1) return false;
  const payload = raw.slice(0, separator);
  const signature = raw.slice(separator + 1);
  return sameHash(hash(signature), hash(signSession(payload)));
}

function requireAccess(req, _res, next) {
  if (hasValidSession(req)) return next();
  return next(jsonError(401, '需要访问密码。'));
}

function roomPrefix(roomId) {
  return `rooms/${roomId}/`;
}

function stateKey(roomId) {
  return `${roomPrefix(roomId)}state.json`;
}

function claimKey(roomId) {
  return `${roomPrefix(roomId)}peer-claim.json`;
}

function messagePrefix(roomId) {
  return `${roomPrefix(roomId)}messages/`;
}

function assertRoomId(roomId) {
  if (!ROOM_ID_PATTERN.test(roomId || '')) throw jsonError(400, '房间标识无效。');
}

function assertOpaqueId(id, label = '标识') {
  if (!OPAQUE_ID_PATTERN.test(id || '')) throw jsonError(400, `${label}无效。`);
}

async function getJson(key) {
  return blob().get(key, { type: 'json', consistency: 'strong' });
}

async function putJson(key, value, options) {
  await blob().setJSON(key, value, options);
}

async function deleteRoom(roomId) {
  const { blobs } = await blob().list({ prefix: roomPrefix(roomId), consistency: 'strong' });
  await Promise.all(blobs.map(({ key }) => blob().delete(key)));
}

async function readLiveRoom(roomId) {
  assertRoomId(roomId);
  const state = await getJson(stateKey(roomId));
  if (!state) throw jsonError(404, '房间不存在或已销毁。');
  if (state.status === 'destroyed') throw jsonError(410, '房间已销毁。');
  if (Number(state.expiresAt) <= now()) {
    await deleteRoom(roomId);
    throw jsonError(410, '房间已过期。');
  }
  return state;
}

function participantRole(state, credential) {
  const credentialHash = hash(credential || '');
  if (sameHash(credentialHash, state.ownerCredentialHash)) return 'owner';
  if (state.status === 'paired' && sameHash(credentialHash, state.peerCredentialHash)) return 'peer';
  return null;
}

function requireParticipant() {
  return async (req, _res, next) => {
    try {
      const roomId = req.headers['x-room-id'];
      const credential = req.headers['x-room-credential'];
      assertRoomId(roomId);
      if (req.params.roomId && req.params.roomId !== roomId) throw jsonError(400, '房间标识不匹配。');
      if (typeof credential !== 'string' || credential.length < 20) {
        throw jsonError(401, '缺少房间凭据。');
      }
      const state = await readLiveRoom(roomId);
      const role = participantRole(state, credential);
      if (!role) throw jsonError(403, '没有该房间的访问权限。');
      req.room = { id: roomId, state, role, credential };
      next();
    } catch (error) {
      next(error);
    }
  };
}

function assertPaired(req) {
  if (req.room.state.status !== 'paired') throw jsonError(409, '房间尚未完成配对。');
}

function publicRoom(state, role) {
  return {
    status: state.status,
    role,
    createdAt: state.createdAt,
    expiresAt: state.expiresAt,
    lastDeliveredAt: state.lastDeliveredAt || null,
  };
}

function safeMessageKey(roomId, key) {
  return (
    typeof key === 'string' &&
    key.startsWith(messagePrefix(roomId)) &&
    key.endsWith('.json') &&
    !key.includes('..') &&
    /^[A-Za-z0-9_./-]+$/.test(key)
  );
}

app.disable('x-powered-by');
app.use(express.json({ limit: '96kb' }));
app.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

app.get('/config', (req, res) => {
  res.json({ passwordRequired: passwordRequired(), authenticated: hasValidSession(req) });
});

app.post('/session', (req, res, next) => {
  try {
    if (!passwordRequired()) return res.status(204).end();
    const supplied = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!sameHash(hash(supplied), hash(accessPassword()))) throw jsonError(401, '密码不正确。');
    res.setHeader('Set-Cookie', sessionCookie());
    return res.status(204).end();
  } catch (error) {
    return next(error);
  }
});

app.delete('/session', (_req, res) => {
  res.setHeader('Set-Cookie', 'cc_access=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0');
  res.status(204).end();
});

app.post('/rooms', requireAccess, async (_req, res, next) => {
  try {
    const roomKey = randomSecret();
    const roomId = hash(roomKey);
    const ownerCredential = randomSecret();
    const createdAt = now();
    const state = {
      version: 1,
      status: 'waiting',
      roomKeyHash: hash(roomKey),
      ownerCredentialHash: hash(ownerCredential),
      peerCredentialHash: null,
      peerClaimId: null,
      createdAt,
      pairedAt: null,
      lastDeliveredAt: null,
      expiresAt: createdAt + roomTtlMs(),
    };
    await putJson(stateKey(roomId), state, { onlyIfNew: true });
    res.status(201).json({ roomId, roomKey, ownerCredential, expiresAt: state.expiresAt });
  } catch (error) {
    next(error);
  }
});

app.post('/rooms/join', requireAccess, async (req, res, next) => {
  try {
    const roomKey = typeof req.body?.roomKey === 'string' ? req.body.roomKey : '';
    if (!OPAQUE_ID_PATTERN.test(roomKey) || roomKey.length < 40) throw jsonError(400, '房间密钥无效。');
    const roomId = hash(roomKey);
    const state = await readLiveRoom(roomId);
    if (!sameHash(hash(roomKey), state.roomKeyHash)) throw jsonError(404, '房间不存在。');
    if (state.status !== 'waiting') throw jsonError(409, '此邀请已被使用。');

    const peerClaimId = randomSecret(18);
    const peerCredential = randomSecret();
    const claim = { id: peerClaimId, credentialHash: hash(peerCredential), createdAt: now() };
    try {
      await putJson(claimKey(roomId), claim, { onlyIfNew: true });
    } catch (error) {
      const existingClaim = await getJson(claimKey(roomId));
      if (existingClaim) throw jsonError(409, '此邀请已被使用。');
      throw error;
    }

    const confirmedClaim = await getJson(claimKey(roomId));
    if (!confirmedClaim || confirmedClaim.id !== peerClaimId || !sameHash(confirmedClaim.credentialHash, claim.credentialHash)) {
      throw jsonError(409, '此邀请已被使用。');
    }

    const pairedState = {
      ...state,
      status: 'paired',
      peerClaimId,
      peerCredentialHash: claim.credentialHash,
      pairedAt: now(),
    };
    await putJson(stateKey(roomId), pairedState);
    res.status(201).json({ roomId, peerCredential, expiresAt: pairedState.expiresAt });
  } catch (error) {
    next(error);
  }
});

app.get('/rooms/:roomId/status', requireAccess, requireParticipant(), async (req, res) => {
  res.json(publicRoom(req.room.state, req.room.role));
});

app.get('/rooms/:roomId/messages', requireAccess, requireParticipant(), async (req, res, next) => {
  try {
    assertPaired(req);
    const { blobs } = await blob().list({ prefix: messagePrefix(req.room.id), consistency: 'strong' });
    const queued = await Promise.all(blobs.slice(0, 50).map(async ({ key }) => ({ key, message: await getJson(key) })));
    const messages = queued
      .filter(({ message }) => message && message.sender !== req.room.role)
      .map(({ key, message }) => ({ key, ...message }))
      .sort((left, right) => left.createdAt - right.createdAt);
    res.json({ messages });
  } catch (error) {
    next(error);
  }
});

app.post('/rooms/:roomId/messages', requireAccess, requireParticipant(), async (req, res, next) => {
  try {
    assertPaired(req);
    const { id, iv, ciphertext } = req.body || {};
    assertOpaqueId(id, '消息标识');
    if (
      typeof iv !== 'string' ||
      !/^[A-Za-z0-9_-]{16}$/.test(iv) ||
      typeof ciphertext !== 'string' ||
      !/^[A-Za-z0-9_-]+$/.test(ciphertext) ||
      ciphertext.length > MAX_CIPHERTEXT_CHARS
    ) {
      throw jsonError(400, '消息密文无效或超出 64 KiB 限制。');
    }

    const createdAt = now();
    const key = `${messagePrefix(req.room.id)}${String(createdAt).padStart(13, '0')}_${id}.json`;
    await putJson(key, { id, iv, ciphertext, sender: req.room.role, createdAt }, { onlyIfNew: true });
    res.status(201).json({ key, id, createdAt });
  } catch (error) {
    next(error);
  }
});

app.post('/rooms/:roomId/messages/ack', requireAccess, requireParticipant(), async (req, res, next) => {
  try {
    assertPaired(req);
    const { key } = req.body || {};
    if (!safeMessageKey(req.room.id, key)) throw jsonError(400, '消息标识无效。');
    const message = await getJson(key);
    if (!message) return res.status(204).end();
    if (message.sender === req.room.role) throw jsonError(403, '不能确认自己发送的消息。');

    const deliveredAt = now();
    const state = {
      ...req.room.state,
      lastDeliveredAt: deliveredAt,
      expiresAt: deliveredAt + roomTtlMs(),
    };
    await putJson(stateKey(req.room.id), state);
    await blob().delete(key);
    res.json({ expiresAt: state.expiresAt });
  } catch (error) {
    next(error);
  }
});

app.post('/rooms/:roomId/destroy', requireAccess, requireParticipant(), async (req, res, next) => {
  try {
    await deleteRoom(req.room.id);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

app.post('/internal/cleanup', async (_req, res, next) => {
  try {
    const { directories = [], blobs = [] } = await blob().list({
      prefix: 'rooms/',
      directories: true,
      consistency: 'strong',
    });
    const candidates = new Set([
      ...directories.map((directory) => directory.match(/^rooms\/([a-f0-9]{64})\/$/)?.[1]),
      ...blobs.map(({ key }) => key.match(/^rooms\/([a-f0-9]{64})\/state\.json$/)?.[1]),
    ]);
    let cleared = 0;
    await Promise.all(
      [...candidates]
        .filter(Boolean)
        .map(async (roomId) => {
          const state = await getJson(stateKey(roomId));
          if (state && Number(state.expiresAt) <= now()) {
            await deleteRoom(roomId);
            cleared += 1;
          }
        }),
    );
    res.json({ cleared });
  } catch (error) {
    next(error);
  }
});

app.use((_req, _res, next) => next(jsonError(404, '接口不存在。')));

app.use((error, req, res, _next) => {
  const status = error instanceof HttpError ? error.status : 500;
  if (status >= 500) console.error(error);
  const message = error instanceof HttpError ? error.message : '服务器暂时不可用。';
  const chinese = req.headers['accept-language']?.toLowerCase().startsWith('zh');
  res.status(status).json({ error: chinese ? message : ENGLISH_ERRORS[message] || ENGLISH_ERRORS['服务器暂时不可用。'] });
});

export default app;
