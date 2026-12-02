import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hashPassword } from './auth.js';

export function initDatabase(dbPath = path.resolve(process.cwd(), 'data', 'musclora.db')) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'customer',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      subtitle TEXT NOT NULL,
      category TEXT NOT NULL,
      goal TEXT NOT NULL,
      badge TEXT,
      description TEXT NOT NULL,
      highlights_json TEXT NOT NULL,
      nutrition_json TEXT NOT NULL,
      ingredients TEXT NOT NULL,
      batch_code TEXT NOT NULL,
      image_url TEXT NOT NULL,
      protein_grams INTEGER NOT NULL DEFAULT 0,
      calories INTEGER NOT NULL DEFAULT 0,
      servings_base INTEGER NOT NULL DEFAULT 30,
      featured INTEGER NOT NULL DEFAULT 0,
      rating_avg REAL NOT NULL DEFAULT 4.9,
      review_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS product_variants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      sku TEXT NOT NULL UNIQUE,
      flavor TEXT NOT NULL,
      size_label TEXT NOT NULL,
      servings INTEGER NOT NULL,
      price_cents INTEGER NOT NULL,
      compare_at_cents INTEGER,
      stock INTEGER NOT NULL DEFAULT 25
    );

    CREATE TABLE IF NOT EXISTS cart_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      variant_id INTEGER NOT NULL REFERENCES product_variants(id) ON DELETE CASCADE,
      quantity INTEGER NOT NULL CHECK(quantity > 0),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(session_id, variant_id)
    );

    CREATE TABLE IF NOT EXISTS promo_codes (
      code TEXT PRIMARY KEY,
      discount_type TEXT NOT NULL CHECK(discount_type IN ('percent', 'fixed')),
      discount_value INTEGER NOT NULL,
      min_subtotal_cents INTEGER NOT NULL DEFAULT 0,
      description TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_number TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      customer_name TEXT NOT NULL,
      customer_email TEXT NOT NULL,
      customer_phone TEXT,
      shipping_address TEXT NOT NULL,
      city TEXT NOT NULL,
      postal_code TEXT,
      country TEXT NOT NULL DEFAULT 'India',
      promo_code TEXT,
      subtotal_cents INTEGER NOT NULL,
      discount_cents INTEGER NOT NULL DEFAULT 0,
      shipping_cents INTEGER NOT NULL DEFAULT 0,
      tax_cents INTEGER NOT NULL DEFAULT 0,
      total_cents INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'Processing',
      payment_last4 TEXT NOT NULL DEFAULT '4242',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      product_id INTEGER NOT NULL REFERENCES products(id),
      variant_id INTEGER NOT NULL REFERENCES product_variants(id),
      product_name TEXT NOT NULL,
      flavor TEXT NOT NULL,
      size_label TEXT NOT NULL,
      unit_price_cents INTEGER NOT NULL,
      quantity INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      author_name TEXT NOT NULL,
      rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      verified_purchase INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS newsletter_subscribers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      goal TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  seedDatabase(db);
  return db;
}

function seedDatabase(db) {
  const { count } = db.prepare('SELECT COUNT(*) AS count FROM products').get();
  if (count > 0) return;

  const insertUser = db.prepare(`
    INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)
  `);
  insertUser.run('MUSCLORA Ops', 'admin@musclora.com', hashPassword('MuscloraAdmin2026!'), 'admin');
  insertUser.run('Alex Rivera', 'athlete@musclora.com', hashPassword('Athlete2026!'), 'customer');

  const insertPromo = db.prepare(`
    INSERT INTO promo_codes (code, discount_type, discount_value, min_subtotal_cents, description, active)
    VALUES (?, ?, ?, ?, ?, 1)
  `);
  insertPromo.run('MUSCLE15', 'percent', 15, 250000, '15% off orders over ₹2,500');
  insertPromo.run('FIRST10', 'percent', 10, 0, '10% off any order');
  insertPromo.run('STACK20', 'fixed', 50000, 500000, '₹500 off stack orders over ₹5,000');

  const products = [
    {
      slug: 'musclora-iso-pure-whey',
      name: 'ISO-PURE 100% Whey Isolate',
      subtitle: 'Cold-filtered micro-fraction whey protein isolate',
      category: 'Proteins',
      goal: 'Lean Muscle',
      badge: 'Best Seller',
      description:
        'Ultra-clean, cold-cross-flow microfiltered whey isolate delivering 27g of rapidly absorbed complete protein per scoop with <0.5g fat and zero proprietary fillers. Informed-Sport batch tested.',
      highlights: [
        '27g fast-digesting protein & 6.2g natural BCAAs per serving',
        'Less than 1g carbs and 0.5g fat for clean lean-mass recovery',
        'DigeZyme digestive enzyme blend for zero bloating',
        '3rd-party lab verified for heavy metals and label accuracy'
      ],
      nutrition: {
        servingSize: '31g (1 Level Scoop)',
        calories: 115,
        protein: '27g',
        carbs: '1g',
        sugar: '0.5g',
        fat: '0.5g',
        sodium: '65mg',
        leucine: '3.1g',
        bcaaTotal: '6.2g'
      },
      ingredients:
        'Cold-Filtered Whey Protein Isolate (Milk), Natural Cocoa / Vanilla Bean Extract, Sunflower Lecithin, Sea Salt, Stevia Leaf Extract, DigeZyme Multi-Enzyme Complex.',
      batch_code: 'MSC-ISO-2611A',
      image_url: '/images/whey-isolate.jpg',
      protein_grams: 27,
      calories: 115,
      servings_base: 30,
      featured: 1,
      variants: [
        { sku: 'MSC-ISO-CHOC-2LB', flavor: 'Dark Belgian Cocoa', size_label: '2 lb (30 Servings)', servings: 30, price_cents: 349900, compare_at_cents: 419900, stock: 42 },
        { sku: 'MSC-ISO-VAN-2LB', flavor: 'Madagascar Vanilla', size_label: '2 lb (30 Servings)', servings: 30, price_cents: 349900, compare_at_cents: 419900, stock: 34 },
        { sku: 'MSC-ISO-SAL-2LB', flavor: 'Salted Espresso', size_label: '2 lb (30 Servings)', servings: 30, price_cents: 359900, compare_at_cents: 429900, stock: 18 },
        { sku: 'MSC-ISO-CHOC-5LB', flavor: 'Dark Belgian Cocoa', size_label: '5 lb (73 Servings)', servings: 73, price_cents: 699900, compare_at_cents: 849900, stock: 22 }
      ],
      reviews: [
        { author_name: 'Marcus T.', rating: 5, title: 'Zero clumps, ultra-light on the stomach', body: 'Mixes effortlessly in cold water with just a shaker ball. Dark Belgian Cocoa tastes like dark chocolate milk without being syrupy.', verified: 1 },
        { author_name: 'Elena K.', rating: 5, title: 'Macros are unbeatable for prep', body: '115 calories for 27g protein helped me hit my cut targets easily. Love that the batch test code is printed right on the tub.', verified: 1 }
      ]
    },
    {
      slug: 'musclora-creapure-creatine',
      name: 'MICRON-5 Creatine Monohydrate',
      subtitle: '200-mesh pharmaceutical-grade micronized creatine',
      category: 'Creatine',
      goal: 'Strength & Power',
      badge: 'Lab Verified',
      description:
        '100% pure 200-mesh micronized creatine monohydrate engineered for effortless dissolution and rapid intramuscular ATP regeneration. Unflavored so it stacks seamlessly with protein or pre-workout.',
      highlights: [
        '5g pure micronized creatine monohydrate per scoop',
        'Supports peak power output, sprint capacity & cellular hydration',
        'Ultra-fine 200-mesh milling — no gritty sediment',
        'HPLC tested 99.9% purity, zero fillers or anti-caking agents'
      ],
      nutrition: {
        servingSize: '5g (1 Scoop)',
        calories: 0,
        protein: '0g',
        carbs: '0g',
        sugar: '0g',
        fat: '0g',
        creatine: '5,000mg'
      },
      ingredients: '100% Pure Micronized Creatine Monohydrate (200 Mesh).',
      batch_code: 'MSC-CRE-2610C',
      image_url: '/images/creatine-mono.jpg',
      protein_grams: 0,
      calories: 0,
      servings_base: 60,
      featured: 1,
      variants: [
        { sku: 'MSC-CRE-UNF-300G', flavor: 'Unflavored Pure', size_label: '300g (60 Servings)', servings: 60, price_cents: 119900, compare_at_cents: 149900, stock: 64 },
        { sku: 'MSC-CRE-UNF-600G', flavor: 'Unflavored Pure', size_label: '600g (120 Servings)', servings: 120, price_cents: 219900, compare_at_cents: 269900, stock: 31 },
        { sku: 'MSC-CRE-CIT-300G', flavor: 'Yuzu Citrus', size_label: '300g (60 Servings)', servings: 60, price_cents: 129900, compare_at_cents: 159900, stock: 19 }
      ],
      reviews: [
        { author_name: 'Devon R.', rating: 5, title: 'Actually dissolves completely', body: 'Other creatines leave sand at the bottom of my glass. This disappears in 10 seconds of stirring.', verified: 1 },
        { author_name: 'Priya S.', rating: 5, title: 'Clean strength gains', body: 'Added 15 lbs to my working squat sets within 4 weeks of consistent 5g daily use.', verified: 1 }
      ]
    },
    {
      slug: 'musclora-ignite-preworkout',
      name: 'IGNITE V3 High-Performance Pre',
      subtitle: 'Clinically dosed pump, focus & clean energy matrix',
      category: 'Pre-Workout',
      goal: 'Energy & Focus',
      badge: 'Clinically Dosed',
      description:
        'Formulated without proprietary blends or crash-inducing megadoses. Delivers 8g L-Citrulline Malate, 3.2g Beta-Alanine, 250mg natural caffeine + L-Theanine for razor-sharp tunnel vision and skin-splitting vascularity.',
      highlights: [
        '8,000mg L-Citrulline Malate (2:1) for nitric oxide blood flow',
        '3,200mg CarnoSyn Beta-Alanine to buffer lactic acid fatigue',
        '250mg dual-release caffeine + 200mg L-Theanine (zero jitters)',
        'Fully transparent label — every milligram disclosed'
      ],
      nutrition: {
        servingSize: '16.5g (1 Full Scoop)',
        calories: 5,
        protein: '0g',
        carbs: '1g',
        sugar: '0g',
        fat: '0g',
        citrullineMalate: '8,000mg',
        betaAlanine: '3,200mg',
        caffeine: '250mg'
      },
      ingredients:
        'L-Citrulline Malate 2:1, Beta-Alanine, Betaine Anhydrous, L-Tyrosine, Natural Caffeine (Green Coffee Bean), L-Theanine, Himalayan Pink Salt, Natural Flavors, Beetroot Extract.',
      batch_code: 'MSC-IGN-2611F',
      image_url: '/images/pre-workout.jpg',
      protein_grams: 0,
      calories: 5,
      servings_base: 30,
      featured: 1,
      variants: [
        { sku: 'MSC-IGN-BLOOD-30', flavor: 'Blood Orange Chili', size_label: '30 Servings (495g)', servings: 30, price_cents: 229900, compare_at_cents: 279900, stock: 29 },
        { sku: 'MSC-IGN-BLUERAZ-30', flavor: 'Arctic Blue Raz', size_label: '30 Servings (495g)', servings: 30, price_cents: 229900, compare_at_cents: 279900, stock: 37 },
        { sku: 'MSC-IGN-MELON-30', flavor: 'Sour Watermelon', size_label: '30 Servings (495g)', servings: 30, price_cents: 229900, compare_at_cents: 279900, stock: 14 }
      ],
      reviews: [
        { author_name: 'Jordan H.', rating: 5, title: 'Sustained focus with zero post-gym crash', body: 'I train at 6 AM before work and Ignite locks me in without leaving me wiped out at 11 AM.', verified: 1 }
      ]
    },
    {
      slug: 'musclora-plant-pro-organic',
      name: 'PLANT-PRO Complete Vegan Isolate',
      subtitle: 'Sprouted pea, pumpkin seed & watermelon seed protein',
      category: 'Proteins',
      goal: 'Lean Muscle',
      badge: 'Plant-Based',
      description:
        'Silky, non-chalky plant protein engineered from organic sprouted yellow pea, cold-pressed pumpkin seed, and watermelon seed isolates for a complete EAA amino profile matching dairy whey.',
      highlights: [
        '25g complete plant protein with all 9 essential amino acids',
        'Velvety texture — micronized to eliminate plant grit',
        'Dairy-free, soy-free, gluten-free & certified organic',
        'Added prebiotic chicory root fiber for gut comfort'
      ],
      nutrition: {
        servingSize: '34g (1 Scoop)',
        calories: 130,
        protein: '25g',
        carbs: '3g',
        sugar: '0g',
        fat: '2g',
        iron: '6mg (33% DV)',
        fiber: '2g'
      },
      ingredients:
        'Organic Sprouted Pea Protein Isolate, Organic Pumpkin Seed Protein, Watermelon Seed Protein, Organic Cacao, Chicory Root Inulin, Sea Salt, Monk Fruit Extract.',
      batch_code: 'MSC-PLT-2609B',
      image_url: '/images/plant-protein.jpg',
      protein_grams: 25,
      calories: 130,
      servings_base: 25,
      featured: 1,
      variants: [
        { sku: 'MSC-PLT-CACAO-25', flavor: 'Cacao Hazelnut', size_label: '850g Pouch (25 Servings)', servings: 25, price_cents: 279900, compare_at_cents: 339900, stock: 26 },
        { sku: 'MSC-PLT-MATCHA-25', flavor: 'Vanilla Matcha', size_label: '850g Pouch (25 Servings)', servings: 25, price_cents: 279900, compare_at_cents: 339900, stock: 17 }
      ],
      reviews: [
        { author_name: 'Sasha M.', rating: 5, title: 'Finally a vegan protein that is not chalky', body: 'Blends smooth in almond milk and even oatmeal. Cacao Hazelnut is unreal.', verified: 1 }
      ]
    },
    {
      slug: 'musclora-hydra-bcaa-electrolytes',
      name: 'HYDRA-9 EAA + Electrolyte Complex',
      subtitle: 'Intra-workout hydration & muscle protein synthesis',
      category: 'Recovery & Hydration',
      goal: 'Recovery & Endurance',
      badge: 'Zero Sugar',
      description:
        'Sip during intense lifting or conditioning sessions to replenish sodium, potassium, and magnesium lost in sweat while fueling muscle repair with 9g fermented essential amino acids (including 6g 2:1:1 BCAAs).',
      highlights: [
        '9g fermented vegan EAAs + 6g instantized 2:1:1 BCAAs',
        '1,000mg balanced electrolyte matrix (Na, K, Mg, Ca)',
        '100mg Tart Cherry extract to reduce DOMS soreness',
        'Zero artificial dyes, zero sugar, refreshing crisp finish'
      ],
      nutrition: {
        servingSize: '14g (1 Scoop)',
        calories: 10,
        protein: '0g',
        carbs: '1g',
        sugar: '0g',
        fat: '0g',
        sodium: '400mg',
        potassium: '250mg',
        magnesium: '120mg'
      },
      ingredients:
        'Fermented L-Leucine, L-Isoleucine, L-Valine, L-Lysine, L-Threonine, Coconut Water Powder, Pink Himalayan Salt, Potassium Citrate, Magnesium Bisglycinate, Tart Cherry Extract.',
      batch_code: 'MSC-HYD-2610E',
      image_url: '/images/hydra-bcaa.jpg',
      protein_grams: 0,
      calories: 10,
      servings_base: 30,
      featured: 0,
      variants: [
        { sku: 'MSC-HYD-GLACIER-30', flavor: 'Glacier Berry', size_label: '30 Servings (420g)', servings: 30, price_cents: 189900, compare_at_cents: 229900, stock: 33 },
        { sku: 'MSC-HYD-LIME-30', flavor: 'Electric Yuzu Lime', size_label: '30 Servings (420g)', servings: 30, price_cents: 189900, compare_at_cents: 229900, stock: 24 }
      ],
      reviews: [
        { author_name: 'Carlos G.', rating: 5, title: 'Saved my 90-minute leg days', body: 'No cramping and noticeably less soreness two days after heavy squats.', verified: 1 }
      ]
    },
    {
      slug: 'musclora-titan-mass-protein',
      name: 'TITAN CLEAN MASS Whey + Oats',
      subtitle: 'Whole-food clean calorie & protein gainer',
      category: 'Proteins',
      goal: 'Mass & Bulking',
      badge: 'Clean Bulk',
      description:
        'Skip the maltodextrin sugar bombs. TITAN CLEAN MASS pairs 50g grass-fed whey blend with stone-ground Scottish oats, sweet potato powder, and MCT oil for steady, lean size gains.',
      highlights: [
        '50g multi-stage protein (Whey Isolate + Micellar Casein)',
        '640 clean whole-food calories from oats & sweet potato',
        'Only 4g naturally occurring sugar — zero maltodextrin',
        'Includes 3g creatine monohydrate built into every 2-scoop serving'
      ],
      nutrition: {
        servingSize: '160g (2 Scoops)',
        calories: 640,
        protein: '50g',
        carbs: '88g',
        sugar: '4g',
        fat: '9g',
        fiber: '7g'
      },
      ingredients:
        'Whey Protein Isolate, Micellar Casein, Stone-Ground Oat Flour, Sweet Potato Powder, Coconut MCT Powder, Creatine Monohydrate, Natural Cocoa, Digestive Enzymes.',
      batch_code: 'MSC-TIT-2611M',
      image_url: '/images/whey-isolate.jpg',
      protein_grams: 50,
      calories: 640,
      servings_base: 16,
      featured: 0,
      variants: [
        { sku: 'MSC-TIT-FUDGE-6LB', flavor: 'Double Fudge Brownie', size_label: '6 lb Tub (16 Servings)', servings: 16, price_cents: 399900, compare_at_cents: 469900, stock: 20 },
        { sku: 'MSC-TIT-PB-6LB', flavor: 'Peanut Butter Crunch', size_label: '6 lb Tub (16 Servings)', servings: 16, price_cents: 399900, compare_at_cents: 469900, stock: 15 }
      ],
      reviews: [
        { author_name: 'Liam W.', rating: 5, title: 'Clean bulk without the gut bloat', body: 'Using real oat flour instead of pure corn sugar makes all the difference.', verified: 1 }
      ]
    },
    {
      slug: 'musclora-night-casein-matrix',
      name: 'NIGHT-SHIELD Micellar Casein',
      subtitle: 'Slow-release 8-hour overnight muscle repair protein',
      category: 'Proteins',
      goal: 'Recovery & Endurance',
      badge: 'Overnight Fuel',
      description:
        'Slow-digesting micellar casein combined with Magnesium Glycinate and L-Theanine to sustain amino acid delivery across an 8-hour sleep cycle while supporting deep recovery.',
      highlights: [
        '26g slow-release micellar casein protein per scoop',
        '200mg Magnesium Bisglycinate + 150mg L-Theanine for restful sleep',
        'Rich pudding-like versatility — shake or mix as protein mousse',
        'Low fat, low sugar, certified hormone-free dairy'
      ],
      nutrition: {
        servingSize: '33g (1 Scoop)',
        calories: 120,
        protein: '26g',
        carbs: '2g',
        sugar: '1g',
        fat: '1g',
        calcium: '520mg (40% DV)'
      },
      ingredients:
        'Micellar Casein (Milk), Natural Dutch Cocoa, Magnesium Bisglycinate, L-Theanine, Guar Gum, Sea Salt, Stevia Extract.',
      batch_code: 'MSC-CAS-2610N',
      image_url: '/images/whey-isolate.jpg',
      protein_grams: 26,
      calories: 120,
      servings_base: 28,
      featured: 0,
      variants: [
        { sku: 'MSC-CAS-CHOC-28', flavor: 'Midnight Hot Cocoa', size_label: '2 lb (28 Servings)', servings: 28, price_cents: 329900, compare_at_cents: 389900, stock: 23 },
        { sku: 'MSC-CAS-CINN-28', flavor: 'Cinnamon Roll', size_label: '2 lb (28 Servings)', servings: 28, price_cents: 329900, compare_at_cents: 389900, stock: 16 }
      ],
      reviews: [
        { author_name: 'Nina V.', rating: 5, title: 'Best bedtime protein pudding', body: 'Mixes super thick with a tiny splash of milk—tastes like dessert before bed.', verified: 1 }
      ]
    },
    {
      slug: 'musclora-apex-thermo-shaker',
      name: 'APEX Insulated Steel Shaker 28oz',
      subtitle: 'Double-wall stainless steel shaker with silent vortex whisk',
      category: 'Gear',
      goal: 'Recovery & Endurance',
      badge: 'Pro Gear',
      description:
        'Odor-resistant 18/8 surgical-grade stainless steel shaker keeps shakes ice-cold for up to 24 hours. Features an integrated silent vortex mixing grate and leak-proof lockable flip cap.',
      highlights: [
        '28 oz (820 ml) capacity with laser-etched internal oz/ml markings',
        'Double-wall vacuum insulation — zero condensation in gym bags',
        'Integrated silent mixing grate (no noisy rattling wire ball)',
        'BPA-free leak-proof carry loop cap'
      ],
      nutrition: {
        capacity: '28 oz / 820 ml',
        material: '18/8 Stainless Steel',
        insulation: '24h Cold / 12h Hot',
        dishwasherSafe: 'Lid Yes / Body Hand-wash'
      },
      ingredients: 'Food-grade 304 Stainless Steel, BPA-Free Polypropylene Lid, Silicone Gasket.',
      batch_code: 'MSC-SHK-2608G',
      image_url: '/images/shaker-gear.svg',
      protein_grams: 0,
      calories: 0,
      servings_base: 1,
      featured: 0,
      variants: [
        { sku: 'MSC-SHK-BLK-28', flavor: 'Matte Obsidian', size_label: '28 oz / 820 ml', servings: 1, price_cents: 129900, compare_at_cents: 169900, stock: 55 },
        { sku: 'MSC-SHK-VOLT-28', flavor: 'Obsidian + Volt Lid', size_label: '28 oz / 820 ml', servings: 1, price_cents: 139900, compare_at_cents: 179900, stock: 30 }
      ],
      reviews: [
        { author_name: 'Tyler B.', rating: 5, title: 'Zero smell, zero leaks', body: 'No more throwing away plastic shakers after two months. Silent mixer works great.', verified: 1 }
      ]
    }
  ];

  const insertProduct = db.prepare(`
    INSERT INTO products (
      slug, name, subtitle, category, goal, badge, description,
      highlights_json, nutrition_json, ingredients, batch_code, image_url,
      protein_grams, calories, servings_base, featured, rating_avg, review_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertVariant = db.prepare(`
    INSERT INTO product_variants (
      product_id, sku, flavor, size_label, servings, price_cents, compare_at_cents, stock
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertReview = db.prepare(`
    INSERT INTO reviews (product_id, author_name, rating, title, body, verified_purchase)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  for (const p of products) {
    const ratingAvg =
      p.reviews.length > 0
        ? Number((p.reviews.reduce((sum, r) => sum + r.rating, 0) / p.reviews.length).toFixed(2))
        : 5.0;
    const res = insertProduct.run(
      p.slug,
      p.name,
      p.subtitle,
      p.category,
      p.goal,
      p.badge,
      p.description,
      JSON.stringify(p.highlights),
      JSON.stringify(p.nutrition),
      p.ingredients,
      p.batch_code,
      p.image_url,
      p.protein_grams,
      p.calories,
      p.servings_base,
      p.featured,
      ratingAvg,
      p.reviews.length
    );
    const productId = Number(res.lastInsertRowid);

    for (const v of p.variants) {
      insertVariant.run(
        productId,
        v.sku,
        v.flavor,
        v.size_label,
        v.servings,
        v.price_cents,
        v.compare_at_cents ?? null,
        v.stock
      );
    }

    for (const r of p.reviews) {
      insertReview.run(productId, r.author_name, r.rating, r.title, r.body, r.verified ? 1 : 0);
    }
  }
}
