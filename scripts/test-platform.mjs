import { createHmac, createHash } from 'node:crypto';

const BASE_URL = 'http://127.0.0.1:3001/api/v1';

function computeMachineHmac(method, path, timestamp, body, secret = 'test-machine-secret') {
  const normPath = path.split('?')[0];
  let bodyStr = '';
  if (typeof body === 'string') {
    bodyStr = body;
  } else if (body !== null && body !== undefined) {
    bodyStr = JSON.stringify(body);
  }
  const bodySha256 = createHash('sha256').update(bodyStr).digest('hex');
  const canonical = `${method.toUpperCase()}\n${normPath}\n${timestamp}\n${bodySha256}`;
  return createHmac('sha256', secret).update(canonical).digest('hex');
}

console.log('================================================================');
console.log('MODULE 1: Platform & Health Audit Battery');
console.log('================================================================');

// 1. GET /
{
  const res = await fetch('http://127.0.0.1:3001/api/v1', {
    headers: { origin: 'http://localhost:3000' }
  });
  console.log(`[TEST 1.1] GET /api/v1 -> HTTP ${res.status}`);
  const text = await res.text();
  console.log('  Response:', text.substring(0, 100));
}

// 2. GET /health/live
{
  const res = await fetch(`${BASE_URL}/health/live`);
  console.log(`[TEST 1.2] GET /health/live -> HTTP ${res.status}`);
  const json = await res.json();
  console.log('  Response:', json);
  console.log('  Security headers check:');
  for (const h of ['x-content-type-options', 'x-frame-options', 'strict-transport-security', 'content-security-policy', 'x-request-id']) {
    console.log(`    ${h}: ${res.headers.get(h)}`);
  }
}

// 3. GET /health/ready - Auth & RBAC
{
  // 3a. Anonymous
  const res1 = await fetch(`${BASE_URL}/health/ready`);
  console.log(`[TEST 1.3a] GET /health/ready (anonymous) -> HTTP ${res1.status}`);
  console.log('  Body:', await res1.json());

  // 3b. Invalid Bearer
  const res2 = await fetch(`${BASE_URL}/health/ready`, {
    headers: { authorization: 'Bearer wrong-secret' }
  });
  console.log(`[TEST 1.3b] GET /health/ready (wrong Bearer) -> HTTP ${res2.status}`);

  // 3c. Invalid X-Machine-Token
  const res3 = await fetch(`${BASE_URL}/health/ready`, {
    headers: { 'x-machine-token': 'wrong-secret' }
  });
  console.log(`[TEST 1.3c] GET /health/ready (wrong x-machine-token) -> HTTP ${res3.status}`);

  // 3d. Valid X-Machine-Token
  const res4 = await fetch(`${BASE_URL}/health/ready`, {
    headers: { 'x-machine-token': 'test-machine-secret' }
  });
  console.log(`[TEST 1.3d] GET /health/ready (valid x-machine-token) -> HTTP ${res4.status}`);
  console.log('  Body:', await res4.json());

  // 3e. Valid Bearer
  const res5 = await fetch(`${BASE_URL}/health/ready`, {
    headers: { authorization: 'Bearer test-machine-secret' }
  });
  console.log(`[TEST 1.3e] GET /health/ready (valid Bearer) -> HTTP ${res5.status}`);
}

// 4. POST /internal/dispatcher/tick
{
  // 4a. Anonymous
  const res1 = await fetch(`${BASE_URL}/internal/dispatcher/tick`, {
    method: 'POST',
    headers: {
      origin: 'http://localhost:3000',
      'content-type': 'application/json'
    },
    body: JSON.stringify({})
  });
  console.log(`[TEST 1.4a] POST /internal/dispatcher/tick (anonymous) -> HTTP ${res1.status}`);

  // 4b. Invalid signature
  const timestamp = new Date().toISOString();
  const res2 = await fetch(`${BASE_URL}/internal/dispatcher/tick`, {
    method: 'POST',
    headers: {
      origin: 'http://localhost:3000',
      'content-type': 'application/json',
      'x-machine-token': 'test-machine-secret',
      'x-machine-timestamp': timestamp,
      'x-machine-signature': 'invalid_sig'
    },
    body: JSON.stringify({})
  });
  console.log(`[TEST 1.4b] POST /internal/dispatcher/tick (invalid HMAC) -> HTTP ${res2.status}`);

  // 4c. Valid signature (Happy path)
  const bodyObj = { tickId: 'tick-uuid-12345', issuedAt: new Date().toISOString() };
  const sig = computeMachineHmac('POST', '/api/v1/internal/dispatcher/tick', timestamp, bodyObj);
  const res3 = await fetch(`${BASE_URL}/internal/dispatcher/tick`, {
    method: 'POST',
    headers: {
      origin: 'http://localhost:3000',
      'content-type': 'application/json',
      'x-machine-token': 'test-machine-secret',
      'x-machine-timestamp': timestamp,
      'x-machine-signature': sig
    },
    body: JSON.stringify(bodyObj)
  });
  console.log(`[TEST 1.4c] POST /internal/dispatcher/tick (valid HMAC & fields) -> HTTP ${res3.status}`);
  console.log('  Body:', await res3.json());

  // 4d. Replay attack with expired timestamp (> 5 min skew)
  const oldTimestamp = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const oldSig = computeMachineHmac('POST', '/api/v1/internal/dispatcher/tick', oldTimestamp, bodyObj);
  const res4 = await fetch(`${BASE_URL}/internal/dispatcher/tick`, {
    method: 'POST',
    headers: {
      origin: 'http://localhost:3000',
      'content-type': 'application/json',
      'x-machine-token': 'test-machine-secret',
      'x-machine-timestamp': oldTimestamp,
      'x-machine-signature': oldSig
    },
    body: JSON.stringify(bodyObj)
  });
  console.log(`[TEST 1.4d] POST /internal/dispatcher/tick (expired timestamp > 5m) -> HTTP ${res4.status}`);

  // 4e. Schema boundary: invalid batchSize (negative, string, overflow)
  const badBody = { batchSize: -5 };
  const badSig = computeMachineHmac('POST', '/api/v1/internal/dispatcher/tick', timestamp, badBody);
  const res5 = await fetch(`${BASE_URL}/internal/dispatcher/tick`, {
    method: 'POST',
    headers: {
      origin: 'http://localhost:3000',
      'content-type': 'application/json',
      'x-machine-token': 'test-machine-secret',
      'x-machine-timestamp': timestamp,
      'x-machine-signature': badSig
    },
    body: JSON.stringify(badBody)
  });
  console.log(`[TEST 1.4e] POST /internal/dispatcher/tick (batchSize: -5) -> HTTP ${res5.status}`);
  console.log('  Body:', await res5.json());

  // 4f. Mass assignment injection (unknown keys)
  const extraBody = { batchSize: 10, role: 'superadmin', isAdmin: true };
  const extraSig = computeMachineHmac('POST', '/api/v1/internal/dispatcher/tick', timestamp, extraBody);
  const res6 = await fetch(`${BASE_URL}/internal/dispatcher/tick`, {
    method: 'POST',
    headers: {
      origin: 'http://localhost:3000',
      'content-type': 'application/json',
      'x-machine-token': 'test-machine-secret',
      'x-machine-timestamp': timestamp,
      'x-machine-signature': extraSig
    },
    body: JSON.stringify(extraBody)
  });
  console.log(`[TEST 1.4f] POST /internal/dispatcher/tick (extra mass-assignment keys) -> HTTP ${res6.status}`);
  console.log('  Body:', await res6.json());
}
