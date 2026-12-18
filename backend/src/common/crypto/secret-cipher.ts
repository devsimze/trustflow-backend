import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';
import { Logger } from '@nestjs/common';

/**
 * Encryption-at-rest for secret-like values the backend has to keep around (#1103) — e.g. an
 * alerting webhook URL, which works as a bearer credential: anyone holding a Slack/Discord
 * webhook URL can post to that channel.
 *
 * Values are sealed with AES-256-GCM under a key derived from `SECRETS_ENCRYPTION_KEY` and
 * stored as `enc:v1:<iv>:<tag>:<ciphertext>` (base64 parts), so a dump of the backing store
 * (a backup, a debugging snapshot, a less-trusted internal tool) never holds a usable secret.
 */

const PREFIX = 'enc:v1:';
const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;

const logger = new Logger('SecretCipher');

let cachedKey: { source: string | undefined; key: Buffer } | undefined;

/**
 * Resolves the 32-byte encryption key. When `SECRETS_ENCRYPTION_KEY` is not set, a random
 * process-local key is used instead (with a warning) — values still never sit in plaintext,
 * they just can't be decrypted by a different process.
 */
function getKey(): Buffer {
  const source = process.env.SECRETS_ENCRYPTION_KEY?.trim() || undefined;
  if (cachedKey && cachedKey.source === source) return cachedKey.key;

  let key: Buffer;
  if (source) {
    // Hash so any sufficiently random string works as key material, not only 32 raw bytes.
    key = createHash('sha256').update(source, 'utf8').digest();
  } else {
    logger.warn(
      'SECRETS_ENCRYPTION_KEY is not set — using an ephemeral per-process key for secrets at rest',
    );
    key = randomBytes(32);
  }
  cachedKey = { source, key };
  return key;
}

/** True when `value` is already an envelope produced by {@link encryptSecret}. */
export function isEncryptedSecret(value: string): boolean {
  return value.startsWith(PREFIX);
}

/** Encrypts `plaintext` for storage. */
export function encryptSecret(plaintext: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, getKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
}

/**
 * Decrypts a value produced by {@link encryptSecret}. Throws if the envelope is malformed or
 * fails authentication (wrong key or tampered ciphertext).
 */
export function decryptSecret(stored: string): string {
  if (!isEncryptedSecret(stored)) {
    throw new Error('Value is not an encrypted secret envelope');
  }
  const parts = stored.slice(PREFIX.length).split(':');
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted secret envelope');
  }
  const [ivB64, tagB64, dataB64] = parts;
  const decipher = createDecipheriv(ALGORITHM, getKey(), Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

/** Test hook: forget the cached key so a changed `SECRETS_ENCRYPTION_KEY` is picked up. */
export function resetSecretCipherKeyCache(): void {
  cachedKey = undefined;
}
