export class ApiError extends Error {
  constructor(message, status, payload = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.payload = payload;
  }
}

async function request(path, options = {}) {
  const { headers: customHeaders, ...rest } = options;
  const response = await fetch(`/api${path}`, {
    credentials: 'same-origin',
    ...rest,
    headers: {
      ...(rest.body ? { 'Content-Type': 'application/json' } : {}),
      ...customHeaders,
    },
  });

  if (response.status === 204) return null;

  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw new ApiError(payload?.error || '请求失败，请稍后重试。', response.status, payload);
  }
  return payload;
}

function roomHeaders(roomId, credential) {
  return {
    'X-Room-Id': roomId,
    'X-Room-Credential': credential,
  };
}

export const api = {
  config: () => request('/config'),
  login: (password) => request('/session', { method: 'POST', body: JSON.stringify({ password }) }),
  logout: () => request('/session', { method: 'DELETE' }),
  createRoom: () => request('/rooms', { method: 'POST' }),
  requestJoin: (roomKey) => request('/rooms/join', { method: 'POST', body: JSON.stringify({ roomKey }) }),
  status: (roomId, credential) => request(`/rooms/${roomId}/status`, { headers: roomHeaders(roomId, credential) }),
  messages: (roomId, credential) => request(`/rooms/${roomId}/messages`, { headers: roomHeaders(roomId, credential) }),
  sendMessage: (roomId, credential, payload) =>
    request(`/rooms/${roomId}/messages`, {
      method: 'POST',
      headers: roomHeaders(roomId, credential),
      body: JSON.stringify(payload),
    }),
  acknowledge: (roomId, credential, key) =>
    request(`/rooms/${roomId}/messages/ack`, {
      method: 'POST',
      headers: roomHeaders(roomId, credential),
      body: JSON.stringify({ key }),
    }),
  destroy: (roomId, credential) =>
    request(`/rooms/${roomId}/destroy`, {
      method: 'POST',
      headers: roomHeaders(roomId, credential),
    }),
};
