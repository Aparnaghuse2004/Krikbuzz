import { describe, expect, it } from 'vitest';
import { hashPassword, issueToken, maySimulate, verifyPassword, verifyToken } from './security.js';

describe('authentication and role helpers', () => {
  it('stores a bcrypt hash and checks the password', async () => {
    const hash = await hashPassword('local-test-password');
    expect(hash).not.toBe('local-test-password');
    expect(await verifyPassword('local-test-password', hash)).toBe(true);
    expect(await verifyPassword('wrong-password', hash)).toBe(false);
  });

  it('accepts a signed token and rejects altered or wrong-secret tokens', () => {
    const claims = { id: 'user-1', role: 'FAN' as const, name: 'Fan', email: 'fan@example.test' };
    const token = issueToken(claims, 'test-secret-with-enough-entropy');
    expect(verifyToken(token, 'test-secret-with-enough-entropy')).toMatchObject(claims);
    expect(verifyToken(`${token}bad`, 'test-secret-with-enough-entropy')).toBeNull();
    expect(verifyToken(token, 'different-test-secret')).toBeNull();
  });

  it('allows only the ADMIN role to simulate', () => {
    expect(maySimulate('ADMIN')).toBe(true);
    expect(maySimulate('FAN')).toBe(false);
    expect(maySimulate(undefined)).toBe(false);
  });
});
