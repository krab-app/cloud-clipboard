const encoder = new TextEncoder();
const decoder = new TextDecoder();
const HKDF_SALT = encoder.encode('cloud-clipboard/v1');

function toBase64Url(bytes) {
  let binary = '';
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(value) {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

export function randomId(byteLength = 18) {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return toBase64Url(bytes);
}

async function deriveRoomKey(roomKey, roomId) {
  const material = await crypto.subtle.importKey('raw', fromBase64Url(roomKey), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: HKDF_SALT,
      info: encoder.encode(roomId),
    },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

function additionalData(roomId, messageId, sender) {
  return encoder.encode(`${roomId}:${messageId}:${sender}`);
}

export async function encryptClipboardText({ roomKey, roomId, messageId, sender, text }) {
  const key = await deriveRoomKey(roomKey, roomId);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: additionalData(roomId, messageId, sender) },
    key,
    encoder.encode(text),
  );
  return { id: messageId, iv: toBase64Url(iv), ciphertext: toBase64Url(new Uint8Array(ciphertext)) };
}

export async function decryptClipboardText({ roomKey, roomId, message }) {
  const key = await deriveRoomKey(roomKey, roomId);
  const plaintext = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: fromBase64Url(message.iv),
      additionalData: additionalData(roomId, message.id, message.sender),
    },
    key,
    fromBase64Url(message.ciphertext),
  );
  return decoder.decode(plaintext);
}
