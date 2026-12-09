const BASE = 'http://127.0.0.1:3001/api/v1';

async function test() {
  const csrfRes = await fetch(`${BASE}/session/csrf?audience=customer`, {
    headers: { origin: 'http://localhost:3000' }
  });
  const csrfCookie = csrfRes.headers.get('set-cookie') || '';
  const { csrfToken } = await csrfRes.json();

  // 1. GET /privacy/consents
  const resGetConsents = await fetch(`${BASE}/privacy/consents`);
  console.log('1. GET /privacy/consents -> HTTP', resGetConsents.status, await resGetConsents.json());

  // 2. POST /privacy/consents without CSRF
  const resPostNoCsrf = await fetch(`${BASE}/privacy/consents`, {
    method: 'POST',
    headers: {
      origin: 'http://localhost:3000',
      'content-type': 'application/json'
    },
    body: JSON.stringify({
      policyVersion: '2026-10-20',
      decisions: { analytics: 'grant' }
    })
  });
  console.log('2. POST /privacy/consents (no CSRF) -> HTTP', resPostNoCsrf.status, (await resPostNoCsrf.json()).error?.code);

  // 3. POST /privacy/consents with invalid decision key
  const resInvalidDec = await fetch(`${BASE}/privacy/consents`, {
    method: 'POST',
    headers: {
      origin: 'http://localhost:3000',
      'content-type': 'application/json',
      'x-csrf-token': csrfToken,
      cookie: csrfCookie
    },
    body: JSON.stringify({
      policyVersion: '2026-10-20',
      decisions: { hacked_key: 'grant' }
    })
  });
  console.log('3. POST /privacy/consents (invalid decision key) -> HTTP', resInvalidDec.status, (await resInvalidDec.json()).error?.code);

  // 4. POST /privacy/consents with valid decision
  const resValidConsent = await fetch(`${BASE}/privacy/consents`, {
    method: 'POST',
    headers: {
      origin: 'http://localhost:3000',
      'content-type': 'application/json',
      'x-csrf-token': csrfToken,
      cookie: csrfCookie
    },
    body: JSON.stringify({
      policyVersion: '2026-10-20',
      decisions: {
        analytics: 'grant',
        marketing: 'grant'
      }
    })
  });
  console.log('4. POST /privacy/consents (valid) -> HTTP', resValidConsent.status, await resValidConsent.json());
  const privacyCookie = resValidConsent.headers.get('set-cookie') || '';

  // 5. POST /tracking/session without consent
  const resSessionNoConsent = await fetch(`${BASE}/tracking/session`, {
    method: 'POST',
    headers: {
      origin: 'http://localhost:3000',
      'content-type': 'application/json',
      'x-csrf-token': csrfToken,
      cookie: csrfCookie
    },
    body: JSON.stringify({
      landingPath: '/catalog/products',
      deviceClass: 'desktop'
    })
  });
  console.log('5. POST /tracking/session (no consent cookie) -> HTTP', resSessionNoConsent.status, (await resSessionNoConsent.json()).error?.code);

  // 6. POST /tracking/session with privacy consent cookie
  const combinedPrivacy = `${csrfCookie}; ${privacyCookie}`;
  const resSessionWithConsent = await fetch(`${BASE}/tracking/session`, {
    method: 'POST',
    headers: {
      origin: 'http://localhost:3000',
      'content-type': 'application/json',
      'x-csrf-token': csrfToken,
      cookie: combinedPrivacy
    },
    body: JSON.stringify({
      landingPath: '/catalog/products',
      deviceClass: 'desktop'
    })
  });
  console.log('6. POST /tracking/session (with consent) -> HTTP', resSessionWithConsent.status, await resSessionWithConsent.json());
}
test();

