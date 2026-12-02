import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server.js';

function mergeCookies(existing, setCookieHeaders) {
  const map = new Map();
  if (existing) {
    for (const part of existing.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) map.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
    }
  }
  for (const header of setCookieHeaders || []) {
    const first = header.split(';')[0];
    const idx = first.indexOf('=');
    if (idx > 0) map.set(first.slice(0, idx).trim(), first.slice(idx + 1).trim());
  }
  return Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

async function reqJson(baseUrl, path, { method = 'GET', body, cookie = '' } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? { Cookie: cookie } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  const nextCookie = mergeCookies(cookie, setCookies);
  const data = await res.json();
  return { status: res.status, data, cookie: nextCookie };
}

test('MUSCLORA end-to-end API, database, auth, cart, checkout & admin suite', async (t) => {
  const { server, db } = createApp({ dbPath: ':memory:', secret: 'test-secret-key-for-musclora-suite' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(() => {
    server.close();
    db.close();
  });

  // 1. HTML & Health
  const homeRes = await fetch(`${baseUrl}/`);
  assert.equal(homeRes.status, 200);
  const homeHtml = await homeRes.text();
  assert.match(homeHtml, /MUSCLORA/);
  assert.match(homeHtml, /9053771272/);
  assert.match(homeHtml, /₹2,999/);

  const health = await reqJson(baseUrl, '/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.ok, true);
  assert.equal(health.data.brand, 'MUSCLORA');
  assert.ok(health.data.products >= 8);

  // 2. Catalog filtering & product details
  const proteins = await reqJson(baseUrl, '/api/products?category=Proteins&sort=protein-desc');
  assert.equal(proteins.status, 200);
  assert.ok(proteins.data.products.length >= 3);
  assert.ok(proteins.data.products[0].proteinGrams >= proteins.data.products[1].proteinGrams);

  const detail = await reqJson(baseUrl, '/api/products/musclora-iso-pure-whey');
  assert.equal(detail.status, 200);
  assert.equal(detail.data.product.batchCode, 'MSC-ISO-2611A');
  const firstVariant = detail.data.product.variants[0];
  assert.equal(firstVariant.priceCents, 349900);
  const initialStock = firstVariant.stock;

  // 3. Reviews
  const reviewRes = await reqJson(baseUrl, '/api/products/musclora-iso-pure-whey/reviews', {
    method: 'POST',
    body: {
      authorName: 'Chris P.',
      rating: 5,
      title: 'Cleanest whey isolate ever',
      body: 'Zero bloating and mixes smoothly in ice-cold water every single morning.'
    }
  });
  assert.equal(reviewRes.status, 201);
  assert.equal(reviewRes.data.review.authorName, 'Chris P.');
  assert.equal(reviewRes.data.reviewCount, detail.data.reviews.length + 1);

  // 4. Cart & Promo
  let cookie = '';
  const addCart = await reqJson(baseUrl, '/api/cart/items', {
    method: 'POST',
    cookie,
    body: { variantId: firstVariant.id, quantity: 2 }
  });
  assert.equal(addCart.status, 200);
  cookie = addCart.cookie;
  assert.equal(addCart.data.itemCount, 2);
  assert.equal(addCart.data.subtotalCents, firstVariant.priceCents * 2);

  const cartItemId = addCart.data.items[0].id;
  const patchCart = await reqJson(baseUrl, `/api/cart/items/${cartItemId}`, {
    method: 'PATCH',
    cookie,
    body: { quantity: 3 }
  });
  assert.equal(patchCart.status, 200);
  assert.equal(patchCart.data.itemCount, 3);

  const promoOk = await reqJson(baseUrl, '/api/promo/validate', {
    method: 'POST',
    cookie,
    body: { code: 'MUSCLE15', subtotalCents: patchCart.data.subtotalCents }
  });
  assert.equal(promoOk.status, 200);
  assert.equal(promoOk.data.promo.code, 'MUSCLE15');
  assert.ok(promoOk.data.promo.discountCents > 0);

  const promoBad = await reqJson(baseUrl, '/api/promo/validate', {
    method: 'POST',
    cookie,
    body: { code: 'FAKE99', subtotalCents: 10000 }
  });
  assert.equal(promoBad.status, 400);

  // 5. Protein Calculator
  const calc = await reqJson(baseUrl, '/api/calculator', {
    method: 'POST',
    body: { weight: 180, unit: 'lbs', goal: 'lean-muscle', trainingDays: 5, diet: 'plant' }
  });
  assert.equal(calc.status, 200);
  assert.ok(calc.data.plan.proteinMinG > 120);
  assert.ok(calc.data.plan.recommendedProducts.some((p) => p.slug === 'musclora-plant-pro-organic'));

  // 6. Checkout & Atomic Stock Decrement
  const orderRes = await reqJson(baseUrl, '/api/orders', {
    method: 'POST',
    cookie,
    body: {
      customerName: 'Jordan Vance',
      customerEmail: 'jordan@example.com',
      shippingAddress: '450 Ironworks Blvd',
      city: 'Austin',
      postalCode: '78701',
      cardNumber: '4242424242424242',
      promoCode: 'MUSCLE15'
    }
  });
  assert.equal(orderRes.status, 201);
  assert.match(orderRes.data.order.orderNumber, /^MSC-\d{4}-[A-F0-9]{6}$/);
  assert.ok(orderRes.data.order.discountCents > 0);

  // Verify cart cleared & stock decremented
  const emptyCart = await reqJson(baseUrl, '/api/cart', { cookie });
  assert.equal(emptyCart.data.itemCount, 0);

  const afterOrderDetail = await reqJson(baseUrl, '/api/products/musclora-iso-pure-whey');
  assert.equal(afterOrderDetail.data.product.variants[0].stock, initialStock - 3);

  const lookup = await reqJson(baseUrl, `/api/orders/${orderRes.data.order.orderNumber}`);
  assert.equal(lookup.status, 200);
  assert.equal(lookup.data.order.customerName, 'Jordan Vance');

  // 7. Auth & Admin Console
  const reg = await reqJson(baseUrl, '/api/auth/register', {
    method: 'POST',
    body: { name: 'Taylor Strong', email: 'taylor@example.com', password: 'StrongPassword1!' }
  });
  assert.equal(reg.status, 201);
  assert.equal(reg.data.user.role, 'customer');

  const forbiddenAdmin = await reqJson(baseUrl, '/api/admin/overview', { cookie: reg.cookie });
  assert.equal(forbiddenAdmin.status, 403);

  const adminLogin = await reqJson(baseUrl, '/api/auth/login', {
    method: 'POST',
    body: { email: 'admin@musclora.com', password: 'MuscloraAdmin2026!' }
  });
  assert.equal(adminLogin.status, 200);
  assert.equal(adminLogin.data.user.role, 'admin');

  const adminOverview = await reqJson(baseUrl, '/api/admin/overview', { cookie: adminLogin.cookie });
  assert.equal(adminOverview.status, 200);
  assert.equal(adminOverview.data.stats.totalOrders, 1);

  const statusUpdate = await reqJson(baseUrl, `/api/admin/orders/${orderRes.data.order.id}`, {
    method: 'PATCH',
    cookie: adminLogin.cookie,
    body: { status: 'Shipped' }
  });
  assert.equal(statusUpdate.status, 200);
  assert.equal(statusUpdate.data.order.status, 'Shipped');

  // 8. Newsletter
  const nl = await reqJson(baseUrl, '/api/newsletter', {
    method: 'POST',
    body: { email: 'lifter@example.com', goal: 'Strength' }
  });
  assert.equal(nl.status, 201);
  assert.equal(nl.data.welcomeCode, 'FIRST10');
});
