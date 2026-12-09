const BASE_URL = 'http://127.0.0.1:3001/api/v1';

console.log('================================================================');
console.log('MODULE 2: Identity & Auth Audit Battery');
console.log('================================================================');

// Helper to fetch CSRF token
async function getCsrf(audience = 'customer') {
  const res = await fetch(`${BASE_URL}/session/csrf?audience=${audience}`, {
    headers: { origin: 'http://localhost:3000' }
  });
  const cookie = res.headers.get('set-cookie') || '';
  const json = await res.json();
  return { token: json.csrfToken, cookie };
}

// 1. GET /session/csrf
{
  const { token, cookie } = await getCsrf('customer');
  console.log(`[TEST 2.1a] GET /session/csrf?audience=customer -> OK (Token length: ${token?.length})`);
  const staffCsrf = await getCsrf('staff');
  console.log(`[TEST 2.1b] GET /session/csrf?audience=staff -> OK (Token length: ${staffCsrf.token?.length})`);
}

// 2. POST /auth/customer/registrations
{
  const csrf = await getCsrf('customer');

  // 2a. Missing required fields (empty object)
  const resEmpty = await fetch(`${BASE_URL}/auth/customer/registrations`, {
    method: 'POST',
    headers: {
      origin: 'http://localhost:3000',
      'content-type': 'application/json',
      'x-csrf-token': csrf.token,
      cookie: csrf.cookie
    },
    body: JSON.stringify({})
  });
  console.log(`[TEST 2.2a] POST /auth/customer/registrations (empty body) -> HTTP ${resEmpty.status}`);
  console.log('  Response:', await resEmpty.json());

  // 2b. Mass assignment attempt (role injection)
  const resMass = await fetch(`${BASE_URL}/auth/customer/registrations`, {
    method: 'POST',
    headers: {
      origin: 'http://localhost:3000',
      'content-type': 'application/json',
      'x-csrf-token': csrf.token,
      cookie: csrf.cookie
    },
    body: JSON.stringify({
      displayName: 'Test User',
      password: 'SecurePassword123!',
      contact: { channel: 'sms', value: '+8801712345678' },
      role: 'superadmin',
      isAdmin: true
    })
  });
  console.log(`[TEST 2.2b] POST /auth/customer/registrations (mass-assignment injection) -> HTTP ${resMass.status}`);
  console.log('  Response:', await resMass.json());

  // 2c. Password boundary: too short (< 12 chars)
  const resShortPass = await fetch(`${BASE_URL}/auth/customer/registrations`, {
    method: 'POST',
    headers: {
      origin: 'http://localhost:3000',
      'content-type': 'application/json',
      'x-csrf-token': csrf.token,
      cookie: csrf.cookie
    },
    body: JSON.stringify({
      displayName: 'Test User',
      password: 'short',
      contact: { channel: 'sms', value: '+8801712345678' }
    })
  });
  console.log(`[TEST 2.2c] POST /auth/customer/registrations (password < 12 chars) -> HTTP ${resShortPass.status}`);
  console.log('  Response:', await resShortPass.json());

  // 2d. String boundary: 10,000 char string for displayName
  const resHugeName = await fetch(`${BASE_URL}/auth/customer/registrations`, {
    method: 'POST',
    headers: {
      origin: 'http://localhost:3000',
      'content-type': 'application/json',
      'x-csrf-token': csrf.token,
      cookie: csrf.cookie
    },
    body: JSON.stringify({
      displayName: 'A'.repeat(10000),
      password: 'SecurePassword123!',
      contact: { channel: 'sms', value: '+8801712345678' }
    })
  });
  console.log(`[TEST 2.2d] POST /auth/customer/registrations (10,000 char displayName) -> HTTP ${resHugeName.status}`);

  // 2e. SQL injection string in contact value
  const resSqlInj = await fetch(`${BASE_URL}/auth/customer/registrations`, {
    method: 'POST',
    headers: {
      origin: 'http://localhost:3000',
      'content-type': 'application/json',
      'x-csrf-token': csrf.token,
      cookie: csrf.cookie
    },
    body: JSON.stringify({
      displayName: 'Normal Name',
      password: 'SecurePassword123!',
      contact: { channel: 'sms', value: "'+OR+1=1--" }
    })
  });
  console.log(`[TEST 2.2e] POST /auth/customer/registrations (SQL injection in contact) -> HTTP ${resSqlInj.status}`);
  console.log('  Response:', await resSqlInj.json());

  // 2f. XSS string in displayName
  const resXss = await fetch(`${BASE_URL}/auth/customer/registrations`, {
    method: 'POST',
    headers: {
      origin: 'http://localhost:3000',
      'content-type': 'application/json',
      'x-csrf-token': csrf.token,
      cookie: csrf.cookie
    },
    body: JSON.stringify({
      displayName: '<script>alert(1)</script>',
      password: 'SecurePassword123!',
      contact: { channel: 'email', value: 'xss-test@example.com' }
    })
  });
  console.log(`[TEST 2.2f] POST /auth/customer/registrations (XSS in displayName) -> HTTP ${resXss.status}`);
  const xssBody = await resXss.json();
  console.log('  Response:', xssBody);

  // 2g. Valid Customer Registration (Happy Path)
  const resHappy = await fetch(`${BASE_URL}/auth/customer/registrations`, {
    method: 'POST',
    headers: {
      origin: 'http://localhost:3000',
      'content-type': 'application/json',
      'x-csrf-token': csrf.token,
      cookie: csrf.cookie
    },
    body: JSON.stringify({
      displayName: 'Audit Customer',
      password: 'SecureAuditPassword123!',
      contact: { channel: 'sms', value: '+8801711122233' },
      locale: 'bn-BD'
    })
  });
  console.log(`[TEST 2.2g] POST /auth/customer/registrations (Valid Happy Path) -> HTTP ${resHappy.status}`);
  const happyBody = await resHappy.json();
  console.log('  Response:', happyBody);
}

// 3. Customer Profile & Protected Customer Endpoints without auth
{
  const resMe = await fetch(`${BASE_URL}/customers/me`);
  console.log(`[TEST 2.3a] GET /customers/me (anonymous) -> HTTP ${resMe.status}`);
  console.log('  Body:', await resMe.json());

  const resAddresses = await fetch(`${BASE_URL}/customers/me/addresses`);
  console.log(`[TEST 2.3b] GET /customers/me/addresses (anonymous) -> HTTP ${resAddresses.status}`);

  const resWishlist = await fetch(`${BASE_URL}/customers/me/wishlist`);
  console.log(`[TEST 2.3c] GET /customers/me/wishlist (anonymous) -> HTTP ${resWishlist.status}`);
}

// 4. Admin Staff & Admin Customer Endpoints without auth
{
  const resAdminStaff = await fetch(`${BASE_URL}/admin/staff`);
  console.log(`[TEST 2.4a] GET /admin/staff (anonymous) -> HTTP ${resAdminStaff.status}`);
  console.log('  Body:', await resAdminStaff.json());

  const resAdminCust = await fetch(`${BASE_URL}/admin/customers`);
  console.log(`[TEST 2.4b] GET /admin/customers (anonymous) -> HTTP ${resAdminCust.status}`);
}

// 5. CSRF Enforcement Check: Mutating request without CSRF header
{
  const resNoCsrf = await fetch(`${BASE_URL}/auth/customer/registrations`, {
    method: 'POST',
    headers: {
      origin: 'http://localhost:3000',
      'content-type': 'application/json'
    },
    body: JSON.stringify({
      displayName: 'Audit Customer',
      password: 'SecureAuditPassword123!',
      contact: { channel: 'sms', value: '+8801711122233' }
    })
  });
  console.log(`[TEST 2.5] POST /auth/customer/registrations (missing CSRF token) -> HTTP ${resNoCsrf.status}`);
  console.log('  Body:', await resNoCsrf.json());
}

