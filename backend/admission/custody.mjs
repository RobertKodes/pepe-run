import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const KEY_REF = /^[a-zA-Z0-9._:/-]{1,256}$/;
export function isSeedEnvelope(value) {
  // v1 encodes IV (12 bytes), tag (16 bytes), then ciphertext (32 bytes).
  return value && typeof value.keyRef === 'string' && KEY_REF.test(value.keyRef) &&
    typeof value.ciphertext === 'string' && /^v1:[0-9a-f]{120}$/.test(value.ciphertext);
}

/** AES-256-GCM backed by a trusted provider of versioned AES KeyObjects. */
export function createSeedCustody({ keyProvider }) {
  if (typeof keyProvider?.activeKeyRef !== 'function' || typeof keyProvider?.getKey !== 'function') {
    throw new TypeError('seed key provider required');
  }
  async function keyFor(keyRef) {
    if (typeof keyRef !== 'string' || !KEY_REF.test(keyRef)) throw new Error('invalid custody key reference');
    const key = await keyProvider.getKey(keyRef);
    if (key?.type !== 'secret' || key.symmetricKeySize !== 32) throw new Error('custody key unavailable');
    return key;
  }
  return Object.freeze({
    async seal(secret, aad) {
      if (!Buffer.isBuffer(secret) || secret.length !== 32) throw new TypeError('invalid seed secret');
      const keyRef = await keyProvider.activeKeyRef();
      const key = await keyFor(keyRef);
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.concat([Buffer.from(keyRef + '\0'), aad]));
      const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
      return { keyRef, ciphertext: 'v1:' + Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('hex') };
    },
    async open(envelope, aad) {
      if (!isSeedEnvelope(envelope)) throw new Error('invalid seed envelope');
      const { keyRef, ciphertext } = envelope;
      const key = await keyFor(keyRef);
      const data = Buffer.from(ciphertext.slice(3), 'hex');
      const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
      decipher.setAAD(Buffer.concat([Buffer.from(keyRef + '\0'), aad]));
      decipher.setAuthTag(data.subarray(12, 28));
      const secret = decipher.update(data.subarray(28));
      try {
        decipher.final();
        return secret;
      } catch (error) {
        secret.fill(0);
        throw error;
      }
    },
  });
}
