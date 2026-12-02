import crypto from 'node:crypto';
import {
  hashPassword,
  verifyPassword,
  signToken,
  verifyToken,
  parseCookies,
  serializeCookie
} from './auth.js';

const FREE_SHIPPING_THRESHOLD_CENTS = 299900;
const STANDARD_SHIPPING_CENTS = 9900;
const TAX_RATE = 0.18;
const ALLOWED_ORDER_STATUSES = ['Processing', 'Packed', 'Shipped', 'Delivered', 'Cancelled'];

export class ApiError extends Error {
  constructor(status, message, code = 'BAD_REQUEST') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function createApiHandler({ db, secret }) {
  function getSessionContext(req) {
    const cookies = parseCookies(req.headers.cookie || '');
    const setCookies = [];

    let sidPayload = verifyToken(cookies.musclora_sid, secret);
    let sessionId = sidPayload?.sid;
    if (!sessionId || typeof sessionId !== 'string') {
      sessionId = crypto.randomUUID();
      const token = signToken({ sid: sessionId, iat: Date.now() }, secret);
      setCookies.push(
        serializeCookie('musclora_sid', token, {
          maxAge: 60 * 60 * 24 * 30,
          httpOnly: true,
          sameSite: 'Lax'
        })
      );
    }

    let user = null;
    const authPayload = verifyToken(cookies.musclora_auth, secret);
    if (authPayload?.uid) {
      const row = db
        .prepare('SELECT id, name, email, role, created_at FROM users WHERE id = ?')
        .get(authPayload.uid);
      if (row) user = row;
    }

    return { sessionId, user, setCookies };
  }

  function hydrateProduct(row) {
    if (!row) return null;
    const variants = db
      .prepare(
        `SELECT id, product_id, sku, flavor, size_label, servings, price_cents, compare_at_cents, stock
         FROM product_variants WHERE product_id = ? ORDER BY price_cents ASC, id ASC`
      )
      .all(row.id);

    const prices = variants.map((v) => v.price_cents);
    const totalStock = variants.reduce((sum, v) => sum + v.stock, 0);

    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      subtitle: row.subtitle,
      category: row.category,
      goal: row.goal,
      badge: row.badge,
      description: row.description,
      highlights: JSON.parse(row.highlights_json),
      nutrition: JSON.parse(row.nutrition_json),
      ingredients: row.ingredients,
      batchCode: row.batch_code,
      imageUrl: row.image_url,
      proteinGrams: row.protein_grams,
      calories: row.calories,
      servingsBase: row.servings_base,
      featured: Boolean(row.featured),
      ratingAvg: row.rating_avg,
      reviewCount: row.review_count,
      minPriceCents: prices.length ? Math.min(...prices) : 0,
      maxPriceCents: prices.length ? Math.max(...prices) : 0,
      totalStock,
      variants: variants.map((v) => ({
        id: v.id,
        sku: v.sku,
        flavor: v.flavor,
        sizeLabel: v.size_label,
        servings: v.servings,
        priceCents: v.price_cents,
        compareAtCents: v.compare_at_cents,
        stock: v.stock
      }))
    };
  }

  function buildCartResponse(sessionId, userId) {
    const rows = db
      .prepare(
        `SELECT
          ci.id AS cart_item_id,
          ci.quantity,
          pv.id AS variant_id,
          pv.sku,
          pv.flavor,
          pv.size_label,
          pv.servings,
          pv.price_cents,
          pv.compare_at_cents,
          pv.stock,
          p.id AS product_id,
          p.slug,
          p.name,
          p.category,
          p.image_url
        FROM cart_items ci
        JOIN product_variants pv ON pv.id = ci.variant_id
        JOIN products p ON p.id = ci.product_id
        WHERE ci.session_id = ?
        ORDER BY ci.id ASC`
      )
      .all(sessionId);

    const items = rows.map((r) => ({
      id: r.cart_item_id,
      productId: r.product_id,
      variantId: r.variant_id,
      slug: r.slug,
      name: r.name,
      category: r.category,
      imageUrl: r.image_url,
      sku: r.sku,
      flavor: r.flavor,
      sizeLabel: r.size_label,
      servings: r.servings,
      unitPriceCents: r.price_cents,
      compareAtCents: r.compare_at_cents,
      stock: r.stock,
      quantity: r.quantity,
      lineTotalCents: r.price_cents * r.quantity
    }));

    const subtotalCents = items.reduce((sum, item) => sum + item.lineTotalCents, 0);
    const itemCount = items.reduce((sum, item) => sum + item.quantity, 0);
    const shippingCents =
      subtotalCents === 0 || subtotalCents >= FREE_SHIPPING_THRESHOLD_CENTS
        ? 0
        : STANDARD_SHIPPING_CENTS;

    return {
      items,
      itemCount,
      subtotalCents,
      shippingCents,
      freeShippingThresholdCents: FREE_SHIPPING_THRESHOLD_CENTS,
      amountToFreeShippingCents: Math.max(0, FREE_SHIPPING_THRESHOLD_CENTS - subtotalCents),
      userId: userId ?? null
    };
  }

  function evaluatePromo(codeRaw, subtotalCents) {
    const code = String(codeRaw || '').trim().toUpperCase();
    if (!code) return null;
    const promo = db
      .prepare('SELECT * FROM promo_codes WHERE code = ? AND active = 1')
      .get(code);
    if (!promo) {
      throw new ApiError(400, `Promo code "${code}" is invalid or expired.`, 'INVALID_PROMO');
    }
    if (subtotalCents < promo.min_subtotal_cents) {
      const minRupees = Math.round(promo.min_subtotal_cents / 100).toLocaleString('en-IN');
      throw new ApiError(
        400,
        `Code ${code} requires a minimum subtotal of ₹${minRupees}.`,
        'PROMO_MIN_NOT_MET'
      );
    }
    let discountCents =
      promo.discount_type === 'percent'
        ? Math.round((subtotalCents * promo.discount_value) / 100)
        : promo.discount_value;
    discountCents = Math.min(discountCents, subtotalCents);
    return {
      code: promo.code,
      description: promo.description,
      discountType: promo.discount_type,
      discountValue: promo.discount_value,
      discountCents
    };
  }

  function hydrateOrder(orderRow) {
    if (!orderRow) return null;
    const items = db
      .prepare(
        `SELECT oi.*, p.slug, p.image_url
         FROM order_items oi
         LEFT JOIN products p ON p.id = oi.product_id
         WHERE oi.order_id = ?
         ORDER BY oi.id ASC`
      )
      .all(orderRow.id);

    return {
      id: orderRow.id,
      orderNumber: orderRow.order_number,
      customerName: orderRow.customer_name,
      customerEmail: orderRow.customer_email,
      customerPhone: orderRow.customer_phone,
      shippingAddress: orderRow.shipping_address,
      city: orderRow.city,
      postalCode: orderRow.postal_code,
      country: orderRow.country,
      promoCode: orderRow.promo_code,
      subtotalCents: orderRow.subtotal_cents,
      discountCents: orderRow.discount_cents,
      shippingCents: orderRow.shipping_cents,
      taxCents: orderRow.tax_cents,
      totalCents: orderRow.total_cents,
      status: orderRow.status,
      paymentLast4: orderRow.payment_last4,
      createdAt: orderRow.created_at,
      items: items.map((i) => ({
        id: i.id,
        productId: i.product_id,
        variantId: i.variant_id,
        slug: i.slug,
        imageUrl: i.image_url,
        productName: i.product_name,
        flavor: i.flavor,
        sizeLabel: i.size_label,
        unitPriceCents: i.unit_price_cents,
        quantity: i.quantity,
        lineTotalCents: i.unit_price_cents * i.quantity
      }))
    };
  }

  function requireAuth(ctx) {
    if (!ctx.user) {
      throw new ApiError(401, 'Please sign in to continue.', 'UNAUTHORIZED');
    }
    return ctx.user;
  }

  function requireAdmin(ctx) {
    const user = requireAuth(ctx);
    if (user.role !== 'admin') {
      throw new ApiError(403, 'Administrator privileges required.', 'FORBIDDEN');
    }
    return user;
  }

  function validateEmail(email) {
    const normalized = String(email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(normalized)) {
      throw new ApiError(400, 'Please enter a valid email address.', 'INVALID_EMAIL');
    }
    return normalized;
  }

  async function handleApi(req, urlObj, readJsonBody) {
    const ctx = getSessionContext(req);
    const pathname = urlObj.pathname;
    const method = req.method.toUpperCase();

    const respond = (status, data, extraHeaders = {}) => ({
      status,
      data,
      cookies: ctx.setCookies,
      headers: extraHeaders
    });

    if (method === 'GET' && pathname === '/api/health') {
      const { products } = db.prepare('SELECT COUNT(*) AS products FROM products').get();
      return respond(200, { ok: true, brand: 'MUSCLORA', products, timestamp: new Date().toISOString() });
    }

    // --- PRODUCTS ---
    if (method === 'GET' && pathname === '/api/products') {
      const category = (urlObj.searchParams.get('category') || '').trim();
      const goal = (urlObj.searchParams.get('goal') || '').trim();
      const q = (urlObj.searchParams.get('q') || '').trim().toLowerCase();
      const sort = (urlObj.searchParams.get('sort') || 'featured').trim();
      const inStockOnly = urlObj.searchParams.get('inStock') === 'true';

      const rows = db.prepare('SELECT * FROM products ORDER BY featured DESC, id ASC').all();
      let list = rows.map(hydrateProduct);

      if (category && category.toLowerCase() !== 'all') {
        list = list.filter((p) => p.category.toLowerCase() === category.toLowerCase());
      }
      if (goal && goal.toLowerCase() !== 'all') {
        list = list.filter((p) => p.goal.toLowerCase() === goal.toLowerCase());
      }
      if (q) {
        list = list.filter((p) => {
          const haystack = `${p.name} ${p.subtitle} ${p.category} ${p.goal} ${p.description}`.toLowerCase();
          return haystack.includes(q);
        });
      }
      if (inStockOnly) {
        list = list.filter((p) => p.totalStock > 0);
      }

      if (sort === 'price-asc') {
        list.sort((a, b) => a.minPriceCents - b.minPriceCents);
      } else if (sort === 'price-desc') {
        list.sort((a, b) => b.minPriceCents - a.minPriceCents);
      } else if (sort === 'rating') {
        list.sort((a, b) => b.ratingAvg - a.ratingAvg || b.reviewCount - a.reviewCount);
      } else if (sort === 'protein-desc') {
        list.sort((a, b) => b.proteinGrams - a.proteinGrams);
      }

      const categories = [...new Set(rows.map((r) => r.category))];
      const goals = [...new Set(rows.map((r) => r.goal))];
      return respond(200, { products: list, categories, goals, total: list.length });
    }

    const productDetailMatch = pathname.match(/^\/api\/products\/([a-z0-9-]+)$/);
    if (method === 'GET' && productDetailMatch) {
      const slug = productDetailMatch[1];
      const row = db.prepare('SELECT * FROM products WHERE slug = ?').get(slug);
      if (!row) throw new ApiError(404, 'Product not found.', 'NOT_FOUND');

      const product = hydrateProduct(row);
      const reviews = db
        .prepare(
          `SELECT id, author_name, rating, title, body, verified_purchase, created_at
           FROM reviews WHERE product_id = ? ORDER BY id DESC`
        )
        .all(row.id)
        .map((r) => ({
          id: r.id,
          authorName: r.author_name,
          rating: r.rating,
          title: r.title,
          body: r.body,
          verifiedPurchase: Boolean(r.verified_purchase),
          createdAt: r.created_at
        }));

      const related = db
        .prepare('SELECT * FROM products WHERE id != ? ORDER BY featured DESC, id ASC LIMIT 3')
        .all(row.id)
        .map(hydrateProduct);

      return respond(200, { product, reviews, related });
    }

    const productReviewMatch = pathname.match(/^\/api\/products\/([a-z0-9-]+)\/reviews$/);
    if (method === 'POST' && productReviewMatch) {
      const slug = productReviewMatch[1];
      const productRow = db.prepare('SELECT * FROM products WHERE slug = ?').get(slug);
      if (!productRow) throw new ApiError(404, 'Product not found.', 'NOT_FOUND');

      const body = await readJsonBody(req);
      const authorName = String(body.authorName || ctx.user?.name || '').trim();
      const rating = Number(body.rating);
      const title = String(body.title || '').trim();
      const reviewBody = String(body.body || '').trim();

      if (authorName.length < 2 || authorName.length > 60) {
        throw new ApiError(400, 'Please enter your name (2–60 characters).');
      }
      if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
        throw new ApiError(400, 'Rating must be between 1 and 5 stars.');
      }
      if (title.length < 3 || title.length > 120) {
        throw new ApiError(400, 'Please enter a review headline (3–120 characters).');
      }
      if (reviewBody.length < 10 || reviewBody.length > 1000) {
        throw new ApiError(400, 'Please write at least 10 characters in your review.');
      }

      db.exec('BEGIN IMMEDIATE');
      try {
        const res = db
          .prepare(
            `INSERT INTO reviews (product_id, author_name, rating, title, body, verified_purchase)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .run(productRow.id, authorName, rating, title, reviewBody, ctx.user ? 1 : 0);

        const stats = db
          .prepare('SELECT COUNT(*) AS cnt, AVG(rating) AS avg_rating FROM reviews WHERE product_id = ?')
          .get(productRow.id);

        const avg = Number((stats.avg_rating || 5).toFixed(2));
        db.prepare('UPDATE products SET rating_avg = ?, review_count = ? WHERE id = ?').run(
          avg,
          stats.cnt,
          productRow.id
        );
        db.exec('COMMIT');

        const created = db
          .prepare('SELECT * FROM reviews WHERE id = ?')
          .get(Number(res.lastInsertRowid));

        return respond(201, {
          review: {
            id: created.id,
            authorName: created.author_name,
            rating: created.rating,
            title: created.title,
            body: created.body,
            verifiedPurchase: Boolean(created.verified_purchase),
            createdAt: created.created_at
          },
          ratingAvg: avg,
          reviewCount: stats.cnt
        });
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    }

    // --- CART ---
    if (method === 'GET' && pathname === '/api/cart') {
      return respond(200, buildCartResponse(ctx.sessionId, ctx.user?.id));
    }

    if (method === 'POST' && pathname === '/api/cart/items') {
      const body = await readJsonBody(req);
      const variantId = Number(body.variantId);
      const quantity = Number(body.quantity ?? 1);

      if (!Number.isInteger(variantId) || variantId <= 0) {
        throw new ApiError(400, 'Valid variantId is required.');
      }
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
        throw new ApiError(400, 'Quantity must be between 1 and 20.');
      }

      const variant = db
        .prepare('SELECT * FROM product_variants WHERE id = ?')
        .get(variantId);
      if (!variant) {
        throw new ApiError(404, 'Selected product variant was not found.', 'NOT_FOUND');
      }

      const existing = db
        .prepare('SELECT * FROM cart_items WHERE session_id = ? AND variant_id = ?')
        .get(ctx.sessionId, variantId);

      const newQty = (existing?.quantity || 0) + quantity;
      if (newQty > variant.stock) {
        throw new ApiError(
          409,
          variant.stock === 0
            ? 'This flavor/size is currently out of stock.'
            : `Only ${variant.stock} unit(s) available in stock.`,
          'INSUFFICIENT_STOCK'
        );
      }

      if (existing) {
        db.prepare('UPDATE cart_items SET quantity = ?, user_id = ? WHERE id = ?').run(
          newQty,
          ctx.user?.id ?? existing.user_id,
          existing.id
        );
      } else {
        db.prepare(
          'INSERT INTO cart_items (session_id, user_id, product_id, variant_id, quantity) VALUES (?, ?, ?, ?, ?)'
        ).run(ctx.sessionId, ctx.user?.id ?? null, variant.product_id, variantId, quantity);
      }

      return respond(200, buildCartResponse(ctx.sessionId, ctx.user?.id));
    }

    const cartItemMatch = pathname.match(/^\/api\/cart\/items\/(\d+)$/);
    if (method === 'PATCH' && cartItemMatch) {
      const itemId = Number(cartItemMatch[1]);
      const body = await readJsonBody(req);
      const quantity = Number(body.quantity);

      const existing = db
        .prepare('SELECT * FROM cart_items WHERE id = ? AND session_id = ?')
        .get(itemId, ctx.sessionId);
      if (!existing) throw new ApiError(404, 'Cart item not found.', 'NOT_FOUND');

      if (!Number.isInteger(quantity) || quantity > 20) {
        throw new ApiError(400, 'Quantity must be an integer up to 20.');
      }

      if (quantity <= 0) {
        db.prepare('DELETE FROM cart_items WHERE id = ?').run(itemId);
      } else {
        const variant = db
          .prepare('SELECT stock FROM product_variants WHERE id = ?')
          .get(existing.variant_id);
        if (!variant || quantity > variant.stock) {
          throw new ApiError(
            409,
            `Only ${variant?.stock ?? 0} unit(s) available in stock.`,
            'INSUFFICIENT_STOCK'
          );
        }
        db.prepare('UPDATE cart_items SET quantity = ? WHERE id = ?').run(quantity, itemId);
      }

      return respond(200, buildCartResponse(ctx.sessionId, ctx.user?.id));
    }

    if (method === 'DELETE' && cartItemMatch) {
      const itemId = Number(cartItemMatch[1]);
      db.prepare('DELETE FROM cart_items WHERE id = ? AND session_id = ?').run(
        itemId,
        ctx.sessionId
      );
      return respond(200, buildCartResponse(ctx.sessionId, ctx.user?.id));
    }

    if (method === 'DELETE' && pathname === '/api/cart') {
      db.prepare('DELETE FROM cart_items WHERE session_id = ?').run(ctx.sessionId);
      return respond(200, buildCartResponse(ctx.sessionId, ctx.user?.id));
    }

    if (method === 'POST' && pathname === '/api/promo/validate') {
      const body = await readJsonBody(req);
      const cart = buildCartResponse(ctx.sessionId, ctx.user?.id);
      const subtotal =
        typeof body.subtotalCents === 'number' && body.subtotalCents >= 0
          ? body.subtotalCents
          : cart.subtotalCents;
      const promo = evaluatePromo(body.code, subtotal);
      if (!promo) throw new ApiError(400, 'Please enter a promo code.');
      return respond(200, { promo });
    }

    // --- AUTH ---
    if (method === 'GET' && pathname === '/api/auth/me') {
      return respond(200, { user: ctx.user });
    }

    if (method === 'POST' && pathname === '/api/auth/register') {
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim();
      const email = validateEmail(body.email);
      const password = String(body.password || '');

      if (name.length < 2 || name.length > 80) {
        throw new ApiError(400, 'Full name must be between 2 and 80 characters.');
      }
      if (password.length < 8) {
        throw new ApiError(400, 'Password must be at least 8 characters long.');
      }

      const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
      if (existing) {
        throw new ApiError(409, 'An account with this email already exists.', 'EMAIL_EXISTS');
      }

      const res = db
        .prepare('INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)')
        .run(name, email, hashPassword(password), 'customer');

      const user = db
        .prepare('SELECT id, name, email, role, created_at FROM users WHERE id = ?')
        .get(Number(res.lastInsertRowid));

      db.prepare('UPDATE cart_items SET user_id = ? WHERE session_id = ?').run(
        user.id,
        ctx.sessionId
      );

      const token = signToken(
        { uid: user.id, role: user.role, exp: Date.now() + 1000 * 60 * 60 * 24 * 14 },
        secret
      );
      ctx.setCookies.push(
        serializeCookie('musclora_auth', token, {
          maxAge: 60 * 60 * 24 * 14,
          httpOnly: true,
          sameSite: 'Lax'
        })
      );

      return respond(201, { user });
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      const body = await readJsonBody(req);
      const email = validateEmail(body.email);
      const password = String(body.password || '');

      const userRow = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
      if (!userRow || !verifyPassword(password, userRow.password_hash)) {
        throw new ApiError(401, 'Invalid email or password.', 'INVALID_CREDENTIALS');
      }

      db.prepare('UPDATE cart_items SET user_id = ? WHERE session_id = ?').run(
        userRow.id,
        ctx.sessionId
      );

      const token = signToken(
        { uid: userRow.id, role: userRow.role, exp: Date.now() + 1000 * 60 * 60 * 24 * 14 },
        secret
      );
      ctx.setCookies.push(
        serializeCookie('musclora_auth', token, {
          maxAge: 60 * 60 * 24 * 14,
          httpOnly: true,
          sameSite: 'Lax'
        })
      );

      return respond(200, {
        user: {
          id: userRow.id,
          name: userRow.name,
          email: userRow.email,
          role: userRow.role,
          created_at: userRow.created_at
        }
      });
    }

    if (method === 'POST' && pathname === '/api/auth/logout') {
      ctx.setCookies.push(
        serializeCookie('musclora_auth', '', { maxAge: 0, httpOnly: true, sameSite: 'Lax' })
      );
      return respond(200, { ok: true });
    }

    // --- ORDERS ---
    if (method === 'POST' && pathname === '/api/orders') {
      const body = await readJsonBody(req);
      const customerName = String(body.customerName || ctx.user?.name || '').trim();
      const customerEmail = validateEmail(body.customerEmail || ctx.user?.email || '');
      const customerPhone = String(body.customerPhone || '').trim();
      const shippingAddress = String(body.shippingAddress || '').trim();
      const city = String(body.city || '').trim();
      const postalCode = String(body.postalCode || '').trim();
      const country = String(body.country || 'India').trim() || 'India';
      const cardNumberRaw = String(body.cardNumber || '').replace(/\s+/g, '');

      if (customerName.length < 2) {
        throw new ApiError(400, 'Please enter the recipient full name.');
      }
      if (shippingAddress.length < 5) {
        throw new ApiError(400, 'Please enter a complete street shipping address.');
      }
      if (city.length < 2) {
        throw new ApiError(400, 'Please enter a valid city.');
      }

      const paymentLast4 = /^\d{4,}$/.test(cardNumberRaw) ? cardNumberRaw.slice(-4) : '4242';

      db.exec('BEGIN IMMEDIATE');
      try {
        const cart = buildCartResponse(ctx.sessionId, ctx.user?.id);
        if (cart.items.length === 0) {
          throw new ApiError(400, 'Your cart is empty.', 'EMPTY_CART');
        }

        for (const item of cart.items) {
          const v = db
            .prepare('SELECT stock FROM product_variants WHERE id = ?')
            .get(item.variantId);
          if (!v || v.stock < item.quantity) {
            throw new ApiError(
              409,
              `Insufficient stock for ${item.name} (${item.flavor}). Available: ${v?.stock ?? 0}.`,
              'INSUFFICIENT_STOCK'
            );
          }
        }

        let promoResult = null;
        if (body.promoCode && String(body.promoCode).trim()) {
          promoResult = evaluatePromo(body.promoCode, cart.subtotalCents);
        }

        const discountCents = promoResult ? promoResult.discountCents : 0;
        const discountedSubtotal = Math.max(0, cart.subtotalCents - discountCents);
        const shippingCents =
          discountedSubtotal >= FREE_SHIPPING_THRESHOLD_CENTS ? 0 : STANDARD_SHIPPING_CENTS;
        const taxCents = Math.round(discountedSubtotal * TAX_RATE);
        const totalCents = discountedSubtotal + shippingCents + taxCents;

        const orderNumber = `MSC-${new Date().getFullYear()}-${crypto
          .randomBytes(3)
          .toString('hex')
          .toUpperCase()}`;

        const orderRes = db
          .prepare(
            `INSERT INTO orders (
              order_number, session_id, user_id, customer_name, customer_email, customer_phone,
              shipping_address, city, postal_code, country, promo_code,
              subtotal_cents, discount_cents, shipping_cents, tax_cents, total_cents,
              status, payment_last4
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Processing', ?)`
          )
          .run(
            orderNumber,
            ctx.sessionId,
            ctx.user?.id ?? null,
            customerName,
            customerEmail,
            customerPhone,
            shippingAddress,
            city,
            postalCode,
            country,
            promoResult?.code ?? null,
            cart.subtotalCents,
            discountCents,
            shippingCents,
            taxCents,
            totalCents,
            paymentLast4
          );

        const orderId = Number(orderRes.lastInsertRowid);
        const insertItem = db.prepare(
          `INSERT INTO order_items (
            order_id, product_id, variant_id, product_name, flavor, size_label, unit_price_cents, quantity
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        );
        const decrementStock = db.prepare(
          'UPDATE product_variants SET stock = stock - ? WHERE id = ?'
        );

        for (const item of cart.items) {
          insertItem.run(
            orderId,
            item.productId,
            item.variantId,
            item.name,
            item.flavor,
            item.sizeLabel,
            item.unitPriceCents,
            item.quantity
          );
          decrementStock.run(item.quantity, item.variantId);
        }

        db.prepare('DELETE FROM cart_items WHERE session_id = ?').run(ctx.sessionId);
        db.exec('COMMIT');

        const createdOrder = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
        return respond(201, { order: hydrateOrder(createdOrder) });
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    }

    if (method === 'GET' && pathname === '/api/orders') {
      let rows;
      if (ctx.user) {
        rows = db
          .prepare(
            'SELECT * FROM orders WHERE user_id = ? OR session_id = ? ORDER BY id DESC LIMIT 25'
          )
          .all(ctx.user.id, ctx.sessionId);
      } else {
        rows = db
          .prepare('SELECT * FROM orders WHERE session_id = ? ORDER BY id DESC LIMIT 25')
          .all(ctx.sessionId);
      }
      return respond(200, { orders: rows.map(hydrateOrder) });
    }

    const orderLookupMatch = pathname.match(/^\/api\/orders\/([A-Z0-9-]+)$/i);
    if (method === 'GET' && orderLookupMatch) {
      const orderNumber = orderLookupMatch[1].toUpperCase();
      const row = db
        .prepare('SELECT * FROM orders WHERE order_number = ?')
        .get(orderNumber);
      if (!row) throw new ApiError(404, `Order ${orderNumber} not found.`, 'NOT_FOUND');
      return respond(200, { order: hydrateOrder(row) });
    }

    // --- PROTEIN & STACK CALCULATOR ---
    if (method === 'POST' && pathname === '/api/calculator') {
      const body = await readJsonBody(req);
      const weight = Number(body.weight);
      const unit = body.unit === 'kg' ? 'kg' : 'lbs';
      const goal = String(body.goal || 'lean-muscle');
      const trainingDays = Math.min(7, Math.max(1, Number(body.trainingDays || 4)));
      const diet = body.diet === 'plant' ? 'plant' : 'dairy';

      if (!Number.isFinite(weight) || weight <= 0 || weight > 600) {
        throw new ApiError(400, 'Please enter a valid body weight.');
      }

      const weightKg = unit === 'kg' ? weight : weight * 0.453592;
      let multiplierLow = 1.6;
      let multiplierHigh = 2.0;
      let calorieNote = 'Maintenance to slight +200 kcal lean surplus';
      let recommendedSlugs = ['musclora-iso-pure-whey', 'musclora-creapure-creatine'];

      if (goal === 'fat-loss') {
        multiplierLow = 1.9;
        multiplierHigh = 2.3;
        calorieNote = 'Moderate -350 to -500 kcal deficit with high protein retention';
        recommendedSlugs = ['musclora-iso-pure-whey', 'musclora-hydra-bcaa-electrolytes'];
      } else if (goal === 'mass') {
        multiplierLow = 1.8;
        multiplierHigh = 2.2;
        calorieNote = '+350 to +500 kcal clean surplus with complex carbs';
        recommendedSlugs = ['musclora-titan-mass-protein', 'musclora-creapure-creatine'];
      } else if (goal === 'strength') {
        multiplierLow = 1.7;
        multiplierHigh = 2.1;
        calorieNote = 'Maintenance + performance fueling around heavy compound lifts';
        recommendedSlugs = ['musclora-creapure-creatine', 'musclora-ignite-preworkout', 'musclora-iso-pure-whey'];
      } else if (goal === 'endurance') {
        multiplierLow = 1.5;
        multiplierHigh = 1.8;
        calorieNote = 'Glycogen & electrolyte replenishment with rapid amino recovery';
        recommendedSlugs = ['musclora-hydra-bcaa-electrolytes', 'musclora-night-casein-matrix'];
      }

      if (diet === 'plant') {
        recommendedSlugs = recommendedSlugs.map((s) =>
          s === 'musclora-iso-pure-whey' || s === 'musclora-titan-mass-protein' || s === 'musclora-night-casein-matrix'
            ? 'musclora-plant-pro-organic'
            : s
        );
        recommendedSlugs = [...new Set(recommendedSlugs)];
      }

      const trainingBonus = trainingDays >= 5 ? 10 : 0;
      const proteinMinG = Math.round(weightKg * multiplierLow + trainingBonus);
      const proteinMaxG = Math.round(weightKg * multiplierHigh + trainingBonus);
      const waterLiters = Number((weightKg * 0.04 + trainingDays * 0.1).toFixed(1));
      const creatineG = weightKg > 85 ? 5 : 5;

      const recommendedProducts = recommendedSlugs
        .map((slug) => db.prepare('SELECT * FROM products WHERE slug = ?').get(slug))
        .filter(Boolean)
        .map(hydrateProduct);

      return respond(200, {
        plan: {
          weightKg: Number(weightKg.toFixed(1)),
          goal,
          trainingDays,
          diet,
          proteinMinG,
          proteinMaxG,
          creatineDailyG: creatineG,
          waterLiters,
          calorieNote,
          scoopsSuggested: goal === 'mass' ? 2 : 1,
          recommendedProducts
        }
      });
    }

    // --- NEWSLETTER ---
    if (method === 'POST' && pathname === '/api/newsletter') {
      const body = await readJsonBody(req);
      const email = validateEmail(body.email);
      const goal = String(body.goal || 'General Performance').trim().slice(0, 60);

      db.prepare(
        `INSERT INTO newsletter_subscribers (email, goal)
         VALUES (?, ?)
         ON CONFLICT(email) DO UPDATE SET goal = excluded.goal`
      ).run(email, goal);

      return respond(201, {
        subscribed: true,
        email,
        welcomeCode: 'FIRST10',
        message: 'Welcome to MUSCLORA Labs. Use code FIRST10 for 10% off your next stack.'
      });
    }

    // --- ADMIN ---
    if (method === 'GET' && pathname === '/api/admin/overview') {
      requireAdmin(ctx);
      const stats = db
        .prepare(
          `SELECT
            COUNT(*) AS total_orders,
            COALESCE(SUM(total_cents), 0) AS total_revenue_cents
           FROM orders WHERE status != 'Cancelled'`
        )
        .get();
      const subscriberStats = db
        .prepare('SELECT COUNT(*) AS subscribers FROM newsletter_subscribers')
        .get();
      const orders = db
        .prepare('SELECT * FROM orders ORDER BY id DESC LIMIT 30')
        .all()
        .map(hydrateOrder);
      const products = db
        .prepare('SELECT * FROM products ORDER BY id ASC')
        .all()
        .map(hydrateProduct);

      return respond(200, {
        stats: {
          totalOrders: stats.total_orders,
          totalRevenueCents: stats.total_revenue_cents,
          subscribers: subscriberStats.subscribers,
          productCount: products.length
        },
        orders,
        products
      });
    }

    const adminVariantMatch = pathname.match(/^\/api\/admin\/variants\/(\d+)$/);
    if (method === 'PATCH' && adminVariantMatch) {
      requireAdmin(ctx);
      const variantId = Number(adminVariantMatch[1]);
      const body = await readJsonBody(req);
      const variant = db.prepare('SELECT * FROM product_variants WHERE id = ?').get(variantId);
      if (!variant) throw new ApiError(404, 'Variant not found.', 'NOT_FOUND');

      const nextStock =
        body.stock !== undefined ? Number(body.stock) : variant.stock;
      const nextPrice =
        body.priceCents !== undefined ? Number(body.priceCents) : variant.price_cents;

      if (!Number.isInteger(nextStock) || nextStock < 0 || nextStock > 10000) {
        throw new ApiError(400, 'Stock must be a non-negative integer.');
      }
      if (!Number.isInteger(nextPrice) || nextPrice < 100 || nextPrice > 5000000) {
        throw new ApiError(400, 'Price must be between ₹1 and ₹50,000.');
      }

      db.prepare('UPDATE product_variants SET stock = ?, price_cents = ? WHERE id = ?').run(
        nextStock,
        nextPrice,
        variantId
      );

      const updated = db.prepare('SELECT * FROM product_variants WHERE id = ?').get(variantId);
      return respond(200, {
        variant: {
          id: updated.id,
          sku: updated.sku,
          flavor: updated.flavor,
          sizeLabel: updated.size_label,
          priceCents: updated.price_cents,
          stock: updated.stock
        }
      });
    }

    const adminOrderMatch = pathname.match(/^\/api\/admin\/orders\/(\d+)$/);
    if (method === 'PATCH' && adminOrderMatch) {
      requireAdmin(ctx);
      const orderId = Number(adminOrderMatch[1]);
      const body = await readJsonBody(req);
      const status = String(body.status || '').trim();
      if (!ALLOWED_ORDER_STATUSES.includes(status)) {
        throw new ApiError(400, `Status must be one of: ${ALLOWED_ORDER_STATUSES.join(', ')}`);
      }
      const existing = db.prepare('SELECT id FROM orders WHERE id = ?').get(orderId);
      if (!existing) throw new ApiError(404, 'Order not found.', 'NOT_FOUND');

      db.prepare('UPDATE orders SET status = ? WHERE id = ?').run(status, orderId);
      const updated = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
      return respond(200, { order: hydrateOrder(updated) });
    }

    if (method === 'POST' && pathname === '/api/admin/products') {
      requireAdmin(ctx);
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim();
      const subtitle = String(body.subtitle || 'Precision sports nutrition formula').trim();
      const category = String(body.category || 'Proteins').trim();
      const goal = String(body.goal || 'Lean Muscle').trim();
      const description = String(body.description || '').trim();
      const flavor = String(body.flavor || 'Pure Natural').trim();
      const sizeLabel = String(body.sizeLabel || '30 Servings').trim();
      const priceCents = Number(body.priceCents);
      const stock = Number(body.stock ?? 25);
      const proteinGrams = Number(body.proteinGrams ?? 0);
      const calories = Number(body.calories ?? 0);
      const imageUrl = String(body.imageUrl || '/images/whey-isolate.jpg').trim();

      if (name.length < 3 || description.length < 10) {
        throw new ApiError(400, 'Product name and description are required.');
      }
      if (!Number.isInteger(priceCents) || priceCents < 100) {
        throw new ApiError(400, 'Valid priceCents (>= 100, i.e. ₹1) is required.');
      }

      const slugBase = name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '');
      const slug = `${slugBase}-${crypto.randomBytes(2).toString('hex')}`;
      const sku = `MSC-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      const batchCode = `MSC-NEW-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

      db.exec('BEGIN IMMEDIATE');
      try {
        const res = db
          .prepare(
            `INSERT INTO products (
              slug, name, subtitle, category, goal, badge, description,
              highlights_json, nutrition_json, ingredients, batch_code, image_url,
              protein_grams, calories, servings_base, featured, rating_avg, review_count
            ) VALUES (?, ?, ?, ?, ?, 'New Drop', ?, ?, ?, ?, ?, ?, ?, ?, 30, 0, 5.0, 0)`
          )
          .run(
            slug,
            name,
            subtitle,
            category,
            goal,
            description,
            JSON.stringify(['3rd-party lab verified purity', 'Zero artificial dyes or fillers']),
            JSON.stringify({
              servingSize: '1 Scoop',
              calories,
              protein: `${proteinGrams}g`
            }),
            'Clean performance-grade ingredients.',
            batchCode,
            imageUrl,
            proteinGrams,
            calories
          );

        const productId = Number(res.lastInsertRowid);
        db.prepare(
          `INSERT INTO product_variants (
            product_id, sku, flavor, size_label, servings, price_cents, compare_at_cents, stock
          ) VALUES (?, ?, ?, ?, 30, ?, ?, ?)`
        ).run(productId, sku, flavor, sizeLabel, priceCents, Math.round(priceCents * 1.15), stock);

        db.exec('COMMIT');
        const created = db.prepare('SELECT * FROM products WHERE id = ?').get(productId);
        return respond(201, { product: hydrateProduct(created) });
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    }

    throw new ApiError(404, `Route ${method} ${pathname} not found.`, 'NOT_FOUND');
  }

  return { handleApi };
}
