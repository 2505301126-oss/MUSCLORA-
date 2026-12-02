const state = {
  products: [],
  cart: { items: [], itemCount: 0, subtotalCents: 0, shippingCents: 0, freeShippingThresholdCents: 299900 },
  appliedPromo: null,
  cartView: 'bag', // 'bag' | 'checkout' | 'confirmation'
  lastOrder: null,
  user: null,
  filters: {
    category: 'all',
    goal: 'all',
    q: '',
    sort: 'featured',
    inStock: false
  },
  selectedVariants: {} // productId -> variantId
};

const $ = (sel, root = document) => root.querySelector(sel);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatMoney(paise) {
  const rupees = Number(paise || 0) / 100;
  const hasFraction = Math.round(paise || 0) % 100 !== 0;
  return `₹${rupees.toLocaleString('en-IN', {
    minimumFractionDigits: hasFraction ? 2 : 0,
    maximumFractionDigits: 2
  })}`;
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {})
    },
    ...options
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.code = data.code;
    throw err;
  }
  return data;
}

// --- Toast Notification ---
let toastTimer;
function showToast(message, isError = false) {
  const el = $('#toast-popover');
  if (!el) return;
  el.textContent = message;
  el.style.borderColor = isError ? 'var(--danger)' : 'var(--brand-accent-text)';
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 3400);
}

// --- Theme Toggle (Modern Web Guidance) ---
function initThemeToggle() {
  const meta = document.querySelector('meta[name="color-scheme"]');
  const btn = $('#theme-toggle-btn');
  if (!meta || !btn) return;

  const getSystemScheme = () =>
    window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';

  const getRenderedScheme = () => {
    const c = meta.content;
    return c === 'light' || c === 'dark' ? c : getSystemScheme();
  };

  btn.addEventListener('click', () => {
    const target = getRenderedScheme() === 'dark' ? 'light' : 'dark';
    const sys = getSystemScheme();
    try {
      if (target !== sys) {
        localStorage.setItem('color-scheme', target);
        meta.content = target;
      } else {
        localStorage.removeItem('color-scheme');
        meta.content = 'light dark';
      }
    } catch {
      meta.content = target;
    }
    showToast(`Switched to ${target} mode`);
  });

  window.addEventListener('storage', (e) => {
    if (e.key === 'color-scheme') {
      meta.content = e.newValue === 'light' || e.newValue === 'dark' ? e.newValue : 'light dark';
    }
  });
}

// --- Top-Layer Dialog Helpers & Fallbacks ---
let supportsDisplayTransition;
function canTransitionDisplay() {
  if (supportsDisplayTransition !== undefined) return supportsDisplayTransition;
  if (!window.CSS?.supports?.('transition-behavior', 'allow-discrete') || !document.body) {
    return false;
  }
  const probe = document.createElement('div');
  probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = 'none';
  supportsDisplayTransition = getComputedStyle(probe).display === 'block';
  probe.remove();
  return supportsDisplayTransition;
}

function supportsTopLayerExit() {
  return Boolean(window.CSS?.supports?.('overlay', 'auto') && canTransitionDisplay());
}

async function closeTopLayer(dialog) {
  if (!dialog?.open) return;
  if (!supportsTopLayerExit()) {
    dialog.setAttribute('data-closing', '');
    const animations = dialog.getAnimations({ subtree: true });
    if (animations.length > 0) {
      await Promise.race([
        Promise.allSettled(animations.map((a) => a.finished)),
        new Promise((r) => setTimeout(r, 400))
      ]);
    }
    if (!dialog.hasAttribute('data-closing')) return;
    dialog.removeAttribute('data-closing');
  }
  dialog.close();
}

function setupDialogs() {
  const dialogs = document.querySelectorAll('dialog');
  const outside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };

  for (const dialog of dialogs) {
    dialog.addEventListener('close', () => {
      dialog.returnValue = '';
    });
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      closeTopLayer(dialog);
    });
    if (!('closedBy' in HTMLDialogElement.prototype) && dialog.getAttribute('closedby') === 'any') {
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (e) => {
        pressedOutside = outside(e, dialog);
      });
      dialog.addEventListener('pointerup', (e) => {
        if (pressedOutside && outside(e, dialog)) closeTopLayer(dialog);
      });
    }
  }

  $('#pd-close-btn').addEventListener('click', () => closeTopLayer($('#product-dialog')));
  $('#cart-close-btn').addEventListener('click', () => closeTopLayer($('#cart-dialog')));
  $('#account-close-btn').addEventListener('click', () => closeTopLayer($('#account-dialog')));
}

// --- Post-Interaction Accessible Validation ---
function initValidationSync() {
  const linkError = (el, shown) => {
    const errorId = el.dataset.error;
    if (!errorId) return;
    const ids = (el.getAttribute('aria-describedby') || '')
      .split(/\s+/)
      .filter((id) => id && id !== errorId);
    if (shown) ids.push(errorId);
    if (ids.length) el.setAttribute('aria-describedby', ids.join(' '));
    else el.removeAttribute('aria-describedby');
  };

  const announcer = document.createElement('div');
  announcer.setAttribute('aria-live', 'polite');
  announcer.classList.add('visually-hidden');
  document.body.append(announcer);

  let announceTimer;
  let announcedField;
  const flagged = new WeakSet();
  const announced = new WeakSet();
  const supportsUserInvalid = CSS.supports('selector(:user-invalid)');
  const dirtyState = new WeakMap();

  const spokenText = (node) => {
    const copy = node.cloneNode(true);
    copy.querySelectorAll('[aria-hidden="true"]').forEach((n) => n.remove());
    copy.querySelectorAll('[role="img"][aria-label]').forEach((n) => {
      n.replaceWith(`${n.getAttribute('aria-label')}: `);
    });
    return copy.textContent.replace(/\s+/g, ' ').trim();
  };

  const announceError = (el) => {
    const error = document.getElementById(el.dataset.error);
    if (!error) return;
    const label = el.labels?.[0] ? `${spokenText(el.labels[0])}: ` : '';
    clearTimeout(announceTimer);
    announcer.textContent = '';
    announcedField = el;
    announceTimer = setTimeout(() => {
      announcer.textContent = label + spokenText(error);
    }, 450);
  };

  const syncField = (el, announce = false) => {
    if (!el.matches?.('input, select, textarea')) return;
    let isInvalid = false;
    if (supportsUserInvalid) {
      isInvalid = el.matches(':user-invalid');
    } else {
      const st = dirtyState.get(el);
      isInvalid = Boolean(st?.hasBlurred && !el.validity.valid);
      el.classList.toggle('user-invalid-fallback', isInvalid);
    }

    if (isInvalid) {
      if (announce && !announced.has(el)) {
        announceError(el);
        announced.add(el);
      }
      el.setAttribute('aria-invalid', 'true');
      linkError(el, true);
      flagged.add(el);
    } else if (flagged.has(el) || el.getAttribute('aria-invalid') !== 'true') {
      el.setAttribute('aria-invalid', 'false');
      linkError(el, false);
      flagged.delete(el);
      announced.delete(el);
      if (announcedField === el) {
        clearTimeout(announceTimer);
        announcer.textContent = '';
      }
    }
  };

  document.querySelectorAll('input, select, textarea').forEach((el) => syncField(el));

  document.addEventListener(
    'blur',
    (e) => {
      if (!supportsUserInvalid && e.target?.matches?.('input, select, textarea')) {
        const st = dirtyState.get(e.target) || { hasInteracted: false, hasBlurred: false };
        st.hasBlurred = true;
        dirtyState.set(e.target, st);
      }
      syncField(e.target, true);
    },
    true
  );

  document.addEventListener('input', (e) => {
    if (!supportsUserInvalid && e.target?.matches?.('input, select, textarea')) {
      const st = dirtyState.get(e.target) || { hasInteracted: false, hasBlurred: false };
      st.hasInteracted = true;
      dirtyState.set(e.target, st);
    }
    if (e.target.hasAttribute?.('aria-invalid')) syncField(e.target, false);
  });

  document.addEventListener(
    'change',
    (e) => syncField(e.target, true),
    true
  );

  document.addEventListener(
    'invalid',
    (e) => {
      if (!supportsUserInvalid) {
        dirtyState.set(e.target, { hasInteracted: true, hasBlurred: true });
      }
      announced.add(e.target);
      syncField(e.target, false);
    },
    true
  );

  document.addEventListener(
    'reset',
    (e) => {
      setTimeout(() => {
        for (const el of e.target.elements || []) {
          dirtyState.delete(el);
          el.classList?.remove('user-invalid-fallback');
          syncField(el, false);
        }
      });
    },
    true
  );
}

function validateFormAndFocusFirst(form) {
  const valid = form.checkValidity();
  if (!valid) {
    const firstInvalid = form.querySelector(':invalid');
    if (firstInvalid) firstInvalid.focus();
  }
  return valid;
}

// --- Catalog Rendering ---
async function loadProducts() {
  const params = new URLSearchParams();
  if (state.filters.category !== 'all') params.set('category', state.filters.category);
  if (state.filters.goal !== 'all') params.set('goal', state.filters.goal);
  if (state.filters.q) params.set('q', state.filters.q);
  if (state.filters.sort) params.set('sort', state.filters.sort);
  if (state.filters.inStock) params.set('inStock', 'true');

  const data = await api(`/api/products?${params.toString()}`);
  state.products = data.products;
  renderCatalog();
}

function getActiveVariant(product) {
  const selectedId = state.selectedVariants[product.id];
  return (
    product.variants.find((v) => v.id === selectedId) ||
    product.variants.find((v) => v.stock > 0) ||
    product.variants[0]
  );
}

function renderCatalog() {
  const grid = $('#product-grid');
  const counter = $('#catalog-count');
  if (!grid || !counter) return;

  counter.textContent = `${state.products.length} formula${state.products.length === 1 ? '' : 's'} available`;

  if (state.products.length === 0) {
    grid.innerHTML = `
      <div class="pillar-card" style="grid-column: 1 / -1; text-align: center;">
        <h3>No formulas matched your filters</h3>
        <p style="margin-block: 0.5rem 1rem;">Try clearing your search term or switching training goals.</p>
        <button type="button" class="btn btn-secondary btn-sm" id="reset-filters-btn">Reset Filters</button>
      </div>
    `;
    $('#reset-filters-btn')?.addEventListener('click', () => {
      state.filters = { category: 'all', goal: 'all', q: '', sort: 'featured', inStock: false };
      $('#catalog-search').value = '';
      $('#goal-filter').value = 'all';
      $('#sort-select').value = 'featured';
      $('#instock-only').checked = false;
      document.querySelectorAll('#category-pills .pill').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.category === 'all');
      });
      loadProducts();
    });
    return;
  }

  grid.innerHTML = state.products
    .map((p) => {
      const v = getActiveVariant(p);
      const stockClass = v.stock === 0 ? 'out' : v.stock <= 10 ? 'low' : '';
      const stockText =
        v.stock === 0 ? 'Out of stock' : v.stock <= 10 ? `Only ${v.stock} left` : `${v.stock} in stock`;
      const macroTag =
        p.proteinGrams > 0 ? `${p.proteinGrams}g Protein` : p.category;

      return `
        <article class="product-card" data-product-id="${p.id}">
          <div class="card-media">
            <img
              src="${escapeHtml(p.imageUrl)}"
              alt="${escapeHtml(p.name)}"
              width="600"
              height="600"
              loading="lazy"
            >
            ${p.badge ? `<span class="card-badge">${escapeHtml(p.badge)}</span>` : ''}
            <span class="card-macro-pill">${escapeHtml(macroTag)}</span>
          </div>

          <div class="card-body">
            <div class="card-meta-row">
              <span>${escapeHtml(p.goal)}</span>
              <span class="rating-chip">★ ${Number(p.ratingAvg).toFixed(1)} (${p.reviewCount})</span>
            </div>

            <h3 class="card-title">${escapeHtml(p.name)}</h3>
            <p class="card-subtitle">${escapeHtml(p.subtitle)}</p>

            <div class="variant-picker">
              <label for="variant-select-${p.id}">Flavor &amp; Size</label>
              <select id="variant-select-${p.id}" class="variant-select" data-product-id="${p.id}">
                ${p.variants
                  .map(
                    (variant) => `
                    <option value="${variant.id}" ${variant.id === v.id ? 'selected' : ''}>
                      ${escapeHtml(variant.flavor)} — ${escapeHtml(variant.sizeLabel)} (${formatMoney(variant.priceCents)})
                    </option>
                  `
                  )
                  .join('')}
              </select>
            </div>

            <div class="card-price-row">
              <div>
                <span class="price-main" data-price-for="${p.id}">${formatMoney(v.priceCents)}</span>
                ${
                  v.compareAtCents
                    ? `<span class="price-compare" data-compare-for="${p.id}">${formatMoney(v.compareAtCents)}</span>`
                    : ''
                }
              </div>
              <span class="stock-label ${stockClass}" data-stock-for="${p.id}">${stockText}</span>
            </div>

            <div class="card-actions">
              <button
                type="button"
                class="btn btn-primary btn-sm add-cart-btn"
                data-product-id="${p.id}"
                data-variant-id="${v.id}"
                ${v.stock === 0 ? 'disabled' : ''}
              >
                ${v.stock === 0 ? 'Sold Out' : 'Add to Bag'}
              </button>
              <button
                type="button"
                class="btn btn-secondary btn-sm inspect-btn"
                data-slug="${escapeHtml(p.slug)}"
              >
                Specs
              </button>
            </div>
          </div>
        </article>
      `;
    })
    .join('');

  grid.querySelectorAll('.variant-select').forEach((sel) => {
    sel.addEventListener('change', (e) => {
      const productId = Number(e.target.dataset.productId);
      const variantId = Number(e.target.value);
      state.selectedVariants[productId] = variantId;
      const prod = state.products.find((item) => item.id === productId);
      const variant = prod?.variants.find((item) => item.id === variantId);
      if (!prod || !variant) return;

      const priceEl = grid.querySelector(`[data-price-for="${productId}"]`);
      const compareEl = grid.querySelector(`[data-compare-for="${productId}"]`);
      const stockEl = grid.querySelector(`[data-stock-for="${productId}"]`);
      const addBtn = grid.querySelector(`.add-cart-btn[data-product-id="${productId}"]`);

      if (priceEl) priceEl.textContent = formatMoney(variant.priceCents);
      if (compareEl) {
        compareEl.textContent = variant.compareAtCents ? formatMoney(variant.compareAtCents) : '';
      }
      if (stockEl) {
        stockEl.className = `stock-label ${variant.stock === 0 ? 'out' : variant.stock <= 10 ? 'low' : ''}`;
        stockEl.textContent =
          variant.stock === 0
            ? 'Out of stock'
            : variant.stock <= 10
              ? `Only ${variant.stock} left`
              : `${variant.stock} in stock`;
      }
      if (addBtn) {
        addBtn.dataset.variantId = String(variant.id);
        addBtn.disabled = variant.stock === 0;
        addBtn.textContent = variant.stock === 0 ? 'Sold Out' : 'Add to Bag';
      }
    });
  });

  grid.querySelectorAll('.add-cart-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const variantId = Number(btn.dataset.variantId);
      await addToCart(variantId, 1, btn);
    });
  });

  grid.querySelectorAll('.inspect-btn').forEach((btn) => {
    btn.addEventListener('click', () => openProductModal(btn.dataset.slug));
  });
}

// --- Product Detail Modal ---
async function openProductModal(slug) {
  const dialog = $('#product-dialog');
  const body = $('#pd-body');
  const cat = $('#pd-category');
  body.innerHTML = '<p>Loading formula specifications...</p>';
  dialog.showModal();

  try {
    const { product, reviews } = await api(`/api/products/${encodeURIComponent(slug)}`);
    cat.textContent = `${product.category} • Batch ${product.batchCode}`;
    let selectedVariant = getActiveVariant(product);

    const renderModalContent = () => {
      const nutritionRows = Object.entries(product.nutrition || {})
        .map(
          ([key, val]) => `
          <tr>
            <th>${escapeHtml(key.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase()))}</th>
            <td>${escapeHtml(String(val))}</td>
          </tr>
        `
        )
        .join('');

      body.innerHTML = `
        <div class="pd-grid">
          <div class="pd-image">
            <img src="${escapeHtml(product.imageUrl)}" alt="${escapeHtml(product.name)}" width="600" height="600">
          </div>

          <div>
            <h1 id="pd-title" class="pd-title">${escapeHtml(product.name)}</h1>
            <p class="card-subtitle">${escapeHtml(product.subtitle)} &bull; ★ ${Number(product.ratingAvg).toFixed(1)} (${product.reviewCount} reviews)</p>
            <p style="margin-block: 0.85rem;">${escapeHtml(product.description)}</p>

            <ul class="pd-highlights">
              ${product.highlights.map((h) => `<li>${escapeHtml(h)}</li>`).join('')}
            </ul>

            <div class="field" style="margin-block: 0.9rem;">
              <label for="pd-variant-select">Select Flavor / Size</label>
              <select id="pd-variant-select">
                ${product.variants
                  .map(
                    (v) => `
                  <option value="${v.id}" ${v.id === selectedVariant.id ? 'selected' : ''}>
                    ${escapeHtml(v.flavor)} — ${escapeHtml(v.sizeLabel)} — ${formatMoney(v.priceCents)} (${v.stock} left)
                  </option>
                `
                  )
                  .join('')}
              </select>
            </div>

            <div class="form-row-2" style="align-items: end; margin-block-end: 1rem;">
              <div class="field">
                <label for="pd-qty">Quantity</label>
                <input type="number" id="pd-qty" min="1" max="${Math.max(1, selectedVariant.stock)}" value="1">
              </div>
              <button
                type="button"
                id="pd-add-btn"
                class="btn btn-primary"
                ${selectedVariant.stock === 0 ? 'disabled' : ''}
              >
                ${selectedVariant.stock === 0 ? 'Out of Stock' : `Add to Bag — ${formatMoney(selectedVariant.priceCents)}`}
              </button>
            </div>

            <h3>Supplement Facts</h3>
            <table class="nutrition-table">
              <tbody>${nutritionRows}</tbody>
            </table>

            <p class="hint"><strong>Ingredients:</strong> ${escapeHtml(product.ingredients)}</p>
          </div>
        </div>

        <section class="reviews-block" aria-labelledby="reviews-heading">
          <h2 id="reviews-heading" style="margin-block-end: 1rem;">Athlete Reviews (${reviews.length})</h2>
          <div id="pd-reviews-list">
            ${
              reviews.length
                ? reviews
                    .map(
                      (r) => `
                <article class="review-card">
                  <div class="card-meta-row" style="margin-block-end: 0.35rem;">
                    <strong>${escapeHtml(r.authorName)} ${r.verifiedPurchase ? '✓ Verified Athlete' : ''}</strong>
                    <span class="rating-chip">${'★'.repeat(r.rating)}${'☆'.repeat(5 - r.rating)}</span>
                  </div>
                  <h4 style="margin-block-end: 0.25rem;">${escapeHtml(r.title)}</h4>
                  <p style="font-size: 0.9rem; color: var(--text-secondary);">${escapeHtml(r.body)}</p>
                </article>
              `
                    )
                    .join('')
                : '<p class="hint">Be the first athlete to review this formula.</p>'
            }
          </div>

          <form id="review-submit-form" class="summary-box" style="margin-block-start: 1rem;" novalidate>
            <h3>Write a Review</h3>
            <div class="form-row-2">
              <div class="field">
                <label for="rev-author">Your Name <span aria-hidden="true">*</span></label>
                <input type="text" id="rev-author" name="authorName" required minlength="2" maxlength="60" value="${escapeHtml(state.user?.name || '')}" data-error="rev-author-err">
                <div id="rev-author-err" class="error-msg"><span role="img" aria-label="Error">!</span> Enter at least 2 characters.</div>
              </div>
              <div class="field">
                <label for="rev-rating">Rating</label>
                <select id="rev-rating" name="rating">
                  <option value="5">5 Stars — Peak Performance</option>
                  <option value="4">4 Stars — Solid Formula</option>
                  <option value="3">3 Stars — Average</option>
                  <option value="2">2 Stars — Below Expectation</option>
                  <option value="1">1 Star — Poor</option>
                </select>
              </div>
            </div>
            <div class="field">
              <label for="rev-title">Headline <span aria-hidden="true">*</span></label>
              <input type="text" id="rev-title" name="title" required minlength="3" maxlength="120" placeholder="Mixability, taste, pump..." data-error="rev-title-err">
              <div id="rev-title-err" class="error-msg"><span role="img" aria-label="Error">!</span> Headline must be 3–120 characters.</div>
            </div>
            <div class="field">
              <label for="rev-body">Review <span aria-hidden="true">*</span></label>
              <textarea id="rev-body" name="body" required minlength="10" maxlength="1000" placeholder="Share how this formula performs in your training..." data-error="rev-body-err"></textarea>
              <div id="rev-body-err" class="error-msg"><span role="img" aria-label="Error">!</span> Please write at least 10 characters.</div>
            </div>
            <button type="submit" class="btn btn-secondary btn-sm">Post Review</button>
          </form>
        </section>
      `;

      $('#pd-variant-select').addEventListener('change', (e) => {
        const nextId = Number(e.target.value);
        selectedVariant = product.variants.find((v) => v.id === nextId) || selectedVariant;
        state.selectedVariants[product.id] = selectedVariant.id;
        renderModalContent();
      });

      $('#pd-add-btn').addEventListener('click', async () => {
        const qty = Math.max(1, Number($('#pd-qty').value || 1));
        await addToCart(selectedVariant.id, qty, $('#pd-add-btn'));
        await closeTopLayer(dialog);
        openCartDrawer();
      });

      $('#review-submit-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const form = e.currentTarget;
        if (!validateFormAndFocusFirst(form)) return;
        const submitBtn = form.querySelector('button[type="submit"]');
        submitBtn.disabled = true;
        try {
          const payload = {
            authorName: $('#rev-author').value.trim(),
            rating: Number($('#rev-rating').value),
            title: $('#rev-title').value.trim(),
            body: $('#rev-body').value.trim()
          };
          const created = await api(`/api/products/${encodeURIComponent(slug)}/reviews`, {
            method: 'POST',
            body: JSON.stringify(payload)
          });
          reviews.unshift(created.review);
          product.ratingAvg = created.ratingAvg;
          product.reviewCount = created.reviewCount;
          showToast('Review published! Thank you.');
          renderModalContent();
          loadProducts();
        } catch (err) {
          showToast(err.message, true);
        } finally {
          submitBtn.disabled = false;
        }
      });
    };

    renderModalContent();
  } catch (err) {
    body.innerHTML = `<p class="form-status error">${escapeHtml(err.message)}</p>`;
  }
}

// --- Cart & Checkout ---
async function refreshCart() {
  state.cart = await api('/api/cart');
  updateCartBadge();
  if ($('#cart-dialog')?.open) {
    renderCartDrawer();
  }
}

function updateCartBadge() {
  const badge = $('#header-cart-count');
  if (badge) badge.textContent = String(state.cart.itemCount || 0);

  const progress = $('#shipping-progress');
  const meterText = $('#shipping-meter-text');
  if (progress && meterText) {
    const threshold = state.cart.freeShippingThresholdCents || 299900;
    const sub = state.cart.subtotalCents || 0;
    progress.max = threshold;
    progress.value = Math.min(sub, threshold);
    if (sub >= threshold) {
      meterText.textContent = 'Unlocked: FREE Express Shipping!';
    } else {
      meterText.textContent = `Add ${formatMoney(threshold - sub)} more for Free Express Shipping`;
    }
  }
}

async function addToCart(variantId, quantity = 1, buttonEl = null) {
  const origText = buttonEl?.textContent;
  if (buttonEl) buttonEl.disabled = true;
  try {
    state.cart = await api('/api/cart/items', {
      method: 'POST',
      body: JSON.stringify({ variantId, quantity })
    });
    state.cartView = 'bag';
    updateCartBadge();
    showToast('Added to your MUSCLORA bag');
  } catch (err) {
    showToast(err.message, true);
  } finally {
    if (buttonEl) {
      buttonEl.disabled = false;
      if (origText) buttonEl.textContent = origText;
    }
  }
}

function openCartDrawer() {
  state.cartView = 'bag';
  updateCartBadge();
  renderCartDrawer();
  $('#cart-dialog').showModal();
}

function renderCartDrawer() {
  const container = $('#cart-drawer-body');
  if (!container) return;
  updateCartBadge();

  if (state.cartView === 'confirmation' && state.lastOrder) {
    const o = state.lastOrder;
    container.innerHTML = `
      <div class="summary-box" style="border-color: var(--brand-accent-text);">
        <p class="eyebrow">ORDER CONFIRMED</p>
        <h2>Order ${escapeHtml(o.orderNumber)}</h2>
        <p>Thank you, <strong>${escapeHtml(o.customerName)}</strong>! Your shipment is now <strong>${escapeHtml(o.status)}</strong>.</p>
        <div class="summary-row"><span>Items</span><span>${o.items.reduce((s, i) => s + i.quantity, 0)}</span></div>
        <div class="summary-row"><span>Discount</span><span>-${formatMoney(o.discountCents)}</span></div>
        <div class="summary-row"><span>Shipping</span><span>${o.shippingCents === 0 ? 'FREE' : formatMoney(o.shippingCents)}</span></div>
        <div class="summary-row"><span>GST (18%)</span><span>${formatMoney(o.taxCents)}</span></div>
        <div class="summary-row summary-total"><span>Paid (•••• ${escapeHtml(o.paymentLast4)})</span><span>${formatMoney(o.totalCents)}</span></div>
      </div>
      <div style="display:flex; gap: 0.75rem; margin-block-start: 1rem;">
        <button type="button" class="btn btn-primary btn-full" id="done-order-btn">Continue Shopping</button>
      </div>
    `;
    $('#done-order-btn').addEventListener('click', () => closeTopLayer($('#cart-dialog')));
    return;
  }

  if (state.cart.items.length === 0) {
    container.innerHTML = `
      <div style="text-align: center; padding-block: 3rem;">
        <h3>Your MUSCLORA bag is empty</h3>
        <p class="hint" style="margin-block: 0.5rem 1.25rem;">Add whey isolate, creatine, or a custom calculator stack to begin.</p>
        <button type="button" class="btn btn-primary" id="browse-empty-btn">Browse Formulas</button>
      </div>
    `;
    $('#browse-empty-btn').addEventListener('click', () => closeTopLayer($('#cart-dialog')));
    return;
  }

  const discountCents = state.appliedPromo?.discountCents || 0;
  const discountedSubtotal = Math.max(0, state.cart.subtotalCents - discountCents);
  const shippingCents = discountedSubtotal >= state.cart.freeShippingThresholdCents ? 0 : 9900;
  const taxCents = Math.round(discountedSubtotal * 0.18);
  const totalCents = discountedSubtotal + shippingCents + taxCents;

  if (state.cartView === 'checkout') {
    container.innerHTML = `
      <button type="button" class="btn btn-secondary btn-sm" id="back-to-bag-btn" style="margin-block-end: 1rem;">&larr; Back to Bag</button>
      <form id="checkout-form" class="calc-form" novalidate>
        <h3>Shipping &amp; Contact</h3>
        <div class="field">
          <label for="co-name">Full Name <span aria-hidden="true">*</span></label>
          <input type="text" id="co-name" name="customerName" autocomplete="name" required minlength="2" value="${escapeHtml(state.user?.name || '')}" data-error="co-name-err">
          <div id="co-name-err" class="error-msg"><span role="img" aria-label="Error">!</span> Enter recipient full name.</div>
        </div>
        <div class="field">
          <label for="co-email">Email Address <span aria-hidden="true">*</span></label>
          <input type="email" id="co-email" name="customerEmail" autocomplete="email" required value="${escapeHtml(state.user?.email || '')}" data-error="co-email-err">
          <div id="co-email-err" class="error-msg"><span role="img" aria-label="Error">!</span> Enter a valid email address.</div>
        </div>
        <div class="field">
          <label for="co-phone">Phone (for delivery updates)</label>
          <input type="tel" id="co-phone" name="customerPhone" autocomplete="tel" placeholder="+91 9053771272">
        </div>
        <div class="field">
          <label for="co-address">Street Address <span aria-hidden="true">*</span></label>
          <textarea id="co-address" name="shippingAddress" autocomplete="street-address" required minlength="5" data-error="co-addr-err"></textarea>
          <div id="co-addr-err" class="error-msg"><span role="img" aria-label="Error">!</span> Enter a complete street address.</div>
        </div>
        <div class="form-row-2">
          <div class="field">
            <label for="co-city">City <span aria-hidden="true">*</span></label>
            <input type="text" id="co-city" name="city" autocomplete="address-level2" required minlength="2" data-error="co-city-err">
            <div id="co-city-err" class="error-msg"><span role="img" aria-label="Error">!</span> Enter your city.</div>
          </div>
          <div class="field">
            <label for="co-zip">Postal Code</label>
            <input type="text" id="co-zip" name="postalCode" autocomplete="postal-code" maxlength="20">
          </div>
        </div>

        <h3 style="margin-block-start: 0.5rem;">Payment Details (Demo Checkout)</h3>
        <div class="field">
          <label for="co-card">Card Number <span aria-hidden="true">*</span></label>
          <input type="text" id="co-card" name="cardNumber" autocomplete="cc-number" inputmode="numeric" required minlength="12" maxlength="19" placeholder="4242 4242 4242 4242" data-error="co-card-err">
          <div id="co-card-err" class="error-msg"><span role="img" aria-label="Error">!</span> Enter a valid 12–19 digit test card number.</div>
        </div>
        <div class="form-row-2">
          <div class="field">
            <label for="co-exp">Expiry (MM/YY) <span aria-hidden="true">*</span></label>
            <input type="text" id="co-exp" name="cardExp" autocomplete="cc-exp" required pattern="\\d{2}/\\d{2}" placeholder="08/29" data-error="co-exp-err">
            <div id="co-exp-err" class="error-msg"><span role="img" aria-label="Error">!</span> Use MM/YY format.</div>
          </div>
          <div class="field">
            <label for="co-csc">Security Code <span aria-hidden="true">*</span></label>
            <input type="text" id="co-csc" name="cardCsc" autocomplete="cc-csc" inputmode="numeric" required pattern="\\d{3,4}" placeholder="123" data-error="co-csc-err">
            <div id="co-csc-err" class="error-msg"><span role="img" aria-label="Error">!</span> Enter 3 or 4 digits.</div>
          </div>
        </div>

        <div class="summary-box">
          <div class="summary-row"><span>Subtotal</span><span>${formatMoney(state.cart.subtotalCents)}</span></div>
          ${discountCents > 0 ? `<div class="summary-row"><span>Promo (${escapeHtml(state.appliedPromo.code)})</span><span>-${formatMoney(discountCents)}</span></div>` : ''}
          <div class="summary-row"><span>Shipping</span><span>${shippingCents === 0 ? 'FREE' : formatMoney(shippingCents)}</span></div>
          <div class="summary-row"><span>Estimated GST (18%)</span><span>${formatMoney(taxCents)}</span></div>
          <div class="summary-row summary-total"><span>Total</span><span>${formatMoney(totalCents)}</span></div>
        </div>

        <button type="submit" class="btn btn-primary btn-full" id="place-order-btn">
          Pay ${formatMoney(totalCents)} &amp; Place Order
        </button>
      </form>
    `;

    $('#back-to-bag-btn').addEventListener('click', () => {
      state.cartView = 'bag';
      renderCartDrawer();
    });

    $('#checkout-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.currentTarget;
      if (!validateFormAndFocusFirst(form)) return;
      const btn = $('#place-order-btn');
      btn.disabled = true;
      try {
        const fd = new FormData(form);
        const res = await api('/api/orders', {
          method: 'POST',
          body: JSON.stringify({
            customerName: fd.get('customerName'),
            customerEmail: fd.get('customerEmail'),
            customerPhone: fd.get('customerPhone'),
            shippingAddress: fd.get('shippingAddress'),
            city: fd.get('city'),
            postalCode: fd.get('postalCode'),
            cardNumber: fd.get('cardNumber'),
            promoCode: state.appliedPromo?.code || ''
          })
        });
        state.lastOrder = res.order;
        state.appliedPromo = null;
        state.cartView = 'confirmation';
        await refreshCart();
        await loadProducts();
        showToast(`Order ${res.order.orderNumber} confirmed!`);
      } catch (err) {
        showToast(err.message, true);
        btn.disabled = false;
      }
    });
    return;
  }

  container.innerHTML = `
    <div>
      ${state.cart.items
        .map(
          (item) => `
        <div class="cart-item">
          <img src="${escapeHtml(item.imageUrl)}" alt="${escapeHtml(item.name)}" width="64" height="64">
          <div>
            <div style="display:flex; justify-content:space-between; gap:0.5rem;">
              <strong>${escapeHtml(item.name)}</strong>
              <span style="font-family: var(--font-mono); font-weight:700;">${formatMoney(item.lineTotalCents)}</span>
            </div>
            <p class="hint">${escapeHtml(item.flavor)} &bull; ${escapeHtml(item.sizeLabel)}</p>
            <div style="display:flex; justify-content:space-between; align-items:center; margin-block-start:0.5rem;">
              <div class="qty-stepper">
                <button type="button" class="qty-dec" data-id="${item.id}" data-qty="${item.quantity - 1}" aria-label="Decrease quantity">&minus;</button>
                <span>${item.quantity}</span>
                <button type="button" class="qty-inc" data-id="${item.id}" data-qty="${item.quantity + 1}" aria-label="Increase quantity">+</button>
              </div>
              <button type="button" class="link-btn remove-item-btn" data-id="${item.id}" style="font-size:0.8rem; color:var(--danger);">Remove</button>
            </div>
          </div>
        </div>
      `
        )
        .join('')}
    </div>

    <form id="promo-form" style="display:flex; gap:0.5rem; margin-block-start:1rem;">
      <label for="promo-input" class="visually-hidden">Promo code</label>
      <input type="text" id="promo-input" placeholder="Promo code (e.g. MUSCLE15)" value="${escapeHtml(state.appliedPromo?.code || '')}" autocapitalize="characters">
      <button type="submit" class="btn btn-secondary btn-sm">Apply</button>
    </form>

    <div class="summary-box">
      <div class="summary-row"><span>Subtotal</span><span>${formatMoney(state.cart.subtotalCents)}</span></div>
      ${discountCents > 0 ? `<div class="summary-row"><span>Discount (${escapeHtml(state.appliedPromo.code)})</span><span>-${formatMoney(discountCents)}</span></div>` : ''}
      <div class="summary-row"><span>Estimated Shipping</span><span>${shippingCents === 0 ? 'FREE' : formatMoney(shippingCents)}</span></div>
      <div class="summary-row summary-total"><span>Est. Total (incl. GST)</span><span>${formatMoney(totalCents)}</span></div>
    </div>

    <button type="button" id="proceed-checkout-btn" class="btn btn-primary btn-full" style="margin-block-start: 1rem;">
      Proceed to Checkout
    </button>
  `;

  container.querySelectorAll('.qty-dec, .qty-inc').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = Number(btn.dataset.id);
      const qty = Number(btn.dataset.qty);
      try {
        state.cart = await api(`/api/cart/items/${id}`, {
          method: 'PATCH',
          body: JSON.stringify({ quantity: qty })
        });
        if (state.appliedPromo) {
          try {
            const p = await api('/api/promo/validate', {
              method: 'POST',
              body: JSON.stringify({ code: state.appliedPromo.code, subtotalCents: state.cart.subtotalCents })
            });
            state.appliedPromo = p.promo;
          } catch {
            state.appliedPromo = null;
          }
        }
        renderCartDrawer();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  container.querySelectorAll('.remove-item-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      state.cart = await api(`/api/cart/items/${btn.dataset.id}`, { method: 'DELETE' });
      renderCartDrawer();
    });
  });

  $('#promo-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const code = $('#promo-input').value.trim();
    if (!code) {
      state.appliedPromo = null;
      renderCartDrawer();
      return;
    }
    try {
      const res = await api('/api/promo/validate', {
        method: 'POST',
        body: JSON.stringify({ code, subtotalCents: state.cart.subtotalCents })
      });
      state.appliedPromo = res.promo;
      showToast(`Applied ${res.promo.code}: ${res.promo.description}`);
      renderCartDrawer();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('#proceed-checkout-btn').addEventListener('click', () => {
    state.cartView = 'checkout';
    renderCartDrawer();
  });
}

// --- Protein & Stack Calculator ---
async function runCalculator() {
  const form = $('#calculator-form');
  if (!form || !validateFormAndFocusFirst(form)) return;
  const fd = new FormData(form);
  const resultsEl = $('#calc-results');

  try {
    const { plan } = await api('/api/calculator', {
      method: 'POST',
      body: JSON.stringify({
        weight: Number(fd.get('weight')),
        unit: fd.get('unit'),
        goal: fd.get('goal'),
        trainingDays: Number(fd.get('trainingDays')),
        diet: fd.get('diet')
      })
    });

    resultsEl.innerHTML = `
      <p class="eyebrow">YOUR DAILY BLUEPRINT</p>
      <h3>${plan.proteinMinG}g – ${plan.proteinMaxG}g Protein / Day</h3>
      <p class="hint" style="margin-block-start:0.25rem;">${escapeHtml(plan.calorieNote)}</p>

      <div class="calc-stats-grid">
        <div class="stat-tile"><span>Protein Target</span><strong>${plan.proteinMinG}-${plan.proteinMaxG}g</strong></div>
        <div class="stat-tile"><span>Creatine / Day</span><strong>${plan.creatineDailyG}g</strong></div>
        <div class="stat-tile"><span>Hydration</span><strong>${plan.waterLiters} L</strong></div>
      </div>

      <h4 style="margin-block-end:0.65rem;">Recommended MUSCLORA Stack</h4>
      <div class="rec-stack-list">
        ${plan.recommendedProducts
          .map((prod) => {
            const v = prod.variants[0];
            return `
            <div class="rec-stack-item">
              <img src="${escapeHtml(prod.imageUrl)}" alt="${escapeHtml(prod.name)}" width="56" height="56">
              <div>
                <strong>${escapeHtml(prod.name)}</strong>
                <p class="hint">${escapeHtml(v.flavor)} &bull; ${formatMoney(v.priceCents)}</p>
              </div>
              <button type="button" class="btn btn-secondary btn-sm calc-add-one" data-variant-id="${v.id}">Add</button>
            </div>
          `;
          })
          .join('')}
      </div>

      <button type="button" id="add-entire-stack-btn" class="btn btn-primary btn-full">
        Add Complete Stack to Bag
      </button>
    `;

    resultsEl.querySelectorAll('.calc-add-one').forEach((btn) => {
      btn.addEventListener('click', () => addToCart(Number(btn.dataset.variantId), 1, btn));
    });

    $('#add-entire-stack-btn').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      for (const prod of plan.recommendedProducts) {
        const v = prod.variants.find((x) => x.stock > 0) || prod.variants[0];
        if (v && v.stock > 0) {
          await addToCart(v.id, 1);
        }
      }
      btn.disabled = false;
      openCartDrawer();
    });
  } catch (err) {
    showToast(err.message, true);
  }
}

// --- Account, Order Tracking & Admin Console ---
async function refreshUser() {
  const res = await api('/api/auth/me');
  state.user = res.user;
  const lbl = $('#account-btn-label');
  if (lbl) {
    lbl.textContent = state.user ? state.user.name.split(' ')[0] : 'Account / Track';
  }
}

let accountTab = 'account';
function openAccountModal(initialTab = 'account') {
  accountTab = initialTab;
  renderAccountModal();
  $('#account-dialog').showModal();
}

async function renderAccountModal() {
  const body = $('#account-body');
  if (!body) return;

  const isAdmin = state.user?.role === 'admin';
  body.innerHTML = `
    <div class="tab-bar" role="tablist">
      <button type="button" class="pill ${accountTab === 'account' ? 'active' : ''}" data-tab="account">
        ${state.user ? 'Profile & Orders' : 'Sign In / Register'}
      </button>
      <button type="button" class="pill ${accountTab === 'track' ? 'active' : ''}" data-tab="track">
        Track Order
      </button>
      ${
        isAdmin
          ? `<button type="button" class="pill ${accountTab === 'admin' ? 'active' : ''}" data-tab="admin">Admin Inventory</button>`
          : ''
      }
    </div>
    <div id="account-tab-content">Loading...</div>
  `;

  body.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      accountTab = btn.dataset.tab;
      renderAccountModal();
    });
  });

  const panel = $('#account-tab-content');

  if (accountTab === 'track') {
    panel.innerHTML = `
      <form id="track-order-form" class="calc-form" novalidate>
        <div class="field">
          <label for="track-num">Order Number <span aria-hidden="true">*</span></label>
          <input type="text" id="track-num" name="orderNumber" required placeholder="MSC-2026-XXXXXX" autocapitalize="characters" data-error="track-num-err">
          <div id="track-num-err" class="error-msg"><span role="img" aria-label="Error">!</span> Enter your order number starting with MSC-.</div>
        </div>
        <button type="submit" class="btn btn-primary">Look Up Shipment</button>
      </form>
      <div id="track-result" style="margin-block-start: 1.25rem;"></div>
    `;

    $('#track-order-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!validateFormAndFocusFirst(e.currentTarget)) return;
      const num = $('#track-num').value.trim();
      try {
        const { order } = await api(`/api/orders/${encodeURIComponent(num)}`);
        $('#track-result').innerHTML = `
          <div class="summary-box">
            <div class="summary-row"><strong>Order ${escapeHtml(order.orderNumber)}</strong><span class="pill active">${escapeHtml(order.status)}</span></div>
            <p class="hint">Shipping to ${escapeHtml(order.customerName)} — ${escapeHtml(order.city)}</p>
            ${order.items.map((i) => `<div class="summary-row"><span>${i.quantity}x ${escapeHtml(i.productName)} (${escapeHtml(i.flavor)})</span><span>${formatMoney(i.lineTotalCents)}</span></div>`).join('')}
            <div class="summary-row summary-total"><span>Total</span><span>${formatMoney(order.totalCents)}</span></div>
          </div>
        `;
      } catch (err) {
        $('#track-result').innerHTML = `<p class="form-status error">${escapeHtml(err.message)}</p>`;
      }
    });
    return;
  }

  if (accountTab === 'admin' && isAdmin) {
    const overview = await api('/api/admin/overview');
    panel.innerHTML = `
      <div class="calc-stats-grid" style="margin-block-start:0;">
        <div class="stat-tile"><span>Total Revenue</span><strong>${formatMoney(overview.stats.totalRevenueCents)}</strong></div>
        <div class="stat-tile"><span>Orders</span><strong>${overview.stats.totalOrders}</strong></div>
        <div class="stat-tile"><span>Subscribers</span><strong>${overview.stats.subscribers}</strong></div>
      </div>

      <h3 style="margin-block-end:0.6rem;">Recent Orders</h3>
      <div style="overflow-x:auto; margin-block-end:1.5rem;">
        <table class="admin-table">
          <thead><tr><th>Order</th><th>Customer</th><th>Total</th><th>Status</th></tr></thead>
          <tbody>
            ${
              overview.orders.length
                ? overview.orders
                    .map(
                      (o) => `
                  <tr>
                    <td><code>${escapeHtml(o.orderNumber)}</code></td>
                    <td>${escapeHtml(o.customerName)}</td>
                    <td>${formatMoney(o.totalCents)}</td>
                    <td>
                      <select class="admin-order-status" data-order-id="${o.id}" style="min-height:36px; padding:0.25rem 0.5rem;">
                        ${['Processing', 'Packed', 'Shipped', 'Delivered', 'Cancelled']
                          .map((st) => `<option value="${st}" ${o.status === st ? 'selected' : ''}>${st}</option>`)
                          .join('')}
                      </select>
                    </td>
                  </tr>
                `
                    )
                    .join('')
                : '<tr><td colspan="4" class="hint">No orders placed yet.</td></tr>'
            }
          </tbody>
        </table>
      </div>

      <h3 style="margin-block-end:0.6rem;">Inventory Stock Control</h3>
      <div style="overflow-x:auto;">
        <table class="admin-table">
          <thead><tr><th>Product / Variant</th><th>Price (₹)</th><th>Stock</th><th>Save</th></tr></thead>
          <tbody>
            ${overview.products
              .flatMap((p) =>
                p.variants.map(
                  (v) => `
                <tr>
                  <td><strong>${escapeHtml(p.name)}</strong><br><span class="hint">${escapeHtml(v.flavor)} • ${escapeHtml(v.sizeLabel)}</span></td>
                  <td><input type="number" class="adm-price" data-vid="${v.id}" value="${(v.priceCents / 100).toFixed(0)}" step="1" min="1" style="min-height:36px; width:100px;"></td>
                  <td><input type="number" class="adm-stock" data-vid="${v.id}" value="${v.stock}" min="0" style="min-height:36px; width:76px;"></td>
                  <td><button type="button" class="btn btn-secondary btn-sm adm-save-var" data-vid="${v.id}">Save</button></td>
                </tr>
              `
                )
              )
              .join('')}
          </tbody>
        </table>
      </div>
    `;

    panel.querySelectorAll('.admin-order-status').forEach((sel) => {
      sel.addEventListener('change', async () => {
        try {
          await api(`/api/admin/orders/${sel.dataset.orderId}`, {
            method: 'PATCH',
            body: JSON.stringify({ status: sel.value })
          });
          showToast('Order status updated');
        } catch (err) {
          showToast(err.message, true);
        }
      });
    });

    panel.querySelectorAll('.adm-save-var').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const vid = btn.dataset.vid;
        const priceVal = Number(panel.querySelector(`.adm-price[data-vid="${vid}"]`).value);
        const stockVal = Number(panel.querySelector(`.adm-stock[data-vid="${vid}"]`).value);
        try {
          await api(`/api/admin/variants/${vid}`, {
            method: 'PATCH',
            body: JSON.stringify({ priceCents: Math.round(priceVal * 100), stock: stockVal })
          });
          showToast('Inventory updated');
          loadProducts();
        } catch (err) {
          showToast(err.message, true);
        }
      });
    });
    return;
  }

  // Profile / Sign-in view
  if (state.user) {
    const { orders } = await api('/api/orders');
    panel.innerHTML = `
      <div class="summary-box" style="margin-block-end: 1.25rem;">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:1rem;">
          <div>
            <h3>${escapeHtml(state.user.name)}</h3>
            <p class="hint">${escapeHtml(state.user.email)} &bull; Role: <code>${escapeHtml(state.user.role)}</code></p>
          </div>
          <button type="button" id="logout-btn" class="btn btn-secondary btn-sm">Sign Out</button>
        </div>
      </div>

      <h3 style="margin-block-end:0.65rem;">Your Order History (${orders.length})</h3>
      ${
        orders.length
          ? orders
              .map(
                (o) => `
            <div class="review-card">
              <div class="card-meta-row" style="margin-block-end:0.35rem;">
                <strong>${escapeHtml(o.orderNumber)}</strong>
                <span class="pill active" style="min-height:28px; padding:0.2rem 0.65rem;">${escapeHtml(o.status)}</span>
              </div>
              <p class="hint">${o.items.map((i) => `${i.quantity}x ${escapeHtml(i.productName)}`).join(', ')} — <strong>${formatMoney(o.totalCents)}</strong></p>
            </div>
          `
              )
              .join('')
          : '<p class="hint">No orders placed in this account yet.</p>'
      }
    `;
    $('#logout-btn').addEventListener('click', async () => {
      await api('/api/auth/logout', { method: 'POST' });
      await refreshUser();
      renderAccountModal();
      showToast('Signed out');
    });
    return;
  }

  panel.innerHTML = `
    <div class="pd-grid">
      <form id="login-form" class="calc-form" novalidate>
        <h3>Sign In</h3>
        <div class="field">
          <label for="login-email">Email <span aria-hidden="true">*</span></label>
          <input type="email" id="login-email" name="email" autocomplete="username" required data-error="login-email-err">
          <div id="login-email-err" class="error-msg"><span role="img" aria-label="Error">!</span> Enter your email address.</div>
        </div>
        <div class="field">
          <label for="login-password">Password <span aria-hidden="true">*</span></label>
          <input type="password" id="login-password" name="password" autocomplete="current-password" required minlength="8" data-error="login-pw-err">
          <div id="login-pw-err" class="error-msg"><span role="img" aria-label="Error">!</span> Password must be at least 8 characters.</div>
        </div>
        <button type="submit" class="btn btn-primary">Sign In</button>
        <p class="hint">Demo Admin: <code>admin@musclora.com</code> / <code>MuscloraAdmin2026!</code></p>
      </form>

      <form id="register-form" class="calc-form" novalidate>
        <h3>Create Athlete Account</h3>
        <div class="field">
          <label for="reg-name">Full Name <span aria-hidden="true">*</span></label>
          <input type="text" id="reg-name" name="name" autocomplete="name" required minlength="2" data-error="reg-name-err">
          <div id="reg-name-err" class="error-msg"><span role="img" aria-label="Error">!</span> Enter your full name.</div>
        </div>
        <div class="field">
          <label for="reg-email">Email <span aria-hidden="true">*</span></label>
          <input type="email" id="reg-email" name="email" autocomplete="email" required data-error="reg-email-err">
          <div id="reg-email-err" class="error-msg"><span role="img" aria-label="Error">!</span> Enter a valid email address.</div>
        </div>
        <div class="field">
          <label for="reg-password">Password (min 8 chars) <span aria-hidden="true">*</span></label>
          <input type="password" id="reg-password" name="password" autocomplete="new-password" required minlength="8" data-error="reg-pw-err">
          <div id="reg-pw-err" class="error-msg"><span role="img" aria-label="Error">!</span> Use at least 8 characters.</div>
        </div>
        <button type="submit" class="btn btn-secondary">Create Account</button>
      </form>
    </div>
  `;

  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!validateFormAndFocusFirst(e.currentTarget)) return;
    try {
      await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          email: $('#login-email').value.trim(),
          password: $('#login-password').value
        })
      });
      await refreshUser();
      showToast(`Welcome back, ${state.user.name}`);
      renderAccountModal();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('#register-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!validateFormAndFocusFirst(e.currentTarget)) return;
    try {
      await api('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          name: $('#reg-name').value.trim(),
          email: $('#reg-email').value.trim(),
          password: $('#reg-password').value
        })
      });
      await refreshUser();
      showToast(`Account created! Welcome, ${state.user.name}`);
      renderAccountModal();
    } catch (err) {
      showToast(err.message, true);
    }
  });
}

// --- Event Listeners & Boot ---
function bindControls() {
  document.querySelectorAll('#category-pills .pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#category-pills .pill').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      state.filters.category = btn.dataset.category;
      loadProducts();
    });
  });

  let searchTimer;
  $('#catalog-search')?.addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.filters.q = e.target.value.trim();
      loadProducts();
    }, 180);
  });

  $('#catalog-filter-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    state.filters.q = $('#catalog-search').value.trim();
    loadProducts();
  });

  $('#goal-filter')?.addEventListener('change', (e) => {
    state.filters.goal = e.target.value;
    loadProducts();
  });

  $('#sort-select')?.addEventListener('change', (e) => {
    state.filters.sort = e.target.value;
    loadProducts();
  });

  $('#instock-only')?.addEventListener('change', (e) => {
    state.filters.inStock = e.target.checked;
    loadProducts();
  });

  $('#calculator-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    runCalculator();
  });

  $('#newsletter-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    if (!validateFormAndFocusFirst(form)) return;
    const status = $('#newsletter-status');
    const btn = form.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      const res = await api('/api/newsletter', {
        method: 'POST',
        body: JSON.stringify({
          email: $('#nl-email').value.trim(),
          goal: $('#nl-goal').value
        })
      });
      status.classList.remove('error');
      status.textContent = res.message;
      form.reset();
    } catch (err) {
      status.classList.add('error');
      status.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });

  $('#open-cart-btn')?.addEventListener('click', openCartDrawer);
  $('#open-account-btn')?.addEventListener('click', () => openAccountModal('account'));
  $('#footer-track-btn')?.addEventListener('click', () => openAccountModal('track'));
}

async function boot() {
  initThemeToggle();
  setupDialogs();
  initValidationSync();
  bindControls();

  await Promise.all([loadProducts(), refreshCart(), refreshUser()]);
  await runCalculator();
}

boot().catch((err) => {
  console.error('Failed to boot MUSCLORA app:', err);
});
