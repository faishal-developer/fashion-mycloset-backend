const BASE = 'http://127.0.0.1:3001/api/v1';

async function test() {
  const routes = [
    { method: 'GET', path: '/me/orders' },
    { method: 'GET', path: '/me/orders/11111111-1111-4111-8111-111111111111' },
    { method: 'POST', path: '/me/orders/claim' },
    { method: 'GET', path: '/admin/orders' },
    { method: 'GET', path: '/admin/orders/11111111-1111-4111-8111-111111111111' },
    { method: 'POST', path: '/admin/orders/11111111-1111-4111-8111-111111111111/confirm' },
    { method: 'POST', path: '/admin/orders/11111111-1111-4111-8111-111111111111/cancel' },
    { method: 'POST', path: '/admin/orders/11111111-1111-4111-8111-111111111111/hold' },
    { method: 'POST', path: '/admin/orders/11111111-1111-4111-8111-111111111111/resume' },
    { method: 'POST', path: '/admin/orders/11111111-1111-4111-8111-111111111111/split' },
    { method: 'POST', path: '/admin/orders/11111111-1111-4111-8111-111111111111/notes' }
  ];

  for (const r of routes) {
    const res = await fetch(BASE + r.path, {
      method: r.method,
      headers: {
        origin: 'http://localhost:3000',
        'content-type': 'application/json'
      }
    });
    console.log(r.method, r.path, '-> HTTP', res.status);
  }
}
test();

