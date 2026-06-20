import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

const { decryptClipboardText, encryptClipboardText } = await import('../src/crypto.js');
const { createTranslator } = await import('../src/i18n.js');

test('translations default to English and support Chinese', () => {
  assert.equal(createTranslator('en')('statusPairing'), 'Pairing');
  assert.equal(createTranslator('zh')('statusPairing'), '配对中');
});

test('clipboard payload round-trips with the room key', async () => {
  const roomKey = Buffer.from(webcrypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  const roomId = 'a'.repeat(64);
  const message = await encryptClipboardText({
    roomKey,
    roomId,
    messageId: 'message_0123456789abcdef',
    sender: 'owner',
    text: '第一行\n第二行 🔐',
  });

  assert.equal(message.ciphertext.includes('第一行'), false);
  assert.equal(
    await decryptClipboardText({ roomKey, roomId, message: { ...message, sender: 'owner' } }),
    '第一行\n第二行 🔐',
  );
});

test('a payload cannot be decrypted with another room key', async () => {
  const firstKey = Buffer.from(webcrypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  const secondKey = Buffer.from(webcrypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  const roomId = 'b'.repeat(64);
  const message = await encryptClipboardText({
    roomKey: firstKey,
    roomId,
    messageId: 'message_abcdefghijklmnop',
    sender: 'peer',
    text: 'private text',
  });

  await assert.rejects(() => decryptClipboardText({ roomKey: secondKey, roomId, message: { ...message, sender: 'peer' } }));
});
