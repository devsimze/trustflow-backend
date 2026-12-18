import {
  decryptSecret,
  encryptSecret,
  isEncryptedSecret,
  resetSecretCipherKeyCache,
} from './secret-cipher';

describe('secret-cipher (#1103)', () => {
  const original = process.env.SECRETS_ENCRYPTION_KEY;

  afterEach(() => {
    if (original === undefined) delete process.env.SECRETS_ENCRYPTION_KEY;
    else process.env.SECRETS_ENCRYPTION_KEY = original;
    resetSecretCipherKeyCache();
  });

  it('round-trips a value and never exposes the plaintext in the envelope', () => {
    process.env.SECRETS_ENCRYPTION_KEY = 'test-key-material-for-secret-cipher';
    resetSecretCipherKeyCache();
    const url = 'https://hooks.slack.com/services/T000/B000/XXXXSECRET';

    const sealed = encryptSecret(url);

    expect(isEncryptedSecret(sealed)).toBe(true);
    expect(sealed).not.toContain('XXXXSECRET');
    expect(sealed).not.toContain('hooks.slack.com');
    expect(decryptSecret(sealed)).toBe(url);
  });

  it('uses a fresh IV, so the same value encrypts differently each time', () => {
    const a = encryptSecret('same-value');
    const b = encryptSecret('same-value');
    expect(a).not.toBe(b);
    expect(decryptSecret(a)).toBe(decryptSecret(b));
  });

  it('still encrypts with an ephemeral key when SECRETS_ENCRYPTION_KEY is unset', () => {
    delete process.env.SECRETS_ENCRYPTION_KEY;
    resetSecretCipherKeyCache();
    const sealed = encryptSecret('plain-secret');
    expect(sealed).not.toContain('plain-secret');
    expect(decryptSecret(sealed)).toBe('plain-secret');
  });

  it('rejects a value encrypted under a different key', () => {
    process.env.SECRETS_ENCRYPTION_KEY = 'key-one';
    resetSecretCipherKeyCache();
    const sealed = encryptSecret('secret');

    process.env.SECRETS_ENCRYPTION_KEY = 'key-two';
    resetSecretCipherKeyCache();
    expect(() => decryptSecret(sealed)).toThrow();
  });

  it('rejects tampered ciphertext and non-envelope input', () => {
    const sealed = encryptSecret('secret');
    const parts = sealed.split(':');
    parts[4] = Buffer.from('tampered').toString('base64');
    expect(() => decryptSecret(parts.join(':'))).toThrow();
    expect(() => decryptSecret('https://plain.example/hook')).toThrow();
  });
});
