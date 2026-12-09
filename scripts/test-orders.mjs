const BASE = 'http://127.0.0.1:3001/api/v1';

async function test() {
  const cases = [
    { name: 'Invalid format', num: 'abc' },
    { name: 'SQL injection', num: "' OR 1=1 --" },
    { name: 'XSS script tag', num: '<script>alert(1)</script>' },
    { name: 'Non-existent order number', num: 'ORD-20261102-9999' }
  ];

  for (const c of cases) {
    const res = await fetch(`${BASE}/orders/track/${encodeURIComponent(c.num)}`);
    const text = await res.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    console.log(c.name, '-> HTTP', res.status, body?.error?.code || body);
  }
}
test();

