import { describe, it, expect } from 'vitest';
import { SecretBox } from '../src/crypto.js';

describe('SecretBox', () => {
  it('chiffre et déchiffre, et détecte une altération', () => {
    const box = SecretBox.random();
    const s = box.seal('secret');
    expect(s).not.toContain('secret');
    expect(box.open(s)).toBe('secret');
    const parts = s.split('.');
    parts[3] = Buffer.from('autre').toString('base64url');
    expect(() => box.open(parts.join('.'))).toThrow();
    expect(() => SecretBox.random().open(s)).toThrow();
  });
});
