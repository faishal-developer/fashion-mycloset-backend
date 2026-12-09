import { createHmac, randomUUID } from 'node:crypto';

function base64UrlEncode(input) {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64url');
}

function signJwt(payload, secret = 'dev-jwt-signing-secret-key-must-be-at-least-32-chars-long') {
  const header = { alg: 'HS256', typ: 'JWT' };
  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signatureInput = `${encodedHeader}.${encodedPayload}`;
  const signature = createHmac('sha256', secret).update(signatureInput).digest('base64url');
  return `${signatureInput}.${signature}`;
}

const now = Math.floor(Date.now() / 1000);
const token = signJwt({
  iss: 'clothmart-backend',
  aud: 'staff',
  type: 'access',
  sub: randomUUID(),
  sid: randomUUID(),
  jti: randomUUID(),
  iat: now,
  exp: now + 600,
  rev: 1,
  staff_id: randomUUID(),
  perm_rev: 1,
});

const res = await fetch('http://127.0.0.1:3001/api/v1/admin/orders', {
  headers: {
    origin: 'http://localhost:3000',
    authorization: `Bearer ${token}`,
  },
});

console.log('STATUS:', res.status);
console.log('BODY:', await res.text());

