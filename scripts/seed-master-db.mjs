import dotenv from 'dotenv';
import pg from 'pg';
import { PasswordHasherService } from '../dist/modules/identity/password/password-hasher.service.js';
import { IdentitySeedService } from '../dist/modules/identity/identity-seed.service.js';
import { DatabaseService } from '../dist/modules/platform/database/database.service.js';
import { loadDatabaseConfig } from '../dist/modules/platform/database/database.config.js';

dotenv.config();

const connectionString = process.env.DATABASE_URL;

async function seed() {
  console.log('--- Starting Comprehensive Master DB Seeding ---');
  const config = loadDatabaseConfig(process.env);
  const db = new DatabaseService(config);
  const hasher = new PasswordHasherService();
  const identitySeed = new IdentitySeedService(db);

  const client = await db.getClient();

  try {
    // 1. Seed Roles & Permissions Catalog
    console.log('Step 1: Seeding roles and permissions catalog...');
    const seedResult = await identitySeed.seedRolesAndPermissions();
    console.log('Roles & permissions seeded:', seedResult);

    // 2. Seed Super Admin, Admin, Maker & Demo Buyer Users
    console.log('Step 2: Seeding staff (superadmin, admin, maker) and buyer accounts...');
    const superAdminPasswordHash = await hasher.hashPassword('SuperAdmin123!');
    const adminPasswordHash = await hasher.hashPassword('AdminPassword123!');
    const makerPasswordHash = await hasher.hashPassword('MakerPassword123!');
    const buyerPasswordHash = await hasher.hashPassword('BuyerPassword123!');

    // Get staff role IDs
    const rolesRes = await client.query(`SELECT id, code FROM staff_roles WHERE code IN ('super_admin', 'admin', 'maker_agent');`);
    const roleMap = new Map();
    for (const r of rolesRes.rows) {
      roleMap.set(r.code, r.id);
    }
    const superAdminRoleId = roleMap.get('super_admin');
    const adminRoleId = roleMap.get('admin');
    const makerRoleId = roleMap.get('maker_agent');

    // 2a. Super Admin user
    const superAdminUserRes = await client.query(`
      INSERT INTO users (
        email_normalized, phone_e164, password_hash, email_verified_at, phone_verified_at, status, updated_at
      ) VALUES (
        'superadmin@clothmart.com', '+8801853837980', $1, NOW(), NOW(), 'active', NOW()
      ) ON CONFLICT (email_normalized) DO UPDATE
      SET password_hash = EXCLUDED.password_hash, status = 'active', updated_at = NOW()
      RETURNING id;
    `, [superAdminPasswordHash]);
    const superAdminUserId = superAdminUserRes.rows[0].id;

    const superAdminProfileRes = await client.query(`
      INSERT INTO staff_profiles (
        user_id, role_id, display_name, status, updated_at
      ) VALUES (
        $1, $2, 'ClothMart Super Admin', 'active', NOW()
      ) ON CONFLICT (user_id) DO UPDATE
      SET role_id = EXCLUDED.role_id, status = 'active', updated_at = NOW()
      RETURNING id;
    `, [superAdminUserId, superAdminRoleId]);
    const superAdminProfileId = superAdminProfileRes.rows[0].id;
    console.log('Super Admin ready: superadmin@clothmart.com / SuperAdmin123!');

    // 2b. Admin user
    const adminUserRes = await client.query(`
      INSERT INTO users (
        email_normalized, phone_e164, password_hash, email_verified_at, phone_verified_at, status, updated_at
      ) VALUES (
        'admin@clothmart.com', '+8801853837981', $1, NOW(), NOW(), 'active', NOW()
      ) ON CONFLICT (email_normalized) DO UPDATE
      SET password_hash = EXCLUDED.password_hash, status = 'active', updated_at = NOW()
      RETURNING id;
    `, [adminPasswordHash]);
    const adminUserId = adminUserRes.rows[0].id;

    await client.query(`
      INSERT INTO staff_profiles (
        user_id, role_id, display_name, status, updated_at
      ) VALUES (
        $1, $2, 'ClothMart Admin', 'active', NOW()
      ) ON CONFLICT (user_id) DO UPDATE
      SET role_id = EXCLUDED.role_id, status = 'active', updated_at = NOW();
    `, [adminUserId, adminRoleId]);
    console.log('Admin ready: admin@clothmart.com / AdminPassword123!');

    // 2c. Maker user
    const makerUserRes = await client.query(`
      INSERT INTO users (
        email_normalized, phone_e164, password_hash, email_verified_at, phone_verified_at, status, updated_at
      ) VALUES (
        'maker@clothmart.com', '+8801853837982', $1, NOW(), NOW(), 'active', NOW()
      ) ON CONFLICT (email_normalized) DO UPDATE
      SET password_hash = EXCLUDED.password_hash, status = 'active', updated_at = NOW()
      RETURNING id;
    `, [makerPasswordHash]);
    const makerUserId = makerUserRes.rows[0].id;

    const makerProfileRes = await client.query(`
      INSERT INTO staff_profiles (
        user_id, role_id, display_name, status, updated_at
      ) VALUES (
        $1, $2, 'ClothMart Maker Agent', 'active', NOW()
      ) ON CONFLICT (user_id) DO UPDATE
      SET role_id = EXCLUDED.role_id, status = 'active', updated_at = NOW()
      RETURNING id;
    `, [makerUserId, makerRoleId]);
    const makerProfileId = makerProfileRes.rows[0].id;

    // Grant operational permissions for maker
    const makerPermissionCodes = [
      'catalog.view', 'catalog.create', 'catalog.edit', 'catalog.publish',
      'media.view', 'media.create', 'media.edit',
      'inventory.view', 'inventory.manage',
      'orders.view', 'orders.create', 'orders.edit',
      'content.view', 'content.edit',
      'delivery.view', 'customers.view', 'reports.view',
    ];
    const makerPermsRes = await client.query(
      `SELECT id FROM permissions WHERE code = ANY($1::text[]) AND governance_only = FALSE;`,
      [makerPermissionCodes],
    );
    for (const p of makerPermsRes.rows) {
      await client.query(`
        INSERT INTO staff_permission_overrides (
          staff_id, permission_id, effect, changed_by_staff_id, updated_at
        ) VALUES (
          $1, $2, 'allow', $3, NOW()
        ) ON CONFLICT (staff_id, permission_id) DO UPDATE
        SET effect = EXCLUDED.effect,
            changed_by_staff_id = EXCLUDED.changed_by_staff_id,
            updated_at = NOW();
      `, [makerProfileId, p.id, superAdminProfileId]);
    }
    console.log('Maker ready: maker@clothmart.com / MakerPassword123!');

    // Buyer user
    const buyerUserRes = await client.query(`
      INSERT INTO users (
        email_normalized, phone_e164, password_hash, email_verified_at, phone_verified_at, status, updated_at
      ) VALUES (
        'buyer@clothmart.com', '+8801700000000', $1, NOW(), NOW(), 'active', NOW()
      ) ON CONFLICT (email_normalized) DO UPDATE
      SET password_hash = EXCLUDED.password_hash, status = 'active', updated_at = NOW()
      RETURNING id;
    `, [buyerPasswordHash]);
    const buyerUserId = buyerUserRes.rows[0].id;

    // Buyer customer profile
    await client.query(`
      INSERT INTO customer_profiles (
        user_id, display_name, locale, updated_at
      ) VALUES (
        $1, 'ClothMart Buyer', 'bn', NOW()
      ) ON CONFLICT (user_id) DO UPDATE
      SET display_name = EXCLUDED.display_name, updated_at = NOW();
    `, [buyerUserId]);
    console.log('Buyer account ready: buyer@clothmart.com / BuyerPassword123!');

    // 3. Seed Root Categories
    console.log('Step 3: Seeding canonical root categories...');
    const rootCategories = [
      {
        rootKey: 'clothing',
        slug: 'clothing',
        name: { en: 'Clothing', bn: 'পোশাক' },
        description: {
          en: "Premium men's, women's, and children's apparel crafted for everyday comfort and modern style.",
          bn: 'পুরুষ, নারী ও শিশুদের সেরা মানের পোশাক, আধুনিক ফ্যাশন ও দৈনন্দিন আরামের নির্ভরযোগ্য সমাহার।'
        },
        sortOrder: 1
      },
      {
        rootKey: 'bags',
        slug: 'bags',
        name: { en: 'Bags & Accessories', bn: 'ব্যাগ ও পার্স' },
        description: {
          en: 'Designer backpacks, elegant handbags, and durable travel gear for every journey.',
          bn: 'এক্সক্লুসিভ ব্যাকপ্যাক, হ্যান্ডব্যাগ এবং দীর্ঘস্থায়ী ট্রাভেল ব্যাগের আকর্ষণীয় কালেকশন।'
        },
        sortOrder: 2
      },
      {
        rootKey: 'baby-products',
        slug: 'baby-products',
        name: { en: 'Baby Products', bn: 'বেবি প্রোডাক্টস' },
        description: {
          en: 'Safe, soft, and carefully tested essentials for newborn care and toddler comfort.',
          bn: 'নবজাতক ও শিশুদের জন্য সম্পূর্ণ নিরাপদ, নরম ও মানসম্মত পোশাক এবং প্রয়োজনীয় সামগ্রী।'
        },
        sortOrder: 3
      },
      {
        rootKey: 'jewellery-imitation-gold',
        slug: 'jewellery-imitation-gold',
        name: { en: 'Jewellery & Imitation Gold', bn: 'জুয়েলারি ও ইমিটেশন গোল্ড' },
        description: {
          en: 'Radiant traditional, bridal, and contemporary imitation gold jewellery pieces.',
          bn: 'অনিন্দ্য সুন্দর ব্রাইডাল ও ক্যাজুয়াল ইমিটেশন গোল্ড জুয়েলারি, ঐতিহ্য ও আধুনিকতার মেলবন্ধন।'
        },
        sortOrder: 4
      }
    ];

    const categoryMap = new Map();

    for (const root of rootCategories) {
      const res = await client.query(`
        INSERT INTO categories (
          parent_id, root_key, slug, name_i18n, description_i18n, seo_i18n, sort_order, status, revision, updated_at
        ) VALUES (
          NULL, $1, $2, $3, $4, '{}'::jsonb, $5, 'active', 1, NOW()
        ) ON CONFLICT (root_key) DO UPDATE
        SET name_i18n = EXCLUDED.name_i18n,
            description_i18n = EXCLUDED.description_i18n,
            sort_order = EXCLUDED.sort_order,
            updated_at = NOW()
        RETURNING id, slug;
      `, [root.rootKey, root.slug, JSON.stringify(root.name), JSON.stringify(root.description), root.sortOrder]);
      categoryMap.set(root.slug, res.rows[0].id);
    }

    // 4. Seed Subcategories
    console.log('Step 4: Seeding subcategories...');
    const subCategories = [
      // Clothing subcategories
      { parent: 'clothing', slug: 'mens-panjabi', name: { en: "Men's Panjabi", bn: 'পুরুষদের পাঞ্জাবি' }, sortOrder: 1 },
      { parent: 'clothing', slug: 'jamdani-sarees', name: { en: 'Jamdani & Silk Sarees', bn: 'জামদানি ও সিল্ক শাড়ি' }, sortOrder: 2 },
      { parent: 'clothing', slug: 'salwar-kameez-kurtis', name: { en: 'Salwar Kameez & Kurtis', bn: 'সালোয়ার কামিজ ও কুর্তি' }, sortOrder: 3 },
      { parent: 'clothing', slug: 'polo-casual-shirts', name: { en: 'Polo & Casual Shirts', bn: 'পোলো ও ক্যাজুয়াল শার্ট' }, sortOrder: 4 },
      { parent: 'clothing', slug: 'boys-panjabi-sets', name: { en: "Boys' Panjabi Sets", bn: 'ছেলেদের পাঞ্জাবি সেট' }, sortOrder: 5 },
      { parent: 'clothing', slug: 'girls-festive-frocks', name: { en: "Girls' Festive Frocks", bn: 'মেয়েদের ফ্রক' }, sortOrder: 6 },
      // Bags subcategories
      { parent: 'bags', slug: 'leather-backpacks', name: { en: 'Leather Backpacks', bn: 'লেদার ব্যাকপ্যাক' }, sortOrder: 1 },
      { parent: 'bags', slug: 'womens-handbags', name: { en: "Women's Handbags", bn: 'নারীদের হ্যান্ডব্যাগ ও পার্স' }, sortOrder: 2 },
      { parent: 'bags', slug: 'mens-wallets', name: { en: 'Executive Wallets', bn: 'এক্সিকিউটিভ মানিব্যাগ' }, sortOrder: 3 },
      { parent: 'bags', slug: 'travel-duffles', name: { en: 'Travel Duffle Bags', bn: 'ট্রাভেল ডাফেল ব্যাগ' }, sortOrder: 4 },
      // Jewellery subcategories
      { parent: 'jewellery-imitation-gold', slug: 'gold-plated-necklaces', name: { en: 'Gold Plated Necklaces', bn: 'গোল্ড প্লেটেড নেকলেস' }, sortOrder: 1 },
      { parent: 'jewellery-imitation-gold', slug: 'earrings-jhumkas', name: { en: 'Earrings & Jhumkas', bn: 'কানের দুল ও ঝুমকা' }, sortOrder: 2 },
      { parent: 'jewellery-imitation-gold', slug: 'bangles-bracelets', name: { en: 'Bangles & Bala', bn: 'চুড়ি ও বালা' }, sortOrder: 3 },
      { parent: 'jewellery-imitation-gold', slug: 'anklets-payal', name: { en: 'Anklets & Payal', bn: 'নূপুর ও পায়েল' }, sortOrder: 4 },
      // Baby products subcategories
      { parent: 'baby-products', slug: 'baby-rompers-bodysuits', name: { en: 'Rompers & Bodysuits', bn: 'বেবি রম্পার ও বডিস্যুট' }, sortOrder: 1 },
      { parent: 'baby-products', slug: 'baby-feeding-essentials', name: { en: 'Feeding Essentials', bn: 'বেবি ফিডিং সামগ্রী' }, sortOrder: 2 },
      { parent: 'baby-products', slug: 'baby-bedding-swaddles', name: { en: 'Swaddles & Sleeping Bags', bn: 'সোয়াডল ও স্লিপিং ব্যাগ' }, sortOrder: 3 },
    ];

    for (const sub of subCategories) {
      const parentId = categoryMap.get(sub.parent);
      if (!parentId) continue;
      const res = await client.query(`
        INSERT INTO categories (
          parent_id, root_key, slug, name_i18n, description_i18n, seo_i18n, sort_order, status, revision, updated_at
        ) VALUES (
          $1, NULL, $2, $3, '{}'::jsonb, '{}'::jsonb, $4, 'active', 1, NOW()
        ) ON CONFLICT (slug) DO UPDATE
        SET parent_id = EXCLUDED.parent_id,
            name_i18n = EXCLUDED.name_i18n,
            sort_order = EXCLUDED.sort_order,
            updated_at = NOW()
        RETURNING id, slug;
      `, [parentId, sub.slug, JSON.stringify(sub.name), sub.sortOrder]);
      categoryMap.set(sub.slug, res.rows[0].id);
    }
    console.log(`Seeded ${categoryMap.size} categories total.`);

    // 5. Seed Media Assets & Products
    console.log('Step 5: Seeding authentic catalog products...');
    const productsData = [
      // Women's Ethnic
      {
        slug: 'dhakai-jamdani-crimson-saree',
        titleEn: 'Dhakai Jamdani Handloom Saree - Crimson & Zari',
        titleBn: 'ঢাকাই জামদানি তাঁত শাড়ি - লাল ও সোনালী জরি',
        descEn: 'Authentic 84-count pure cotton thread handloom Jamdani saree with exquisite floral zari borders.',
        descBn: 'আসল ৮৪ কাউন্টের মিহি সুতায় বোনা ঐতিহ্যবাহী ঢাকাই জামদানি শাড়ি। জড়ি সুতোর নিপুণ কারুকাজে বিয়ের জন্য শ্রেষ্ঠ।',
        categorySlug: 'jamdani-sarees',
        priceMinor: 580000, // 5,800 BDT
        compareAtMinor: 750000,
        imageUrl: 'https://images.unsplash.com/photo-1610030469983-98e550d6193c?auto=format&fit=crop&w=800&q=80',
        sku: 'JAMDANI-CRIMSON-001',
      },
      {
        slug: 'royal-katan-silk-saree-ruby-red',
        titleEn: 'Royal Mirpur Katan Silk Saree - Ruby Red & Golden Zari',
        titleBn: 'রয়েল মিরপুর কাতান সিল্ক শাড়ি - রুবী রেড ও সোনালী জরি',
        descEn: 'Heavy bridal pure silk katan saree with traditional floral all-over motifs and royal pallu.',
        descBn: 'মিরপুরের ঐতিহ্যবাহী খাঁটি সিল্ক কাতান শাড়ি। রাজকীয় লাল জমিন ও অল-ওভার সোনালী জরির ব্রাইডাল নকশা।',
        categorySlug: 'jamdani-sarees',
        priceMinor: 580000,
        compareAtMinor: 720000,
        imageUrl: 'https://images.unsplash.com/photo-1617627143750-d86bc21e42bb?auto=format&fit=crop&w=800&q=80',
        sku: 'KATAN-RUBY-002',
      },
      {
        slug: 'organza-embroidered-lavender-three-piece',
        titleEn: "Women's Organza Embroidered 3-Piece - Pastel Lavender",
        titleBn: 'মহিলাদের অর্গানজা এমব্রয়ডারি থ্রি-পিস - পেস্টেল ল্যাভেন্ডার',
        descEn: 'Delicate pastel organza kameez paired with matching inner, cigarette trousers, and a digitally printed organza dupatta.',
        descBn: 'আধুনিক পার্টি ওয়্যার অর্গানজা থ্রি-পিস। সূক্ষ্ম কারচুপি কাজ ও গর্জিয়াস ম্যাচিং ওড়না।',
        categorySlug: 'salwar-kameez-kurtis',
        priceMinor: 365000, // 3,650 BDT
        compareAtMinor: 450000,
        imageUrl: 'https://images.unsplash.com/photo-1583391733956-3750e0ff4e8b?auto=format&fit=crop&w=800&q=80',
        sku: 'ORGANZA-3PC-003',
      },
      {
        slug: 'semi-pure-silk-designer-kurti-emerald',
        titleEn: "Women's Semi-Pure Silk Designer Kurti - Emerald Green",
        titleBn: 'মহিলাদের সেমি-সিল্ক ডিজাইনার কুর্তি - এমারেল্ড গ্রিন',
        descEn: 'Graceful emerald silk kurti with intricate neck embroidery and side slit tassels.',
        descBn: 'আভিজাত্যপূর্ণ এমারেল্ড গ্রিন সেমি-সিল্ক কুর্তি। উৎসব ও অফিসের জন্য মার্জিত ও নিখুঁত কাটিং।',
        categorySlug: 'salwar-kameez-kurtis',
        priceMinor: 185000, // 1,850 BDT
        compareAtMinor: 240000,
        imageUrl: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=800&q=80',
        sku: 'KURTI-SILK-004',
      },

      // Men's Apparel
      {
        slug: 'mens-premium-cotton-embroidered-panjabi-navy',
        titleEn: "Men's Premium Cotton Embroidered Panjabi - Navy",
        titleBn: 'পুরুষদের প্রিমিয়াম কটন এমব্রয়ডারি পাঞ্জাবি - নেভি ব্লু',
        descEn: 'Crafted from 100% fine Egyptian cotton with intricate tonal embroidery along the placket and collar.',
        descBn: '১০০% মিশরীয় ফাইন কম্বড সুতির তৈরি পাঞ্জাবি। কলার ও বুকে রাজকীয় সুতোর সূক্ষ্ম এমব্রয়ডারি কাজ।',
        categorySlug: 'mens-panjabi',
        priceMinor: 245000, // 2,450 BDT
        compareAtMinor: 320000,
        imageUrl: 'https://images.unsplash.com/photo-1602810318383-e386cc2a3ccf?auto=format&fit=crop&w=800&q=80',
        sku: 'PANJABI-NAVY-001',
      },
      {
        slug: 'jacquard-kabli-panjabi-set-black',
        titleEn: 'Luxury Jacquard Weave Kabli Panjabi Set - Jet Black',
        titleBn: 'লাক্সারি জাকোয়ার্ড উইভ কাবলি পাঞ্জাবি সেট - জেট ব্ল্যাক',
        descEn: 'Traditional royal Kabli silhouette with matching pajama in textured premium jacquard fabric.',
        descBn: 'অভিজাত জেট ব্ল্যাক জাকোয়ার্ড কাপড়ের তৈরি রাজকীয় কাবলি সেট। সাথে রয়েছে ম্যাচিং পায়জামা।',
        categorySlug: 'mens-panjabi',
        priceMinor: 345000, // 3,450 BDT
        compareAtMinor: 420000,
        imageUrl: 'https://images.unsplash.com/photo-1507679799987-c73779587ccf?auto=format&fit=crop&w=800&q=80',
        sku: 'KABLI-BLACK-002',
      },
      {
        slug: 'mens-classic-pique-polo-olive',
        titleEn: "Men's Classic Pique Cotton Polo Shirt - Olive Green",
        titleBn: 'পুরুষদের ক্লাসিক পিক কটন পোলো শার্ট - অলিভ গ্রিন',
        descEn: 'Heavyweight 220 GSM breathable combed cotton pique with mother-of-pearl buttons.',
        descBn: '২২০ জিএসএম প্রিমিয়াম পিক কটন। ক্যাজুয়াল ওয়্যার ও দৈনন্দিন আউটিংয়ের জন্য সেরা আরামদায়ক পোলো।',
        categorySlug: 'polo-casual-shirts',
        priceMinor: 95000, // 950 BDT
        compareAtMinor: 135000,
        imageUrl: 'https://images.unsplash.com/photo-1581655353564-df123a1eb820?auto=format&fit=crop&w=800&q=80',
        sku: 'POLO-OLIVE-003',
      },
      {
        slug: 'mens-giza-cotton-formal-shirt-white',
        titleEn: "Men's 100% Giza Cotton Executive Formal Shirt - Crisp White",
        titleBn: 'পুরুষদের ১০০% গিজা কটন এক্সিকিউটিভ ফর্মাল শার্ট - ক্রিস্প হোয়াইট',
        descEn: 'Superfine 120/2 yarn count Italian cut executive formal shirt. Wrinkle-resistant finish.',
        descBn: '১২০ কাউন্টের আসল গিজা কটন। এক্সিকিউটিভ লুক ও সহজে কুঁচকে না যাওয়ার স্পেশাল ফিনিশিং।',
        categorySlug: 'polo-casual-shirts',
        priceMinor: 195000, // 1,950 BDT
        compareAtMinor: 260000,
        imageUrl: 'https://images.unsplash.com/photo-1596755094514-f87e34085b2c?auto=format&fit=crop&w=800&q=80',
        sku: 'SHIRT-WHITE-004',
      },

      // Kids Apparel
      {
        slug: 'boys-festive-silk-panjabi-set-maroon',
        titleEn: "Boys' Festive Handloom Silk Panjabi Set - Royal Maroon",
        titleBn: 'ছেলেদের উৎসব স্পেশাল সিল্ক পাঞ্জাবি সেট - রয়েল মেরুন',
        descEn: 'Festive soft silk panjabi with gentle cotton lining and golden motif work.',
        descBn: 'বাচ্চাদের আরামের কথা মাথায় রেখে তৈরি নরম কটন লাইনিংযুক্ত স্পেশাল উৎসব পাঞ্জাবি সেট।',
        categorySlug: 'boys-panjabi-sets',
        priceMinor: 145000, // 1,450 BDT
        compareAtMinor: 195000,
        imageUrl: 'https://images.unsplash.com/photo-1519238263530-99bdd11df2ea?auto=format&fit=crop&w=800&q=80',
        sku: 'BOYS-PANJABI-001',
      },
      {
        slug: 'girls-festive-floral-princess-frock-peach',
        titleEn: "Girls' Festive Floral Princess Frock - Soft Peach",
        titleBn: 'মেয়েদের গর্জিয়াস ফ্লোরাল প্রিন্সেস ফ্রক - সফট পিচ',
        descEn: 'Multilayer soft tulle with sequin bodice and breathable organic inner lining.',
        descBn: 'কোমল টিউল কাপড়ে তৈরি রাজকীয় প্রিন্সেস ফ্রক। ভেতরে রয়েছে ১০০% সুতির আরামদায়ক লাইনিং।',
        categorySlug: 'girls-festive-frocks',
        priceMinor: 145000,
        compareAtMinor: 185000,
        imageUrl: 'https://images.unsplash.com/photo-1622290291468-a28f7a7dc6a8?auto=format&fit=crop&w=800&q=80',
        sku: 'GIRLS-FROCK-002',
      },

      // Bags & Leather Goods
      {
        slug: 'leather-laptop-backpack-vintage-brown',
        titleEn: 'Genuine Leather Laptop Backpack - Vintage Brown',
        titleBn: 'খাঁটি লেদার ল্যাপটপ ব্যাকপ্যাক - ভিন্টেজ ব্রাউন',
        descEn: 'Handcrafted full-grain cowhide leather with padded 15.6" laptop compartment and antique brass zippers.',
        descBn: 'আসল গরুর চামড়ায় তৈরি প্রিমিয়াম ব্যাকপ্যাক। ১৫.৬ ইঞ্চি ল্যাপটপ চেম্বার এবং দীর্ঘস্থায়ী ব্রাস জিপার।',
        categorySlug: 'leather-backpacks',
        priceMinor: 485000, // 4,850 BDT
        compareAtMinor: 620000,
        imageUrl: 'https://images.unsplash.com/photo-1553062407-98eeb64c6a62?auto=format&fit=crop&w=800&q=80',
        sku: 'BAG-BACKPACK-001',
      },
      {
        slug: 'womens-quilted-shoulder-handbag-beige',
        titleEn: "Women's Quilted Shoulder Handbag - Beige Cream",
        titleBn: 'মহিলাদের প্রিমিয়াম শোল্ডার হ্যান্ডব্যাগ - বেইজ ক্রিম',
        descEn: 'Elegant diamond quilted vegan leather handbag with dual gold-tone chain straps.',
        descBn: 'আকর্ষণীয় ডায়মন্ড কুইল্টেড ডিজাইন ও গোল্ডেন চেইন স্ট্র্যাপ। অফিস ও পার্টিতে ব্যবহারের জন্য মানানসই।',
        categorySlug: 'womens-handbags',
        priceMinor: 245000,
        compareAtMinor: 310000,
        imageUrl: 'https://images.unsplash.com/photo-1584917865442-de89df76afd3?auto=format&fit=crop&w=800&q=80',
        sku: 'BAG-HANDBAG-002',
      },
      {
        slug: 'executive-rfid-leather-wallet-black',
        titleEn: 'Executive RFID-Blocking Slim Leather Wallet',
        titleBn: 'এক্সিকিউটিভ আরএফআইডি-ব্লকিং স্লিম লেদার ওয়ালেট',
        descEn: 'Top-grain Nappa leather bifold with built-in RFID shielding and 8 card slots.',
        descBn: '১০০% নাপ্পা লেদার। আধুনিক আরএফআইডি সিকিউরিটি ও ৮টি কার্ড স্লটের কম্প্যাক্ট মানিব্যাগ।',
        categorySlug: 'mens-wallets',
        priceMinor: 95000, // 950 BDT
        compareAtMinor: 140000,
        imageUrl: 'https://images.unsplash.com/photo-1627123424574-724758594e93?auto=format&fit=crop&w=800&q=80',
        sku: 'WALLET-SLIM-003',
      },
      {
        slug: 'full-grain-leather-weekend-travel-duffle',
        titleEn: 'Full-Grain Genuine Leather Weekend Travel Duffle - Vintage Tan',
        titleBn: 'ফুল-গ্রেইন জেনুইন লেদার ট্রাভেল ডাফেল - ভিন্টেজ ট্যান',
        descEn: 'Spacious 45L carry-on weekender duffle bag with reinforced leather handles and luggage tag.',
        descBn: 'দীর্ঘ ভ্রমণের জন্য আসল ট্যান লেদারের ৪৫ লিটার ট্রাভেল ডাফেল ব্যাগ। ওয়াটার-রেজিস্ট্যান্ট লাইনিং।',
        categorySlug: 'travel-duffles',
        priceMinor: 685000, // 6,850 BDT
        compareAtMinor: 890000,
        imageUrl: 'https://images.unsplash.com/photo-1548036328-c9fa89d128fa?auto=format&fit=crop&w=800&q=80',
        sku: 'DUFFLE-TAN-004',
      },

      // Jewellery & Imitation Gold
      {
        slug: 'bridal-matte-gold-choker-set',
        titleEn: '22K Matte Gold Plated Bridal Choker & Jhumka Set',
        titleBn: '২২ ক্যারেট ম্যাট গোল্ড প্লেটেড ব্রাইডাল চোকার ও ঝুমকা সেট',
        descEn: 'Traditional bridal choker with ruby-green micro stones and matching chandelier jhumka earrings.',
        descBn: 'আসল সোনার মতো অ্যান্টিক ম্যাট ফিনিশিং। রুবি ও পান্না পাথরের নিখুঁত সেটিং ও গর্জিয়াস ঝুমকা।',
        categorySlug: 'gold-plated-necklaces',
        priceMinor: 285000, // 2,850 BDT
        compareAtMinor: 380000,
        imageUrl: 'https://images.unsplash.com/photo-1535632066927-ab7c9ab60908?auto=format&fit=crop&w=800&q=80',
        sku: 'JEWEL-CHOKER-001',
      },
      {
        slug: 'traditional-mayur-peacock-jhumka',
        titleEn: 'Traditional Mayur Peacock Jhumka Earrings',
        titleBn: 'ঐতিহ্যবাহী ময়ূর নকশা ঝুমকা দুল',
        descEn: 'Handcrafted copper alloy with 24K micron gold polish and pearl drop tassels.',
        descBn: 'ঐতিহ্যবাহী ময়ূর নকশা ও মুক্তার লহর। খাঁটি ২৪ ক্যারেট মাইক্রন গোল্ড পলিশের দীর্ঘস্থায়ী গ্যারান্টি।',
        categorySlug: 'earrings-jhumkas',
        priceMinor: 125000, // 1,250 BDT
        compareAtMinor: 165000,
        imageUrl: 'https://images.unsplash.com/photo-1630019852942-f89202989a59?auto=format&fit=crop&w=800&q=80',
        sku: 'JEWEL-JHUMKA-002',
      },
      {
        slug: 'floral-embossed-bala-bangles-pair',
        titleEn: 'Royal Floral Embossed Gold Plated Bala Bangles (Pair)',
        titleBn: 'রয়েল ফ্লোরাল এমবসড গোল্ড প্লেটেড বালা (জোড়া)',
        descEn: 'Pair of traditional openable lock bala bangles with 1-year color durability warranty.',
        descBn: '১ বছরের কালার গ্যারান্টিসহ ঐতিহ্যবাহী মুখওয়ালা বালা জোড়া। প্রতিদিন ও উৎসবে পরার উপযুক্ত।',
        categorySlug: 'bangles-bracelets',
        priceMinor: 185000, // 1,850 BDT
        compareAtMinor: 240000,
        imageUrl: 'https://images.unsplash.com/photo-1611591475155-426c04a29c61?auto=format&fit=crop&w=800&q=80',
        sku: 'JEWEL-BALA-003',
      },

      // Baby Products
      {
        slug: 'organic-cotton-baby-romper-3pack',
        titleEn: 'Newborn 100% Organic Cotton Romper 3-Pack',
        titleBn: 'নবজাতকের ১০০% অর্গানিক কটন রম্পার ৩-প্যাক',
        descEn: 'GOTS certified non-toxic organic cotton rompers with nickel-free snap buttons for sensitive baby skin.',
        descBn: 'নবজাতকের সংবেদনশীল ত্বকের জন্য ১০০% অর্গানিক সুতির রম্পার ৩টি প্যাক। নিকেল-মুক্ত স্ন্যাপ বাটন।',
        categorySlug: 'baby-rompers-bodysuits',
        priceMinor: 125000, // 1,250 BDT
        compareAtMinor: 165000,
        imageUrl: 'https://images.unsplash.com/photo-1522771930-78848d9293e8?auto=format&fit=crop&w=800&q=80',
        sku: 'BABY-ROMPER-001',
      },
      {
        slug: 'bpa-free-baby-feeding-set-mint',
        titleEn: 'BPA-Free Food Grade Baby Feeding Set - Mint',
        titleBn: 'বিপিএ-মুক্ত ফুড গ্রেড বেবি ফিডিং সেট - মিন্ট',
        descEn: 'Suction bowl, soft silicone spoon, divider plate, and waterproof adjustable bib.',
        descBn: '১০০% ফুড গ্রেড সিলিকন। বাচ্চার খাবার পড়ার ঝামেলামুক্ত সাকশন বাটি, নরম চামচ ও বিব সেট।',
        categorySlug: 'baby-feeding-essentials',
        priceMinor: 145000, // 1,450 BDT
        compareAtMinor: 195000,
        imageUrl: 'https://images.unsplash.com/photo-1584820927498-cfe5211fd8bf?auto=format&fit=crop&w=800&q=80',
        sku: 'BABY-FEEDING-002',
      },
      {
        slug: 'soft-muslin-swaddle-blanket-2pack',
        titleEn: 'Ultra-Soft Muslin Swaddle Blanket 2-Pack - Pastel Animals',
        titleBn: 'আল্ট্রা-সফট মসলিন বেবি সোয়াডল ব্ল্যাঙ্কেট ২-প্যাক',
        descEn: 'Breathable 4-layer pure muslin cotton swaddles that get softer with every wash.',
        descBn: '৪ স্তরের নরম খাঁটি মসলিন সুতির বেবি সোয়াডল চাদর। প্রতি ধোয়ার পর আরও নরম ও কোমল হয়।',
        categorySlug: 'baby-bedding-swaddles',
        priceMinor: 95000, // 950 BDT
        compareAtMinor: 135000,
        imageUrl: 'https://images.unsplash.com/photo-1515488042361-ee00e0ddd4e4?auto=format&fit=crop&w=800&q=80',
        sku: 'BABY-SWADDLE-003',
      },
    ];

    for (const p of productsData) {
      const categoryId = categoryMap.get(p.categorySlug) || categoryMap.get('clothing');

      // Create media asset
      const mediaRes = await client.query(`
        INSERT INTO media_assets (
          purpose, image_url, thumbnail_url, mime_type, byte_size, width, height, status, validated_at, updated_at
        ) VALUES (
          'product', $1, NULL, 'image/jpeg', 50000, 800, 800, 'ready', NOW(), NOW()
        ) RETURNING id;
      `, [p.imageUrl]);
      const assetId = mediaRes.rows[0].id;

      // Create product
      const productRes = await client.query(`
        INSERT INTO products (
          primary_category_id, status, base_cost_minor, specifications, revision, published_at, updated_at
        ) VALUES (
          $1, 'published', $2, '{}'::jsonb, 1, NOW(), NOW()
        ) RETURNING id;
      `, [categoryId, Math.floor(p.priceMinor * 0.6)]); // base cost ~60% of retail
      const productId = productRes.rows[0].id;

      // Product translations (en)
      await client.query(`
        INSERT INTO product_translations (
          product_id, locale, title, slug, description, updated_at
        ) VALUES (
          $1, 'en', $2, $3, $4, NOW()
        );
      `, [productId, p.titleEn, p.slug, p.descEn]);

      // Product translations (bn)
      await client.query(`
        INSERT INTO product_translations (
          product_id, locale, title, slug, description, updated_at
        ) VALUES (
          $1, 'bn', $2, $3, $4, NOW()
        );
      `, [productId, p.titleBn, `${p.slug}-bn`, p.descBn]);

      // Product variant
      const variantRes = await client.query(`
        INSERT INTO variants (
          product_id, sku, option_signature, price_minor, compare_at_minor, low_stock_threshold, status, revision, updated_at
        ) VALUES (
          $1, $2, 'standard', $3, $4, 5, 'active', 1, NOW()
        ) RETURNING id;
      `, [productId, p.sku, p.priceMinor, p.compareAtMinor]);
      const variantId = variantRes.rows[0].id;

      // Inventory balance
      await client.query(`
        INSERT INTO inventory_balances (
          variant_id, sellable_on_hand, reserved_quantity, quarantine_quantity, damaged_quantity, weighted_average_cost, revision, updated_at
        ) VALUES (
          $1, 50, 0, 0, 0, $2, 1, NOW()
        );
      `, [variantId, Math.floor(p.priceMinor * 0.6) / 100]);

      // Product media association
      await client.query(`
        INSERT INTO product_media (
          product_id, variant_id, asset_id, alt_i18n, sort_order, is_primary
        ) VALUES (
          $1, $2, $3, $4, 1, true
        );
      `, [productId, variantId, assetId, JSON.stringify({ en: p.titleEn, bn: p.titleBn })]);

      // Link to primary category
      await client.query(`
        INSERT INTO product_categories (
          product_id, category_id
        ) VALUES ($1, $2)
        ON CONFLICT DO NOTHING;
      `, [productId, categoryId]);
    }

    console.log(`Successfully seeded ${productsData.length} published products with variants and inventory.`);
    console.log('\n--- Master Database Seeding Completed Successfully! ---');
  } finally {
    client.release();
    await db.onApplicationShutdown();
  }
}

seed().catch((err) => {
  console.error('\nSeeding failed with error:', err);
  process.exit(1);
});

