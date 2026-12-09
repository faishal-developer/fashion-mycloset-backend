// migrate-category-hierarchy.mjs
import pg from 'pg';
const { Client } = pg;

const connectionString =
  process.env.DATABASE_URL ||
  'postgresql://neondb_owner:npg_kPmagpRIje29@ep-silent-recipe-b59e3jwg-pooler.c-7.us-east-2.aws.neon.tech/neondb?sslmode=require';

async function run() {
  console.log('Connecting to Neon DB...');
  const client = new Client({ connectionString });
  await client.connect();

  try {
    await client.query('BEGIN');

    // 1. Seed Brands
    console.log('Seeding authentic brands...');
    const brandsData = [
      { name: 'ClothMart Signature', slug: 'clothmart-signature' },
      { name: 'Aarong Heritage', slug: 'aarong-heritage' },
      { name: 'Apex Urban', slug: 'apex-urban' },
      { name: 'Kolkata Jewellers', slug: 'kolkata-jewellers' },
    ];
    const brandMap = new Map();
    for (const b of brandsData) {
      const res = await client.query(
        `INSERT INTO brands (name, slug, status, updated_at)
         VALUES ($1, $2, 'active', NOW())
         ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name, status = 'active', updated_at = NOW()
         RETURNING id, slug;`,
        [b.name, b.slug],
      );
      brandMap.set(b.slug, res.rows[0].id);
    }
    console.log(`Seeded ${brandMap.size} brands.`);

    // 2. Fetch Roots
    const rootRes = await client.query(
      `SELECT id, root_key, slug FROM categories WHERE parent_id IS NULL;`,
    );
    const categoryMap = new Map();
    for (const r of rootRes.rows) {
      categoryMap.set(r.slug, r.id);
      if (r.root_key) categoryMap.set(r.root_key, r.id);
    }

    // 3. Seed Level 2 Subcategories
    console.log('Seeding Level 2 subcategories...');
    const level2Subcategories = [
      // Under Clothing
      {
        parent: 'clothing',
        slug: 'sarees',
        name: { en: 'Sarees', bn: 'শাড়ি' },
        description: { en: 'Handloom Jamdani, pure Katan silk, and designer sarees for festive celebrations.', bn: 'ঐতিহ্যবাহী জামদানি, খাঁটি কাতান সিল্ক ও আধুনিক পার্টি শাড়ির এক্সক্লুসিভ কালেকশন।' },
        sortOrder: 1,
      },
      {
        parent: 'clothing',
        slug: 'salwar-kameez-kurtis',
        name: { en: 'Three-Piece & Kurtis', bn: 'থ্রি-পিস ও কুর্তি' },
        description: { en: 'Designer three-piece sets, cotton salwar kameez, and trendy tunics.', bn: 'আকর্ষণীয় এমব্রয়ডারি থ্রি-পিস, সুতি সালোয়ার কামিজ ও আধুনিক ডিজাইনার কুর্তি।' },
        sortOrder: 2,
      },
      {
        parent: 'clothing',
        slug: 'mens-wear',
        name: { en: "Men's Collection", bn: 'পুরুষদের কালেকশন' },
        description: { en: "Traditional Eid Panjabi, executive formal shirts, and casual polo t-shirts.", bn: 'ঈদ উৎসবের প্রিমিয়াম পাঞ্জাবি, এক্সিকিউটিভ ফরমাল শার্ট ও ক্যাজুয়াল পোলো টি-শার্ট।' },
        sortOrder: 3,
      },
      {
        parent: 'clothing',
        slug: 'kids-clothing',
        name: { en: 'Kids & Teens', bn: 'বাচ্চা ও কিশোরদের পোশাক' },
        description: { en: "Comfortable cotton festive sets for boys and elegant party frocks for girls.", bn: 'শিশুদের আরামদায়ক উৎসবের পোশাক, ছেলেদের পাঞ্জাবি ও মেয়েদের রঙিন পার্টি ফ্রক।' },
        sortOrder: 4,
      },

      // Under Bags
      {
        parent: 'bags',
        slug: 'womens-bags',
        name: { en: "Women's Bags", bn: 'নারীদের হ্যান্ডব্যাগ ও পার্স' },
        description: { en: 'Chic shoulder handbags, spacious totes, and elegant evening party clutches.', bn: 'স্টাইলিশ শোল্ডার হ্যান্ডব্যাগ, বড় টোট ব্যাগ এবং গর্জিয়াস ইভনিং ক্লাচ।' },
        sortOrder: 1,
      },
      {
        parent: 'bags',
        slug: 'backpacks-travel',
        name: { en: 'Backpacks & Travel', bn: 'ব্যাকপ্যাক ও ট্রাভেল' },
        description: { en: 'Durable genuine leather backpacks and heavy-duty weekend travel duffles.', bn: '১০০% খাঁটি লেদারের ল্যাপটপ ব্যাকপ্যাক ও ভ্রমণোপযোগী দীর্ঘস্থায়ী ডাফেল ব্যাগ।' },
        sortOrder: 2,
      },
      {
        parent: 'bags',
        slug: 'mens-wallets-accessories',
        name: { en: "Executive Wallets", bn: 'এক্সিকিউটিভ মানিব্যাগ' },
        description: { en: 'RFID-protected slim genuine leather bifold wallets and executive accessories.', bn: 'আধুনিক আরএফআইডি সিকিউরিটি ও প্রিমিয়াম নাপ্পা লেদারের তৈরি কমপ্যাক্ট মানিব্যাগ।' },
        sortOrder: 3,
      },

      // Under Baby Products
      {
        parent: 'baby-products',
        slug: 'baby-apparel',
        name: { en: 'Baby Clothing', bn: 'নবজাতকের পোশাক' },
        description: { en: '100% organic cotton rompers, bodysuits, and soft newborn sleepwear.', bn: 'নবজাতকের জন্য ১০০% নরম অর্গানিক সুতি রম্পার, বডিস্যুট ও কমফোর্ট স্লিপওয়্যার।' },
        sortOrder: 1,
      },
      {
        parent: 'baby-products',
        slug: 'baby-care',
        name: { en: 'Baby Care & Feeding', bn: 'শিশুর যত্ন ও ফিডিং' },
        description: { en: 'BPA-free silicone feeding bowls, gentle spoons, and hypoallergenic care items.', bn: 'সম্পূর্ণ নিরাপদ বিপিএ-মুক্ত সিলিকন ফিডিং সেট ও শিশুর যত্ন সামগ্রী।' },
        sortOrder: 2,
      },
      {
        parent: 'baby-products',
        slug: 'baby-bedding-gear',
        name: { en: 'Bedding & Swaddles', bn: 'সোয়াডল ও বেডিং' },
        description: { en: 'Ultra-soft 4-layer breathable muslin swaddles and cozy sleeping gear.', bn: 'শ্বাস-প্রশ্বাসযোগ্য ৪ স্তরের নরম সুতি মসলিন সোয়াডল ও বেবি স্লিপিং ব্যাগ।' },
        sortOrder: 3,
      },

      // Under Jewellery
      {
        parent: 'jewellery-imitation-gold',
        slug: 'bridal-heritage-jewellery',
        name: { en: 'Bridal & Heritage Jewellery', bn: 'ব্রাইডাল জুয়েলারি' },
        description: { en: '22K matte gold plated bridal choker sets, peacock jhumkas, and royal bala bangles.', bn: 'ঐতিহ্যবাহী ব্রাইডাল চোখার নেকলেস, ময়ূর ঝুমকা ও মুখওয়ালা বালা জোড়া।' },
        sortOrder: 1,
      },
      {
        parent: 'jewellery-imitation-gold',
        slug: 'fashion-jewellery',
        name: { en: 'Fashion & Daily Jewellery', bn: 'ফ্যাশন জুয়েলারি' },
        description: { en: 'Contemporary anklets, daily wear earrings, and sleek imitation bangles.', bn: 'দৈনন্দিন ব্যবহারের মানানসই নূপুর, পায়েল ও আধুনিক ডিজাইনের গহনা।' },
        sortOrder: 2,
      },
    ];

    for (const sub of level2Subcategories) {
      const parentId = categoryMap.get(sub.parent);
      if (!parentId) {
        throw new Error(`Parent category "${sub.parent}" not found!`);
      }
      const res = await client.query(
        `INSERT INTO categories (
          parent_id, root_key, slug, name_i18n, description_i18n, seo_i18n, sort_order, status, revision, updated_at
        ) VALUES (
          $1, NULL, $2, $3, $4, '{}'::jsonb, $5, 'active', 1, NOW()
        ) ON CONFLICT (slug) DO UPDATE
        SET parent_id = EXCLUDED.parent_id,
            name_i18n = EXCLUDED.name_i18n,
            description_i18n = EXCLUDED.description_i18n,
            sort_order = EXCLUDED.sort_order,
            status = 'active',
            updated_at = NOW()
        RETURNING id, slug;`,
        [
          parentId,
          sub.slug,
          JSON.stringify(sub.name),
          JSON.stringify(sub.description),
          sub.sortOrder,
        ],
      );
      categoryMap.set(sub.slug, res.rows[0].id);
    }
    console.log('Seeded Level 2 subcategories.');

    // 4. Seed/Update Level 3 Sub-subcategories (reparenting to Level 2)
    console.log('Seeding Level 3 sub-subcategories...');
    const level3Subcategories = [
      // Under sarees
      { parent: 'sarees', slug: 'jamdani-sarees', name: { en: 'Jamdani Sarees', bn: 'জামদানি শাড়ি' }, sortOrder: 1 },
      { parent: 'sarees', slug: 'katan-sarees', name: { en: 'Katan Silk Sarees', bn: 'কাতান সিল্ক শাড়ি' }, sortOrder: 2 },
      { parent: 'sarees', slug: 'silk-sarees', name: { en: 'Pure Silk & Georgette', bn: 'সিল্ক ও জর্জেট শাড়ি' }, sortOrder: 3 },

      // Under salwar-kameez-kurtis
      { parent: 'salwar-kameez-kurtis', slug: 'three-piece-sets', name: { en: 'Three-Piece Sets', bn: 'থ্রি-পিস সেট' }, sortOrder: 1 },
      { parent: 'salwar-kameez-kurtis', slug: 'kurtis-tunics', name: { en: 'Kurtis & Tunics', bn: 'কুর্তি ও টিউনিক' }, sortOrder: 2 },

      // Under mens-wear
      { parent: 'mens-wear', slug: 'mens-panjabi', name: { en: "Men's Panjabi", bn: 'পুরুষদের পাঞ্জাবি' }, sortOrder: 1 },
      { parent: 'mens-wear', slug: 'polo-casual-shirts', name: { en: 'Polo & Casual Shirts', bn: 'পোলো ও ক্যাজুয়াল শার্ট' }, sortOrder: 2 },
      { parent: 'mens-wear', slug: 'formal-shirts', name: { en: 'Formal Shirts', bn: 'ফরমাল শার্ট' }, sortOrder: 3 },
      { parent: 'mens-wear', slug: 'mens-t-shirts', name: { en: 'T-Shirts & Polos', bn: 'টি-শার্ট ও পোলো' }, sortOrder: 4 },

      // Under kids-clothing
      { parent: 'kids-clothing', slug: 'boys-panjabi-sets', name: { en: "Boys' Panjabi Sets", bn: 'ছেলেদের পাঞ্জাবি সেট' }, sortOrder: 1 },
      { parent: 'kids-clothing', slug: 'girls-festive-frocks', name: { en: "Girls' Festive Frocks", bn: 'মেয়েদের ফ্রক' }, sortOrder: 2 },

      // Under womens-bags
      { parent: 'womens-bags', slug: 'womens-handbags', name: { en: "Handbags & Totes", bn: 'হ্যান্ডব্যাগ ও টোট' }, sortOrder: 1 },
      { parent: 'womens-bags', slug: 'party-clutches', name: { en: 'Party Clutches', bn: 'পার্টি ক্লাচ' }, sortOrder: 2 },

      // Under backpacks-travel
      { parent: 'backpacks-travel', slug: 'leather-backpacks', name: { en: 'Leather Backpacks', bn: 'লেদার ব্যাকপ্যাক' }, sortOrder: 1 },
      { parent: 'backpacks-travel', slug: 'travel-duffles', name: { en: 'Travel Duffle Bags', bn: 'ট্রাভেল ডাফেল ব্যাগ' }, sortOrder: 2 },

      // Under mens-wallets-accessories
      { parent: 'mens-wallets-accessories', slug: 'mens-wallets', name: { en: 'Genuine Leather Wallets', bn: 'আসল লেদার ওয়ালেট' }, sortOrder: 1 },

      // Under baby-apparel
      { parent: 'baby-apparel', slug: 'baby-rompers-bodysuits', name: { en: 'Rompers & Bodysuits', bn: 'বেবি রম্পার ও বডিস্যুট' }, sortOrder: 1 },

      // Under baby-care
      { parent: 'baby-care', slug: 'baby-feeding-essentials', name: { en: 'Feeding Essentials', bn: 'বেবি ফিডিং সামগ্রী' }, sortOrder: 1 },

      // Under baby-bedding-gear
      { parent: 'baby-bedding-gear', slug: 'baby-bedding-swaddles', name: { en: 'Swaddles & Sleeping Bags', bn: 'সোয়াডল ও স্লিপিং ব্যাগ' }, sortOrder: 1 },

      // Under bridal-heritage-jewellery
      { parent: 'bridal-heritage-jewellery', slug: 'gold-plated-necklaces', name: { en: 'Gold Plated Necklaces', bn: 'গোল্ড প্লেটেড নেকলেস' }, sortOrder: 1 },
      { parent: 'bridal-heritage-jewellery', slug: 'earrings-jhumkas', name: { en: 'Earrings & Jhumkas', bn: 'কানের দুল ও ঝুমকা' }, sortOrder: 2 },
      { parent: 'bridal-heritage-jewellery', slug: 'bangles-bracelets', name: { en: 'Bangles & Bala', bn: 'চুড়ি ও বালা' }, sortOrder: 3 },

      // Under fashion-jewellery
      { parent: 'fashion-jewellery', slug: 'anklets-payal', name: { en: 'Anklets & Payal', bn: 'নূপুর ও পায়েল' }, sortOrder: 1 },
    ];

    for (const sub of level3Subcategories) {
      const parentId = categoryMap.get(sub.parent);
      if (!parentId) {
        throw new Error(`Parent category "${sub.parent}" not found!`);
      }
      const res = await client.query(
        `INSERT INTO categories (
          parent_id, root_key, slug, name_i18n, description_i18n, seo_i18n, sort_order, status, revision, updated_at
        ) VALUES (
          $1, NULL, $2, $3, '{}'::jsonb, '{}'::jsonb, $4, 'active', 1, NOW()
        ) ON CONFLICT (slug) DO UPDATE
        SET parent_id = EXCLUDED.parent_id,
            name_i18n = EXCLUDED.name_i18n,
            sort_order = EXCLUDED.sort_order,
            status = 'active',
            updated_at = NOW()
        RETURNING id, slug;`,
        [parentId, sub.slug, JSON.stringify(sub.name), sub.sortOrder],
      );
      categoryMap.set(sub.slug, res.rows[0].id);
    }
    console.log('Seeded Level 3 sub-subcategories.');

    // 5. Update Products with Brand Associations
    console.log('Updating products with brand associations...');
    const brandAssignments = [
      { slugPrefix: 'dhakai-jamdani', brandSlug: 'aarong-heritage' },
      { slugPrefix: 'royal-katan', brandSlug: 'aarong-heritage' },
      { slugPrefix: 'organza', brandSlug: 'clothmart-signature' },
      { slugPrefix: 'semi-pure', brandSlug: 'clothmart-signature' },
      { slugPrefix: 'jacquard-kabli', brandSlug: 'clothmart-signature' },
      { slugPrefix: 'mens-premium', brandSlug: 'clothmart-signature' },
      { slugPrefix: 'mens-classic-pique', brandSlug: 'clothmart-signature' },
      { slugPrefix: 'mens-giza', brandSlug: 'clothmart-signature' },
      { slugPrefix: 'boys-festive', brandSlug: 'clothmart-signature' },
      { slugPrefix: 'girls-festive', brandSlug: 'clothmart-signature' },
      { slugPrefix: 'leather-laptop', brandSlug: 'apex-urban' },
      { slugPrefix: 'womens-quilted', brandSlug: 'apex-urban' },
      { slugPrefix: 'executive-rfid', brandSlug: 'apex-urban' },
      { slugPrefix: 'full-grain-leather', brandSlug: 'apex-urban' },
      { slugPrefix: 'bridal-matte', brandSlug: 'kolkata-jewellers' },
      { slugPrefix: 'traditional-mayur', brandSlug: 'kolkata-jewellers' },
      { slugPrefix: 'floral-embossed', brandSlug: 'kolkata-jewellers' },
      { slugPrefix: 'antique-payal', brandSlug: 'kolkata-jewellers' },
      { slugPrefix: 'organic-cotton', brandSlug: 'clothmart-signature' },
      { slugPrefix: 'bpa-free', brandSlug: 'clothmart-signature' },
      { slugPrefix: 'soft-muslin', brandSlug: 'clothmart-signature' },
    ];

    for (const a of brandAssignments) {
      const brandId = brandMap.get(a.brandSlug);
      if (!brandId) continue;
      await client.query(
        `UPDATE products p
         SET brand_id = $1
         FROM product_translations pt
         WHERE pt.product_id = p.id AND pt.slug ILIKE $2;`,
        [brandId, `${a.slugPrefix}%`],
      );
    }

    // Default remaining products to ClothMart Signature
    const defaultBrandId = brandMap.get('clothmart-signature');
    await client.query(
      `UPDATE products SET brand_id = $1 WHERE brand_id IS NULL;`,
      [defaultBrandId],
    );
    console.log('Product brand associations updated.');

    await client.query('COMMIT');
    console.log('Successfully completed 3-level category hierarchy & brand migration!');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration failed:', err);
    throw err;
  } finally {
    await client.end();
  }
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});

