const BASE = 'http://127.0.0.1:3001/api/v1';

async function test() {
  const csrfRes = await fetch(`${BASE}/session/csrf?audience=customer`, {
    headers: { origin: 'http://localhost:3000' }
  });
  const csrfCookie = csrfRes.headers.get('set-cookie') || '';
  const { csrfToken } = await csrfRes.json();

  const postRes = await fetch(`${BASE}/cart`, {
    method: 'POST',
    headers: {
      origin: 'http://localhost:3000',
      'content-type': 'application/json',
      'x-csrf-token': csrfToken,
      cookie: csrfCookie
    },
    body: JSON.stringify({})
  });
  const guestCookie = postRes.headers.get('set-cookie');
  const validEtag = postRes.headers.get('etag');
  const combinedCookies = `${guestCookie}; ${csrfCookie}`;
  const dummyVariantId = '11111111-1111-4111-8111-111111111111';

  // 1. Missing If-Match
  const resNoIfMatch = await fetch(`${BASE}/cart/items/${dummyVariantId}`, {
    method: 'PUT',
    headers: {
      origin: 'http://localhost:3000',
      'content-type': 'application/json',
      'x-csrf-token': csrfToken,
      cookie: combinedCookies
    },
    body: JSON.stringify({ quantity: 1 })
  });
  console.log('1. Missing If-Match -> HTTP', resNoIfMatch.status, (await resNoIfMatch.json()).error?.code);

  // 2. Stale If-Match
  const resStaleIfMatch = await fetch(`${BASE}/cart/items/${dummyVariantId}`, {
    method: 'PUT',
    headers: {
      origin: 'http://localhost:3000',
      'content-type': 'application/json',
      'x-csrf-token': csrfToken,
      'if-match': '"stale-etag-value"',
      cookie: combinedCookies
    },
    body: JSON.stringify({ quantity: 1 })
  });
  console.log('2. Stale If-Match -> HTTP', resStaleIfMatch.status, (await resStaleIfMatch.json()).error?.code);

  // 3. Negative quantity
  const resNeg = await fetch(`${BASE}/cart/items/${dummyVariantId}`, {
    method: 'PUT',
    headers: {
      origin: 'http://localhost:3000',
      'content-type': 'application/json',
      'x-csrf-token': csrfToken,
      'if-match': validEtag,
      cookie: combinedCookies
    },
    body: JSON.stringify({ quantity: -5 })
  });
  console.log('3. Negative quantity -> HTTP', resNeg.status, (await resNeg.json()).error?.code);

  // 4. Zero quantity
  const resZero = await fetch(`${BASE}/cart/items/${dummyVariantId}`, {
    method: 'PUT',
    headers: {
      origin: 'http://localhost:3000',
      'content-type': 'application/json',
      'x-csrf-token': csrfToken,
      'if-match': validEtag,
      cookie: combinedCookies
    },
    body: JSON.stringify({ quantity: 0 })
  });
  console.log('4. Zero quantity -> HTTP', resZero.status, (await resZero.json()).error?.code);

  // 5. Quantity > 100
  const resOver = await fetch(`${BASE}/cart/items/${dummyVariantId}`, {
    method: 'PUT',
    headers: {
      origin: 'http://localhost:3000',
      'content-type': 'application/json',
      'x-csrf-token': csrfToken,
      'if-match': validEtag,
      cookie: combinedCookies
    },
    body: JSON.stringify({ quantity: 101 })
  });
  console.log('5. Quantity > 100 -> HTTP', resOver.status, (await resOver.json()).error?.code);

  // 6. Mass assignment
  const resMass = await fetch(`${BASE}/cart/items/${dummyVariantId}`, {
    method: 'PUT',
    headers: {
      origin: 'http://localhost:3000',
      'content-type': 'application/json',
      'x-csrf-token': csrfToken,
      'if-match': validEtag,
      cookie: combinedCookies
    },
    body: JSON.stringify({ quantity: 1, priceMinor: '100' })
  });
  console.log('6. Mass assignment -> HTTP', resMass.status, (await resMass.json()).error?.code);
}
test();

