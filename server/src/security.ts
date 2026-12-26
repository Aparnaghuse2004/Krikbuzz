import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';

export type AuthClaims = { id: string; role: 'FAN' | 'ADMIN'; name: string; email: string };
export async function hashPassword(password: string): Promise<string> { return bcrypt.hash(password, 12); }
export async function verifyPassword(password: string, hash: string): Promise<boolean> { return bcrypt.compare(password, hash); }
export function issueToken(user: AuthClaims, secret: string): string { return jwt.sign(user, secret, { expiresIn: '7d' }); }
export function verifyToken(token: string, secret: string): AuthClaims | null {
  try {
    const value = jwt.verify(token, secret);
    if (typeof value === 'string' || !value || typeof value !== 'object') return null;
    if (typeof value.id !== 'string' || (value.role !== 'FAN' && value.role !== 'ADMIN')) return null;
    return value as AuthClaims;
  } catch { return null; }
}
export function maySimulate(role: unknown): boolean { return role === 'ADMIN'; }
