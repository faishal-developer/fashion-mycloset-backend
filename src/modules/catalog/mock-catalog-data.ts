import type { ProductCard, ProductDetail, ImageView, PublicVariant } from './product.dto.js';
import type { CategoryNode } from './category.dto.js';

export interface MockCategoryData {
  id: string;
  rootKey: string;
  slug: string;
  nameEn: string;
  nameBn: string;
  sortOrder: number;
  depth: number;
  hasChildren: boolean;
  parentId?: string | null;
  parentSlug?: string | null;
}

export const MOCK_ROOT_CATEGORIES: MockCategoryData[] = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    rootKey: 'clothing',
    slug: 'clothing',
    nameEn: 'Clothing',
    nameBn: 'পোশাক',
    sortOrder: 1,
    depth: 1,
    hasChildren: true,
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    rootKey: 'bags',
    slug: 'bags',
    nameEn: 'Bags',
    nameBn: 'ব্যাগ ও পার্স',
    sortOrder: 2,
    depth: 1,
    hasChildren: true,
  },
  {
    id: '00000000-0000-4000-8000-000000000003',
    rootKey: 'baby-products',
    slug: 'baby-products',
    nameEn: 'Baby Products',
    nameBn: 'বেবি প্রোডাক্টস',
    sortOrder: 3,
    depth: 1,
    hasChildren: true,
  },
  {
    id: '00000000-0000-4000-8000-000000000004',
    rootKey: 'jewellery-imitation-gold',
    slug: 'jewellery-imitation-gold',
    nameEn: 'Jewellery & Imitation Gold',
    nameBn: 'জুয়েলারি ও ইমিটেশন গোল্ড',
    sortOrder: 4,
    depth: 1,
    hasChildren: true,
  },
];

export const MOCK_SUB_CATEGORIES: Record<string, MockCategoryData[]> = {
  clothing: [
    {
      id: '00000000-0001-4000-8000-000000000001',
      rootKey: 'clothing',
      slug: 'mens-panjabi',
      nameEn: "Men's Panjabi",
      nameBn: 'পাঞ্জাবি কালেকশন',
      sortOrder: 1,
      depth: 2,
      hasChildren: false,
      parentSlug: 'clothing',
    },
    {
      id: '00000000-0001-4000-8000-000000000002',
      rootKey: 'clothing',
      slug: 'sarees',
      nameEn: 'Jamdani & Silk Sarees',
      nameBn: 'শাড়ি ও জামদানি',
      sortOrder: 2,
      depth: 2,
      hasChildren: false,
      parentSlug: 'clothing',
    },
    {
      id: '00000000-0001-4000-8000-000000000003',
      rootKey: 'clothing',
      slug: 'salwar-kameez',
      nameEn: 'Salwar Kameez & Kurtis',
      nameBn: 'সালোয়ার কামিজ ও কুর্তি',
      sortOrder: 3,
      depth: 2,
      hasChildren: false,
      parentSlug: 'clothing',
    },
    {
      id: '00000000-0001-4000-8000-000000000004',
      rootKey: 'clothing',
      slug: 'polo-shirts',
      nameEn: 'Polo & Casual Shirts',
      nameBn: 'পোলো ও ক্যাজুয়াল শার্ট',
      sortOrder: 4,
      depth: 2,
      hasChildren: false,
      parentSlug: 'clothing',
    },
  ],
  bags: [
    {
      id: '00000000-0002-4000-8000-000000000001',
      rootKey: 'bags',
      slug: 'leather-backpacks',
      nameEn: 'Leather Backpacks',
      nameBn: 'লেদার ব্যাকপ্যাক',
      sortOrder: 1,
      depth: 2,
      hasChildren: false,
      parentSlug: 'bags',
    },
    {
      id: '00000000-0002-4000-8000-000000000002',
      rootKey: 'bags',
      slug: 'handbags-totes',
      nameEn: 'Handbags & Totes',
      nameBn: 'লেডিস হ্যান্ডব্যাগ',
      sortOrder: 2,
      depth: 2,
      hasChildren: false,
      parentSlug: 'bags',
    },
    {
      id: '00000000-0002-4000-8000-000000000003',
      rootKey: 'bags',
      slug: 'office-laptop-bags',
      nameEn: 'Office & Laptop Bags',
      nameBn: 'ল্যাপটপ ও অফিস ব্যাগ',
      sortOrder: 3,
      depth: 2,
      hasChildren: false,
      parentSlug: 'bags',
    },
    {
      id: '00000000-0002-4000-8000-000000000004',
      rootKey: 'bags',
      slug: 'wallets',
      nameEn: 'Wallets & Card Holders',
      nameBn: 'মানিব্যাগ ও ক্লাচ',
      sortOrder: 4,
      depth: 2,
      hasChildren: false,
      parentSlug: 'bags',
    },
  ],
  'baby-products': [
    {
      id: '00000000-0003-4000-8000-000000000001',
      rootKey: 'baby-products',
      slug: 'baby-rompers',
      nameEn: 'Baby Rompers & Sets',
      nameBn: 'বেবি রম্পার ও সেট',
      sortOrder: 1,
      depth: 2,
      hasChildren: false,
      parentSlug: 'baby-products',
    },
    {
      id: '00000000-0003-4000-8000-000000000002',
      rootKey: 'baby-products',
      slug: 'baby-care-feeding',
      nameEn: 'Feeding & Care Essentials',
      nameBn: 'ফিডিং ও বেবি কেয়ার',
      sortOrder: 2,
      depth: 2,
      hasChildren: false,
      parentSlug: 'baby-products',
    },
    {
      id: '00000000-0003-4000-8000-000000000003',
      rootKey: 'baby-products',
      slug: 'toddler-dresses',
      nameEn: 'Toddler Party Dresses',
      nameBn: 'শিশুদের ফ্রক ও পোশাক',
      sortOrder: 3,
      depth: 2,
      hasChildren: false,
      parentSlug: 'baby-products',
    },
  ],
  'jewellery-imitation-gold': [
    {
      id: '00000000-0004-4000-8000-000000000001',
      rootKey: 'jewellery-imitation-gold',
      slug: 'gold-plated-necklaces',
      nameEn: '22K Gold Plated Necklaces',
      nameBn: 'গোল্ড প্লেটেড নেকলেস',
      sortOrder: 1,
      depth: 2,
      hasChildren: false,
      parentSlug: 'jewellery-imitation-gold',
    },
    {
      id: '00000000-0004-4000-8000-000000000002',
      rootKey: 'jewellery-imitation-gold',
      slug: 'bridal-jhumkas',
      nameEn: 'Bridal Jhumkas & Earrings',
      nameBn: 'ব্রাইডাল ঝুমকা ও কানের দুল',
      sortOrder: 2,
      depth: 2,
      hasChildren: false,
      parentSlug: 'jewellery-imitation-gold',
    },
    {
      id: '00000000-0004-4000-8000-000000000003',
      rootKey: 'jewellery-imitation-gold',
      slug: 'bangles-kadas',
      nameEn: 'Traditional Bangles & Churs',
      nameBn: 'ঐতিহ্যবাহী চুড়ি ও বালা',
      sortOrder: 3,
      depth: 2,
      hasChildren: false,
      parentSlug: 'jewellery-imitation-gold',
    },
    {
      id: '00000000-0004-4000-8000-000000000004',
      rootKey: 'jewellery-imitation-gold',
      slug: 'polki-chokers',
      nameEn: 'Antique Polki Chokers',
      nameBn: 'পোলকি চোখার সেট',
      sortOrder: 4,
      depth: 2,
      hasChildren: false,
      parentSlug: 'jewellery-imitation-gold',
    },
  ],
};

export interface MockProductDef {
  id: string;
  slug: string;
  rootCategorySlug: string;
  subCategorySlug: string;
  department?: 'women' | 'men' | 'kids' | 'bags' | 'baby' | 'jewellery';
  titleEn: string;
  titleBn: string;
  descEn: string;
  descBn: string;
  brandName: string;
  brandSlug: string;
  priceMinor: string;
  compareAtMinor: string | null;
  imageUrl: string;
  galleryUrls: string[];
  options: Array<{
    code: string;
    labelEn: string;
    labelBn: string;
    values: Array<{ code: string; labelEn: string; labelBn: string }>;
  }>;
  specifications: Record<string, string>;
  averageRating: number;
  reviewCount: number;
}

export const MOCK_PRODUCT_DEFINITIONS: MockProductDef[] = [
  // --- CLOTHING ---
  {
    id: '10000000-0000-4000-8000-000000000001',
    slug: 'mens-cotton-panjabi-royal-navy',
    rootCategorySlug: 'clothing',
    subCategorySlug: 'mens-panjabi',
    titleEn: "Men's Premium Cotton Embroidered Panjabi - Navy",
    titleBn: 'প্রিমিয়াম কটন এমব্রয়ডারি করা পাঞ্জাবি - নেভি ব্লু',
    descEn: 'Handcrafted from 100% fine combed cotton with intricate collar embroidery. Perfect for Eid, weddings, and formal festivities in Bangladesh.',
    descBn: '১০০% ফাইন কম্বড কটন দ্বারা তৈরি এবং আকর্ষণীয় কলার এমব্রয়ডারি সম্বলিত। ঈদ, বিয়ে কিংবা যেকোনো উৎসবের জন্য সেরা পছন্দ।',
    brandName: 'ClothMart Signature',
    brandSlug: 'clothmart-signature',
    priceMinor: '245000', // 2,450 BDT
    compareAtMinor: '295000', // 2,950 BDT
    imageUrl: 'https://images.unsplash.com/photo-1617137984095-74e4e5e3613f?q=80&w=800&auto=format&fit=crop',
    galleryUrls: [
      'https://images.unsplash.com/photo-1617137984095-74e4e5e3613f?q=80&w=800&auto=format&fit=crop',
      'https://images.unsplash.com/photo-1596755094514-f87e34085b2c?q=80&w=800&auto=format&fit=crop',
    ],
    options: [
      {
        code: 'size',
        labelEn: 'Size',
        labelBn: 'সাইজ',
        values: [
          { code: '40', labelEn: '40 (M)', labelBn: '৪০ (মিডিয়াম)' },
          { code: '42', labelEn: '42 (L)', labelBn: '৪২ (লার্জ)' },
          { code: '44', labelEn: '44 (XL)', labelBn: '৪৪ (এক্সট্রা লার্জ)' },
        ],
      },
      {
        code: 'color',
        labelEn: 'Color',
        labelBn: 'রং',
        values: [
          { code: 'navy', labelEn: 'Royal Navy', labelBn: 'রয়্যাল নেভি' },
          { code: 'white', labelEn: 'Pure White', labelBn: 'সাদা' },
        ],
      },
    ],
    specifications: {
      Fabric: '100% Combed Cotton',
      Cut: 'Slim Comfort Fit',
      WashCare: 'Gentle Hand Wash or Dry Clean',
      Origin: 'Dhaka, Bangladesh',
    },
    averageRating: 4.8,
    reviewCount: 42,
  },
  {
    id: '10000000-0000-4000-8000-000000000002',
    slug: 'dhakai-jamdani-saree-crimson-gold',
    rootCategorySlug: 'clothing',
    subCategorySlug: 'sarees',
    titleEn: 'Dhakai Jamdani Handloom Saree - Crimson & Zari',
    titleBn: 'ঢাকাই ঐতিহ্যবাহী জামদানি শাড়ি - লাল ও সোনালী জরি',
    descEn: 'Original handloom Dhakai Jamdani woven by skilled artisans in Narayanganj. Features traditional floral motifs with rich metallic gold zari work.',
    descBn: 'নারায়ণগঞ্জের ঐতিহ্যবাহী তাঁতিদের হাতে বোনা খাঁটি ঢাকাই জামদানি। চোখ জুড়ানো সূক্ষ্ম ফ্লোরাল ও জরি নকশায় অনন্য।',
    brandName: 'Aarong Heritage',
    brandSlug: 'aarong-heritage',
    priceMinor: '580000', // 5,800 BDT
    compareAtMinor: '680000', // 6,800 BDT
    imageUrl: 'https://images.unsplash.com/photo-1610030469983-98e550d6193c?q=80&w=800&auto=format&fit=crop',
    galleryUrls: [
      'https://images.unsplash.com/photo-1610030469983-98e550d6193c?q=80&w=800&auto=format&fit=crop',
    ],
    options: [
      {
        code: 'color',
        labelEn: 'Color',
        labelBn: 'রং',
        values: [
          { code: 'crimson', labelEn: 'Crimson Red', labelBn: 'গাঢ় লাল' },
          { code: 'emerald', labelEn: 'Emerald Green', labelBn: 'পান্না সবুজ' },
        ],
      },
    ],
    specifications: {
      Weave: 'Handloom 84 Count Cotton Silk',
      Length: '12 Hands (Includes Blouse Piece)',
      WashCare: 'Strictly Dry Wash',
      Origin: 'Rupganj, Narayanganj',
    },
    averageRating: 4.9,
    reviewCount: 58,
  },
  {
    id: '10000000-0000-4000-8000-000000000003',
    slug: 'womens-three-piece-salwar-kameez-lavender',
    rootCategorySlug: 'clothing',
    subCategorySlug: 'salwar-kameez',
    titleEn: "Women's Organza Embroidered 3-Piece - Pastel Lavender",
    titleBn: 'অরগাঞ্জা এমব্রয়ডারি থ্রি-পিস - ল্যাভেন্ডার',
    descEn: 'Elegant three-piece set featuring premium organza fabric, detailed cutwork neckline, soft crepe inner, and chiffon dupatta with pearl tassels.',
    descBn: 'অরগাঞ্জা ফ্যাব্রিকের প্রিমিয়াম থ্রি-পিস, কাটোয়ার্ক নেকলাইন এবং নরম শিফন ওড়না সহ সম্পূর্ণ পার্টি রেডি কালেকশন।',
    brandName: 'ClothMart Signature',
    brandSlug: 'clothmart-signature',
    priceMinor: '365000', // 3,650 BDT
    compareAtMinor: '420000',
    imageUrl: 'https://images.unsplash.com/photo-1583391733956-3750e0ff4e8b?q=80&w=800&auto=format&fit=crop',
    galleryUrls: [
      'https://images.unsplash.com/photo-1583391733956-3750e0ff4e8b?q=80&w=800&auto=format&fit=crop',
    ],
    options: [
      {
        code: 'size',
        labelEn: 'Size',
        labelBn: 'সাইজ',
        values: [
          { code: '38', labelEn: '38 (M)', labelBn: '৩৮ (এম)' },
          { code: '40', labelEn: '40 (L)', labelBn: '৪০ (এল)' },
          { code: '42', labelEn: '42 (XL)', labelBn: '৪২ (এক্সএল)' },
        ],
      },
    ],
    specifications: {
      Kameez: 'Premium Digital Print Organza',
      Dupatta: 'Soft Chiffon with Lace Border',
      Bottom: 'Pure Cotton Silk Pant',
      Origin: 'Bangladesh',
    },
    averageRating: 4.7,
    reviewCount: 19,
  },
  {
    id: '10000000-0000-4000-8000-000000000004',
    slug: 'mens-pique-cotton-polo-shirt',
    rootCategorySlug: 'clothing',
    subCategorySlug: 'polo-shirts',
    titleEn: "Men's Classic Pique Cotton Polo Shirt - Olive Green",
    titleBn: 'মেনস ক্লাসিক পিকে কটন পোলো শার্ট - অলিভ গ্রিন',
    descEn: 'Breathable 220 GSM pique cotton fabric with anti-pilling wash. Stylish ribbed collar and tailored sleeve cuffs for smart casual daily wear.',
    descBn: '২২০ জিএসএম প্রিমিয়াম পিকে কটন, আরামদায়ক ও নিখুঁত ফিটিং। দৈনন্দিন অফিস বা ক্যাজুয়াল ব্যবহারের জন্য মানানসই।',
    brandName: 'Apex Urban',
    brandSlug: 'apex-urban',
    priceMinor: '95000', // 950 BDT
    compareAtMinor: '120000',
    imageUrl: 'https://images.unsplash.com/photo-1581655353564-df123a1eb820?q=80&w=800&auto=format&fit=crop',
    galleryUrls: [
      'https://images.unsplash.com/photo-1581655353564-df123a1eb820?q=80&w=800&auto=format&fit=crop',
    ],
    options: [
      {
        code: 'size',
        labelEn: 'Size',
        labelBn: 'সাইজ',
        values: [
          { code: 'M', labelEn: 'M (Chest 38")', labelBn: 'মিডিয়াম (৩৮")' },
          { code: 'L', labelEn: 'L (Chest 40")', labelBn: 'লার্জ (৪০")' },
          { code: 'XL', labelEn: 'XL (Chest 42")', labelBn: 'এক্স এল (৪২")' },
        ],
      },
      {
        code: 'color',
        labelEn: 'Color',
        labelBn: 'রং',
        values: [
          { code: 'olive', labelEn: 'Olive Green', labelBn: 'অলিভ' },
          { code: 'black', labelEn: 'Jet Black', labelBn: 'কালো' },
        ],
      },
    ],
    specifications: {
      GSM: '220 Heavyweight Pique',
      Fit: 'Slim Regular Fit',
      Buttons: 'Engraved Pearl Buttons',
      Origin: 'Gazipur, Bangladesh',
    },
    averageRating: 4.6,
    reviewCount: 35,
  },

  // --- BAGS ---
  {
    id: '10000000-0000-4000-8000-000000000005',
    slug: 'genuine-leather-laptop-backpack-vintage-brown',
    rootCategorySlug: 'bags',
    subCategorySlug: 'leather-backpacks',
    titleEn: 'Genuine Leather Laptop Backpack - Vintage Brown',
    titleBn: 'খাঁটি লেদার ল্যাপটপ ব্যাকপ্যাক - ভিন্টেজ ব্রাউন',
    descEn: 'Full-grain pull-up cowhide leather with 15.6-inch padded laptop compartment, water-resistant lining, and reinforced brass buckles.',
    descBn: 'খাঁটি গরুর চামড়া দিয়ে তৈরি প্রিমিয়াম ব্যাকপ্যাক। ১৫.৬ ইঞ্চি ল্যাপটপ চেম্বার এবং দীর্ঘস্থায়ী ব্রাস মেটাল জিপার সহ।',
    brandName: 'Apex Urban',
    brandSlug: 'apex-urban',
    priceMinor: '445000', // 4,450 BDT
    compareAtMinor: '520000',
    imageUrl: 'https://images.unsplash.com/photo-1548036328-c9fa89d128fa?q=80&w=800&auto=format&fit=crop',
    galleryUrls: [
      'https://images.unsplash.com/photo-1548036328-c9fa89d128fa?q=80&w=800&auto=format&fit=crop',
    ],
    options: [
      {
        code: 'color',
        labelEn: 'Color',
        labelBn: 'রং',
        values: [
          { code: 'vintage-brown', labelEn: 'Vintage Brown', labelBn: 'ভিন্টেজ ব্রাউন' },
          { code: 'jet-black', labelEn: 'Jet Black', labelBn: 'জেট ব্ল্যাক' },
        ],
      },
    ],
    specifications: {
      Material: '100% Genuine Full Grain Leather',
      Capacity: '22 Liters',
      Hardware: 'Heavy-Duty Brass Zippers',
      Warranty: '2-Year Craftsmanship Guarantee',
    },
    averageRating: 4.9,
    reviewCount: 28,
  },
  {
    id: '10000000-0000-4000-8000-000000000006',
    slug: 'womens-quilted-crossbody-shoulder-bag',
    rootCategorySlug: 'bags',
    subCategorySlug: 'handbags-totes',
    titleEn: "Women's Quilted Shoulder Handbag - Beige Cream",
    titleBn: 'উইমেন্স কুয়িল্টেড শোল্ডার ব্যাগ - বেইজ ক্রিম',
    descEn: 'Chic quilted finish with gold-toned chain strap, secure twist lock, multi-layer card compartments, and smooth leatherette body.',
    descBn: 'আকর্ষণীয় কুয়িল্টেড ডিজাইন এবং গোল্ডেন চেইন স্ট্র্যাপের অভিজাত লেডিস হ্যান্ডব্যাগ। পার্টি ও ক্যাজুয়াল ব্যবহারের জন্য পারফেক্ট।',
    brandName: 'ClothMart Signature',
    brandSlug: 'clothmart-signature',
    priceMinor: '185000', // 1,850 BDT
    compareAtMinor: '230000',
    imageUrl: 'https://images.unsplash.com/photo-1584917865442-de89df76afd3?q=80&w=800&auto=format&fit=crop',
    galleryUrls: [
      'https://images.unsplash.com/photo-1584917865442-de89df76afd3?q=80&w=800&auto=format&fit=crop',
    ],
    options: [
      {
        code: 'color',
        labelEn: 'Color',
        labelBn: 'রং',
        values: [
          { code: 'beige', labelEn: 'Beige Cream', labelBn: 'ক্রিম বেইজ' },
          { code: 'blush-pink', labelEn: 'Blush Pink', labelBn: 'গোলাপি' },
        ],
      },
    ],
    specifications: {
      OuterMaterial: 'Vegan PU Leather',
      Lock: 'Rotary Turn-Lock',
      Strap: 'Convertible Chain & Shoulder Pad',
    },
    averageRating: 4.7,
    reviewCount: 16,
  },
  {
    id: '10000000-0000-4000-8000-000000000007',
    slug: 'executive-slim-bifold-leather-wallet',
    rootCategorySlug: 'bags',
    subCategorySlug: 'wallets',
    titleEn: 'Executive RFID-Blocking Slim Leather Wallet',
    titleBn: 'এক্সিকিউটিভ আরএফআইডি প্রটেক্টেড লেদার ওয়ালেট',
    descEn: 'Ultra-slim bi-fold wallet featuring RFID blocking shield, 8 card slots, dual currency compartments for BDT notes, and embossed branding.',
    descBn: 'পাতলা ও কমপ্যাক্ট ডিজাইনের আরএফআইডি প্রটেক্টেড মানিব্যাগ। টাকা ও কার্ড নিরাপদে রাখার নির্ভরযোগ্য সমাধান।',
    brandName: 'Apex Urban',
    brandSlug: 'apex-urban',
    priceMinor: '85000', // 850 BDT
    compareAtMinor: '110000',
    imageUrl: 'https://images.unsplash.com/photo-1627123424574-724758594e93?q=80&w=800&auto=format&fit=crop',
    galleryUrls: [
      'https://images.unsplash.com/photo-1627123424574-724758594e93?q=80&w=800&auto=format&fit=crop',
    ],
    options: [],
    specifications: {
      Material: 'Top Grain Leather',
      Technology: 'RFID Shielding Inner Lining',
      Slots: '8 Card Slots + 2 Cash Compartments',
    },
    averageRating: 4.8,
    reviewCount: 49,
  },

  // --- BABY PRODUCTS ---
  {
    id: '10000000-0000-4000-8000-000000000008',
    slug: 'organic-cotton-baby-romper-set-3pack',
    rootCategorySlug: 'baby-products',
    subCategorySlug: 'baby-rompers',
    titleEn: 'Newborn 100% Organic Cotton Romper 3-Pack',
    titleBn: 'নবজাতক অর্গানিক কটন রম্পার সেট (৩ পিস)',
    descEn: 'Ultra-soft hypoallergenic GOTS certified organic cotton baby rompers with nickel-free snap buttons for easy diaper changes.',
    descBn: '১০০% বিশুদ্ধ অর্গানিক তুলার নরম ও নিরাপদ বেবি রম্পার। বাচ্চার নরম ত্বকের সুরক্ষায় সম্পূর্ণ অ্যালার্জি-মুক্ত।',
    brandName: 'ClothMart Signature',
    brandSlug: 'clothmart-signature',
    priceMinor: '145000', // 1,450 BDT
    compareAtMinor: '180000',
    imageUrl: 'https://images.unsplash.com/photo-1522771739844-6a9f6d5f14af?q=80&w=800&auto=format&fit=crop',
    galleryUrls: [
      'https://images.unsplash.com/photo-1522771739844-6a9f6d5f14af?q=80&w=800&auto=format&fit=crop',
    ],
    options: [
      {
        code: 'age',
        labelEn: 'Age Group',
        labelBn: 'বয়স',
        values: [
          { code: '0-3m', labelEn: '0 - 3 Months', labelBn: '০ - ৩ মাস' },
          { code: '3-6m', labelEn: '3 - 6 Months', labelBn: '৩ - ৬ মাস' },
          { code: '6-12m', labelEn: '6 - 12 Months', labelBn: '৬ - ১২ মাস' },
        ],
      },
    ],
    specifications: {
      Material: '100% GOTS Certified Organic Cotton',
      Safety: 'Lead & Nickel Free Snaps',
      Care: 'Machine Washable Warm',
    },
    averageRating: 4.9,
    reviewCount: 31,
  },
  {
    id: '10000000-0000-4000-8000-000000000009',
    slug: 'baby-silicone-feeding-and-care-set',
    rootCategorySlug: 'baby-products',
    subCategorySlug: 'baby-care-feeding',
    titleEn: 'BPA-Free Food Grade Baby Feeding Set - Mint',
    titleBn: 'বিপিএ-মুক্ত ফুড গ্রেড সিলিকন বেবি ফিডিং সেট',
    descEn: 'Complete 6-piece baby self-feeding set with suction plate, soft silicone bowl, adjustable bib, spill-proof cup, and gentle spoon-fork.',
    descBn: 'শিশুর খাবারের জন্য সম্পূর্ণ নিরাপদ বিপিএ-মুক্ত সিলিকন সেট। সহজে পরিষ্কার করা যায় এবং শিশুর মুখে কোনো ক্ষতি করে না।',
    brandName: 'ClothMart Signature',
    brandSlug: 'clothmart-signature',
    priceMinor: '125000', // 1,250 BDT
    compareAtMinor: '160000',
    imageUrl: 'https://images.unsplash.com/photo-1515488042361-ee00e0ddd4e4?q=80&w=800&auto=format&fit=crop',
    galleryUrls: [
      'https://images.unsplash.com/photo-1515488042361-ee00e0ddd4e4?q=80&w=800&auto=format&fit=crop',
    ],
    options: [],
    specifications: {
      Material: '100% Food-Grade Platinum Silicone',
      Certifications: 'FDA & LFGB Approved',
      ThermalSafety: 'Microwave & Dishwasher Safe (-40°C to 220°C)',
    },
    averageRating: 4.8,
    reviewCount: 22,
  },

  // --- JEWELLERY & IMITATION GOLD ---
  {
    id: '10000000-0000-4000-8000-000000000010',
    slug: '22k-gold-plated-bridal-choker-set',
    rootCategorySlug: 'jewellery-imitation-gold',
    subCategorySlug: 'bridal-chokers',
    titleEn: '22K Matte Gold Plated Bridal Choker & Jhumka Set',
    titleBn: '২২ ক্যারেট গোল্ড প্লেটেড ব্রাইডাল চোখার ও ঝুমকা সেট',
    descEn: 'Exquisite bridal jewelry set plated in rich 22K micro-gold with Kundan stone setting, delicate pearl hangings, and matching jhumkas with maang tikka.',
    descBn: 'বিয়ে ও রিসেপশনের জমকালো সাজের জন্য ২২ ক্যারেট মাইক্রো-গোল্ড পলিশের কুন্দন ও মুক্তার জমকালো চোখার সেট।',
    brandName: 'Kolkata Jewellers',
    brandSlug: 'kolkata-jewellers',
    priceMinor: '385000', // 3,850 BDT
    compareAtMinor: '450000',
    imageUrl: 'https://images.unsplash.com/photo-1599643478518-a784e5dc4c8f?q=80&w=800&auto=format&fit=crop',
    galleryUrls: [
      'https://images.unsplash.com/photo-1599643478518-a784e5dc4c8f?q=80&w=800&auto=format&fit=crop',
      'https://images.unsplash.com/photo-1535632066927-ab7c9ab60908?q=80&w=800&auto=format&fit=crop',
    ],
    options: [
      {
        code: 'stone-color',
        labelEn: 'Stone Accent',
        labelBn: 'পাথরের রং',
        values: [
          { code: 'ruby', labelEn: 'Ruby Red & Gold', labelBn: 'রুবি লাল ও গোল্ড' },
          { code: 'emerald', labelEn: 'Emerald Green & Gold', labelBn: 'পান্না সবুজ ও গোল্ড' },
        ],
      },
    ],
    specifications: {
      BaseMetal: 'Pure Brass Alloy',
      Plating: '22K Micro Gold Plated (Anti-Tarnish Coating)',
      Stones: 'Hand-Cut Kundan & Faux Seed Pearls',
      Includes: '1 Choker Necklace, 2 Earrings, 1 Maang Tikka',
    },
    averageRating: 4.9,
    reviewCount: 64,
  },
  {
    id: '10000000-0000-4000-8000-000000000011',
    slug: 'traditional-peacock-bridal-jhumka-earrings',
    rootCategorySlug: 'jewellery-imitation-gold',
    subCategorySlug: 'jhumkas-earrings',
    titleEn: 'Traditional Mayur Peacock Jhumka Earrings',
    titleBn: 'ঐতিহ্যবাহী ময়ূর ডিজাইন ব্রাইডাল ঝুমকা',
    descEn: 'Authentic royal peacock handcrafted jhumkas with antique gold finish, tiny ghungroo beads, and lightweight comfort hooks for extended festive wear.',
    descBn: 'ময়ূর মোটিফের ঐতিহ্যবাহী এন্টিক গোল্ড ঝুমকা। সূক্ষ্ম কারুকাজ এবং দীর্ঘক্ষণ পরার জন্য আরামদায়ক হালকা ওজনের।',
    brandName: 'Kolkata Jewellers',
    brandSlug: 'kolkata-jewellers',
    priceMinor: '125000', // 1,250 BDT
    compareAtMinor: '160000',
    imageUrl: 'https://images.unsplash.com/photo-1630019852942-f89202989a59?q=80&w=800&auto=format&fit=crop',
    galleryUrls: [
      'https://images.unsplash.com/photo-1630019852942-f89202989a59?q=80&w=800&auto=format&fit=crop',
    ],
    options: [],
    specifications: {
      Plating: 'Antique Gold Polish',
      Weight: '26 Grams (Pair)',
      Backing: 'Push Back Post with Security Washer',
    },
    averageRating: 4.8,
    reviewCount: 39,
  },
  {
    id: '10000000-0000-4000-8000-000000000012',
    slug: 'gold-plated-traditional-bala-bangles-pair',
    rootCategorySlug: 'jewellery-imitation-gold',
    subCategorySlug: 'bangles-kadas',
    titleEn: 'Royal Floral Embossed Gold Plated Bala Bangles (Pair)',
    titleBn: 'রয়্যাল ফ্লোরাল খোদাই করা গোল্ড প্লেটেড বালা (জোড়া)',
    descEn: 'Classic Bengali wedding bala with openable screw clasp, intricate floral repousse patterns, and long-lasting golden luster.',
    descBn: 'বাঙালি ঐতিহ্যের খাঁটি ফ্লোরাল বালা। সহজে খোলার স্ক্রু লক এবং দীপ্তিময় গোল্ড ফিনিশিং।',
    brandName: 'Kolkata Jewellers',
    brandSlug: 'kolkata-jewellers',
    priceMinor: '195000', // 1,950 BDT
    compareAtMinor: '240000',
    imageUrl: 'https://images.unsplash.com/photo-1611591475878-2a07297e20cf?q=80&w=800&auto=format&fit=crop',
    galleryUrls: [
      'https://images.unsplash.com/photo-1611591475878-2a07297e20cf?q=80&w=800&auto=format&fit=crop',
    ],
    options: [
      {
        code: 'bangle-size',
        labelEn: 'Size',
        labelBn: 'সাইজ',
        values: [
          { code: '2-4', labelEn: '2.4 (Small)', labelBn: '২.৪ (ছোট)' },
          { code: '2-6', labelEn: '2.6 (Medium)', labelBn: '২.৬ (মাঝারি)' },
          { code: '2-8', labelEn: '2.8 (Large)', labelBn: '২.৮ (বড়)' },
        ],
      },
    ],
    specifications: {
      Quantity: 'Pair (2 Pieces)',
      Clasp: 'Threaded Screw Mechanism',
      Durability: 'Sweat & Moisture Resistant',
    },
    averageRating: 4.7,
    reviewCount: 27,
  },
  {
    id: '10000000-0000-4000-8000-000000000014',
    slug: 'womens-silk-designer-kurti-emerald',
    rootCategorySlug: 'clothing',
    subCategorySlug: 'salwar-kameez',
    titleEn: "Women's Semi-Pure Silk Designer Kurti - Emerald Green",
    titleBn: 'নারীদের সেমি-সিল্ক ডিজাইনার কুর্তি - এমারেল্ড গ্রিন',
    descEn: 'Premium silk tunic embellished with zari yoke detailing. Breathable, elegant, and versatile for office, gatherings, and festive occasions.',
    descBn: 'জরি ইয়ক নকশাদার প্রিমিয়াম সিল্ক কুর্তি। আধুনিক কাট এবং আরামদায়ক সিল্ক ফেব্রিকে তৈরি দৈনন্দিন ও উৎসবের জন্য মানানসই।',
    brandName: 'Ananya Lifestyle',
    brandSlug: 'ananya-lifestyle',
    priceMinor: '185000',
    compareAtMinor: '235000',
    imageUrl: 'https://images.unsplash.com/photo-1583391733956-3750e0ff4e8b?q=80&w=800&auto=format&fit=crop',
    galleryUrls: [
      'https://images.unsplash.com/photo-1583391733956-3750e0ff4e8b?q=80&w=800&auto=format&fit=crop',
    ],
    options: [
      {
        code: 'size',
        labelEn: 'Size',
        labelBn: 'সাইজ',
        values: [
          { code: '36', labelEn: '36 (S)', labelBn: '৩৬ (স্মল)' },
          { code: '38', labelEn: '38 (M)', labelBn: '৩৮ (মিডিয়াম)' },
          { code: '40', labelEn: '40 (L)', labelBn: '৪০ (লার্জ)' },
        ],
      },
    ],
    specifications: {
      Fabric: 'Semi-Pure Art Silk',
      Pattern: 'Embroidered Yoke',
      Care: 'Gentle Machine Wash / Dry Clean',
    },
    averageRating: 4.8,
    reviewCount: 34,
  },
  {
    id: '10000000-0000-4000-8000-000000000015',
    slug: 'mens-cotton-formal-executive-shirt-white',
    rootCategorySlug: 'clothing',
    subCategorySlug: 'polo-shirts',
    titleEn: "Men's 100% Giza Cotton Executive Formal Shirt - Crisp White",
    titleBn: '১০০% গিজা কটন এক্সিকিউটিভ ফরমাল শার্ট - হোয়াইট',
    descEn: 'Wrinkle-resistant luxury Egyptian Giza cotton formal shirt. Tailored fit with mother-of-pearl buttons for executive and corporate elegance.',
    descBn: 'রিঙ্কল-মুক্ত লাক্সারি ১০০% মিশরীয় গিজা কটন ফরমাল শার্ট। নিখুঁত সেলাই ও মাদার-অব-পার্ল বোতামে সজ্জিত পেশাদার আউটফিট।',
    brandName: 'ClothMart Signature',
    brandSlug: 'clothmart-signature',
    priceMinor: '195000',
    compareAtMinor: '240000',
    imageUrl: 'https://images.unsplash.com/photo-1602810318383-e386cc2a3ccf?q=80&w=800&auto=format&fit=crop',
    galleryUrls: [
      'https://images.unsplash.com/photo-1602810318383-e386cc2a3ccf?q=80&w=800&auto=format&fit=crop',
    ],
    options: [
      {
        code: 'collar',
        labelEn: 'Collar Size',
        labelBn: 'কলার সাইজ',
        values: [
          { code: '15', labelEn: '15.0 in (M)', labelBn: '১৫ ইঞ্চি' },
          { code: '15.5', labelEn: '15.5 in (L)', labelBn: '১৫.৫ ইঞ্চি' },
          { code: '16', labelEn: '16.0 in (XL)', labelBn: '১৬ ইঞ্চি' },
        ],
      },
    ],
    specifications: {
      Fabric: '100% Egyptian Giza Cotton',
      Weave: 'Twill Weave',
      Finish: 'Easy Iron / Anti-Crease',
    },
    averageRating: 4.9,
    reviewCount: 42,
  },
  {
    id: '10000000-0000-4000-8000-000000000016',
    slug: 'boys-eid-special-silk-panjabi-maroon',
    rootCategorySlug: 'clothing',
    subCategorySlug: 'kids',
    titleEn: "Boys' Festive Handloom Silk Panjabi Set - Royal Maroon",
    titleBn: 'ছেলেদের উৎসব কালেকশন হ্যান্ডলুম সিল্ক পাঞ্জাবি - মেরুন',
    descEn: 'Comfortable breathable inner cotton lining with lightweight silk sheen and pajama set. Specially tailored for festive Eid celebration and family weddings.',
    descBn: 'ভিতরে নরম সুতি লাইনিং যুক্ত আরামদায়ক সিল্ক পাঞ্জাবি ও পাজামা সেট। বাচ্চাদের সংবেদনশীল ত্বকের জন্য শতভাগ নিরাপদ।',
    brandName: 'Little Stars BD',
    brandSlug: 'little-stars-bd',
    priceMinor: '145000',
    compareAtMinor: '185000',
    imageUrl: 'https://images.unsplash.com/photo-1503454537195-1dcabb73ffb9?q=80&w=800&auto=format&fit=crop',
    galleryUrls: [
      'https://images.unsplash.com/photo-1503454537195-1dcabb73ffb9?q=80&w=800&auto=format&fit=crop',
    ],
    options: [
      {
        code: 'age',
        labelEn: 'Age Group',
        labelBn: 'বয়স',
        values: [
          { code: '2-4y', labelEn: '2 - 4 Years', labelBn: '২ - ৪ বছর' },
          { code: '5-7y', labelEn: '5 - 7 Years', labelBn: '৫ - ৭ বছর' },
          { code: '8-10y', labelEn: '8 - 10 Years', labelBn: '৮ - ১০ বছর' },
        ],
      },
    ],
    specifications: {
      Material: 'Blended Silk with 100% Cotton Inner',
      Inclusions: 'Panjabi + White Pajama',
      Wash: 'Gentle Hand Wash',
    },
    averageRating: 4.8,
    reviewCount: 19,
  },
  {
    id: '10000000-0000-4000-8000-000000000017',
    slug: 'genuine-leather-executive-briefcase-tan',
    rootCategorySlug: 'bags',
    subCategorySlug: 'office-laptop-bags',
    titleEn: 'Handcrafted Full-Grain Leather Executive Briefcase - Vintage Tan',
    titleBn: 'হস্তনির্মিত খাঁটি ফুল-গ্রেইন লেদার এক্সিকিউটিভ ব্রিফকেস - ট্যান',
    descEn: 'Constructed from thick top-tier Bangladeshi cowhide with brass hardware and dedicated padded sleeve for up to 16-inch MacBooks and laptops.',
    descBn: '১০০% আসল দেশীয় ফুল-গ্রেইন লেদার এবং অ্যান্টিক ব্রাস ফিটিংস দ্বারা তৈরি। ১৬ ইঞ্চি ল্যাপটপ এবং ডকুমেন্টের জন্য সুরক্ষিত প্যাডেড কম্পার্টমেন্ট।',
    brandName: 'Bengal Heritage Leather',
    brandSlug: 'bengal-heritage-leather',
    priceMinor: '480000',
    compareAtMinor: '580000',
    imageUrl: 'https://images.unsplash.com/photo-1553062407-98eeb64c6a62?q=80&w=800&auto=format&fit=crop',
    galleryUrls: [
      'https://images.unsplash.com/photo-1553062407-98eeb64c6a62?q=80&w=800&auto=format&fit=crop',
    ],
    options: [],
    specifications: {
      Material: '100% Full-Grain BD Cowhide',
      Hardware: 'Solid Brass Antirust',
      Capacity: 'Fits up to 16-inch laptops',
    },
    averageRating: 4.9,
    reviewCount: 31,
  },
  {
    id: '10000000-0000-4000-8000-000000000018',
    slug: 'artisan-embroidered-party-clutch-gold',
    rootCategorySlug: 'bags',
    subCategorySlug: 'handbags-totes',
    titleEn: "Women's Royal Zardozi Embroidered Party Clutch - Antique Gold",
    titleBn: 'নারীদের জার্দৌসি এমব্রয়ডারি করা পার্টি ক্লাচ - অ্যান্টিক গোল্ড',
    descEn: 'Exquisite hand-zardozi embroidered metal box clutch with detachable crossbody chain. Elevates bridal sarees and evening festive wear.',
    descBn: 'হাতে করা জার্দৌসি কারুকাজ খচিত পার্টি মেটাল ক্লাচ ব্যাগ। বিয়ে এবং জমকালো পার্টিতে শাড়ির সাথে ব্যবহারের জন্য দারুণ মানানসই।',
    brandName: 'Ananya Lifestyle',
    brandSlug: 'ananya-lifestyle',
    priceMinor: '210000',
    compareAtMinor: '260000',
    imageUrl: 'https://images.unsplash.com/photo-1566150905458-1bf1fc113f0d?q=80&w=800&auto=format&fit=crop',
    galleryUrls: [
      'https://images.unsplash.com/photo-1566150905458-1bf1fc113f0d?q=80&w=800&auto=format&fit=crop',
    ],
    options: [],
    specifications: {
      Material: 'Silk Velvet with Zardozi Work',
      Chain: 'Detachable 48-inch Snake Chain',
      Closure: 'Magnetic Crystal Clasp',
    },
    averageRating: 4.8,
    reviewCount: 22,
  },
  {
    id: '10000000-0000-4000-8000-000000000019',
    slug: 'newborn-organic-cotton-swaddle-blanket',
    rootCategorySlug: 'baby-products',
    subCategorySlug: 'baby-rompers',
    titleEn: 'Ultra-Soft Muslin Swaddle Blanket 2-Pack - Pastel Animals',
    titleBn: 'অর্গানিক তুলতুলে মসলিন বেবি সোয়াডল ব্ল্যাঙ্কেট - ২ প্যাক',
    descEn: 'Breathable multi-layer pre-washed organic cotton muslin. Doubles as nursing cover, stroller shade, tummy time mat, and gentle swaddle blanket.',
    descBn: '৪ লেয়ার প্রি-ওয়াশড খাঁটি অর্গানিক সুতি মসলিন সোয়াডল। স্পর্শকাতর নবজাতকের ত্বকে নরম মমতাময়ী স্পর্শ প্রদান করে।',
    brandName: 'Little Stars BD',
    brandSlug: 'little-stars-bd',
    priceMinor: '125000',
    compareAtMinor: '160000',
    imageUrl: 'https://images.unsplash.com/photo-1519689680058-324335c77eba?q=80&w=800&auto=format&fit=crop',
    galleryUrls: [
      'https://images.unsplash.com/photo-1519689680058-324335c77eba?q=80&w=800&auto=format&fit=crop',
    ],
    options: [],
    specifications: {
      Fabric: '100% GOTS Certified Organic Cotton',
      Dimensions: '110cm x 110cm',
      Safety: 'BPA & Formaldehyde Free',
    },
    averageRating: 4.9,
    reviewCount: 45,
  },
  {
    id: '10000000-0000-4000-8000-000000000020',
    slug: 'traditional-kundan-polki-choker-set',
    rootCategorySlug: 'jewellery-imitation-gold',
    subCategorySlug: 'polki-chokers',
    titleEn: 'Royal Kundan & Ruby Red Pearl Choker Necklace Set',
    titleBn: 'রাজকীয় কুন্দন ও রুবি মুক্তা চোকার নেকলেস সেট',
    descEn: 'Authentic Jadau style handcrafted Kundan stone choker lined with deep red seed pearls. Comes with matching statement drop earrings and maang tikka.',
    descBn: 'জাদু স্টাইলে তৈরি খাঁটি কুন্দন ও রুবি ড্রপ পার্ল বসানো ব্রাইডাল চোখার নেকলেস, ম্যাচিং ঝুমকা ও টিকলি সম্বলিত রাজকীয় অলংকার সেট।',
    brandName: 'Shonar Bangla Jewellers',
    brandSlug: 'shonar-bangla-jewellers',
    priceMinor: '360000',
    compareAtMinor: '450000',
    imageUrl: 'https://images.unsplash.com/photo-1599643478518-a784e5dc4c8f?q=80&w=800&auto=format&fit=crop',
    galleryUrls: [
      'https://images.unsplash.com/photo-1599643478518-a784e5dc4c8f?q=80&w=800&auto=format&fit=crop',
    ],
    options: [],
    specifications: {
      Base: 'Copper Alloy with 22K Micro Gold Plating',
      Stones: 'Faceted Glass Kundan & Synthetic Rubies',
      Inclusions: 'Choker + Earrings + Maang Tikka',
    },
    averageRating: 4.9,
    reviewCount: 38,
  },
  {
    id: '10000000-0000-4000-8000-000000000021',
    slug: 'womens-katan-bridal-silk-saree',
    rootCategorySlug: 'clothing',
    subCategorySlug: 'sarees',
    department: 'women',
    titleEn: 'Royal Mirpur Katan Silk Saree - Ruby Red & Golden Zari',
    titleBn: 'রাজকীয় মিরপুর কাতান সিল্ক শাড়ি - রুবি রেড ও গোল্ডেন জরি',
    descEn: 'Exclusive pure Katan silk saree with handcrafted allover golden zari floral work. Designed for grand wedding receptions and bridal royalty.',
    descBn: 'খাঁটি কাতান সিল্কের ওপর নিখুঁত সোনালী জরি ও মিনাকারি কাজের অপূর্ব সমন্বয়। বিয়ে এবং বিশেষ অনুষ্ঠানের শ্রেষ্ঠ ঐতিহ্যবাহী পোশাক।',
    brandName: 'ClothMart Signature',
    brandSlug: 'clothmart-signature',
    priceMinor: '580000',
    compareAtMinor: '680000',
    imageUrl: 'https://images.unsplash.com/photo-1610030469983-98e550d6193c?q=80&w=800&auto=format&fit=crop',
    galleryUrls: ['https://images.unsplash.com/photo-1610030469983-98e550d6193c?q=80&w=800&auto=format&fit=crop'],
    options: [],
    specifications: {
      Fabric: 'Pure Mirpur Katan Silk',
      Zari: 'Tested Golden Zari',
      BlousePiece: 'Included (80 cm Unstitched)',
      Origin: 'Mirpur, Dhaka',
    },
    averageRating: 5.0,
    reviewCount: 29,
  },
  {
    id: '10000000-0000-4000-8000-000000000022',
    slug: 'mens-luxury-jacquard-kabli-panjabi',
    rootCategorySlug: 'clothing',
    subCategorySlug: 'mens-panjabi',
    department: 'men',
    titleEn: 'Luxury Jacquard Weave Kabli Panjabi Set - Jet Black',
    titleBn: 'লাক্সারি জাকোয়ার্ড উইভ কাবli পাঞ্জাবি সেট - জেট ব্ল্যাক',
    descEn: 'Modern silhouette 2-piece Kabli set tailored from breathable cotton-viscose jacquard. Features metallic brass snap buttons and matching payjama.',
    descBn: 'আধুনিক ফিটিং এবং প্রিমিয়াম কটন-ভিসকোস জাকোয়ার্ড উইভে তৈরি ২-পিস কাবলি সেট। মেটালিক স্ন্যাপ বাটন ও মানানসই পায়জামা অন্তর্ভুক্ত।',
    brandName: 'ClothMart Signature',
    brandSlug: 'clothmart-signature',
    priceMinor: '345000',
    compareAtMinor: '395000',
    imageUrl: 'https://images.unsplash.com/photo-1602810318383-e386cc2a3ccf?q=80&w=800&auto=format&fit=crop',
    galleryUrls: ['https://images.unsplash.com/photo-1602810318383-e386cc2a3ccf?q=80&w=800&auto=format&fit=crop'],
    options: [
      {
        code: 'size',
        labelEn: 'Size',
        labelBn: 'সাইজ',
        values: [
          { code: '40', labelEn: '40 (M)', labelBn: '৪০' },
          { code: '42', labelEn: '42 (L)', labelBn: '৪২' },
          { code: '44', labelEn: '44 (XL)', labelBn: '৪৪' },
        ],
      },
    ],
    specifications: {
      Fabric: 'Cotton Viscose Jacquard',
      Style: '2-Piece Kabli with Trouser',
      Buttons: 'Gunmetal Snap Fasteners',
    },
    averageRating: 4.8,
    reviewCount: 31,
  },
  {
    id: '10000000-0000-4000-8000-000000000023',
    slug: 'kids-girls-cotton-floral-frock',
    rootCategorySlug: 'clothing',
    subCategorySlug: 'kids',
    department: 'kids',
    titleEn: "Girls' Festive Floral Princess Frock - Soft Peach",
    titleBn: 'ছোটদের ফ্লোরাল প্রিন্সেস ফ্রক - সফট পিচ',
    descEn: 'Breathable 100% combed cotton lining with multi-layered tulle flare and delicate waist bow. Safe and comfy for baby girls.',
    descBn: '১০০% নরম সুতি আস্তরণ এবং মাল্টি-লেয়ার টিউল ফ্লেয়ারে তৈরি আরামদায়ক ফ্রক। শিশুদের সংবেদনশীল ত্বকের জন্য সম্পূর্ণ নিরাপদ।',
    brandName: 'Aarong Heritage',
    brandSlug: 'aarong-heritage',
    priceMinor: '145000',
    compareAtMinor: '175000',
    imageUrl: 'https://images.unsplash.com/photo-1518831959646-742c3a14ebf7?q=80&w=800&auto=format&fit=crop',
    galleryUrls: ['https://images.unsplash.com/photo-1518831959646-742c3a14ebf7?q=80&w=800&auto=format&fit=crop'],
    options: [
      {
        code: 'age',
        labelEn: 'Age Group',
        labelBn: 'বয়স',
        values: [
          { code: '2-3y', labelEn: '2-3 Years', labelBn: '২-৩ বছর' },
          { code: '4-5y', labelEn: '4-5 Years', labelBn: '৪-৫ বছর' },
        ],
      },
    ],
    specifications: {
      Lining: '100% Breathable Combed Cotton',
      Closure: 'Concealed Back Zipper',
      Care: 'Gentle Hand Wash',
    },
    averageRating: 4.9,
    reviewCount: 24,
  },
  {
    id: '10000000-0000-4000-8000-000000000024',
    slug: 'bags-premium-leather-travel-duffle',
    rootCategorySlug: 'bags',
    subCategorySlug: 'leather-backpacks',
    department: 'bags',
    titleEn: 'Full-Grain Genuine Leather Weekend Travel Duffle - Vintage Tan',
    titleBn: 'জেনুইন লেদার উইকএন্ড ট্রাভেল ডাফেল ব্যাগ - ভিন্টেজ ট্যান',
    descEn: 'Heavy-duty 45L duffle crafted from thick pull-up cowhide leather with antique brass YKK zippers and detachable padded shoulder strap.',
    descBn: 'আসল গরুর চামড়ায় তৈরি ৪৫ লিটার ক্যাপাসিটির টেকসই ট্রাভেল ডাফেল ব্যাগ। মজবুত ব্রাস জিপার ও আরামদায়ক কাঁধের স্ট্র্যাপযুক্ত।',
    brandName: 'Apex Urban',
    brandSlug: 'apex-urban',
    priceMinor: '645000',
    compareAtMinor: '750000',
    imageUrl: 'https://images.unsplash.com/photo-1553062407-98eeb64c6a62?q=80&w=800&auto=format&fit=crop',
    galleryUrls: ['https://images.unsplash.com/photo-1553062407-98eeb64c6a62?q=80&w=800&auto=format&fit=crop'],
    options: [],
    specifications: {
      Leather: 'Full-Grain Pull-Up Cowhide',
      Hardware: 'Solid Cast Brass Hardware',
      Capacity: '45 Litres (Cabin Compliant)',
    },
    averageRating: 4.9,
    reviewCount: 19,
  },
  {
    id: '10000000-0000-4000-8000-000000000025',
    slug: 'baby-fleece-sleeping-bag-romper',
    rootCategorySlug: 'baby-products',
    subCategorySlug: 'baby-rompers',
    department: 'baby',
    titleEn: 'Cozy Newborn Fleece Sleeping Bag & Warm Swaddle Wrap',
    titleBn: 'নবজাতক বেবি ফ্লিস স্লিপিং ব্যাগ ও ওয়ার্ম সোয়াডল র্যাপ',
    descEn: 'Ultra-plush Sherpa fleece hooded cocoon sleeping wrap designed to keep newborns cozy and safely bundled during cold nights.',
    descBn: 'অত্যন্ত নরম শেরপা ফ্লিসের তৈরি হুডযুক্ত বেবি স্লিপিং ব্যাগ। শীতের রাতে নবজাতকের পরম আরাম ও নিরাপদ উষ্ণতা নিশ্চিত করে।',
    brandName: 'ClothMart Signature',
    brandSlug: 'clothmart-signature',
    priceMinor: '98000',
    compareAtMinor: '120000',
    imageUrl: 'https://images.unsplash.com/photo-1522771739844-6a9f6d5f14af?q=80&w=800&auto=format&fit=crop',
    galleryUrls: ['https://images.unsplash.com/photo-1522771739844-6a9f6d5f14af?q=80&w=800&auto=format&fit=crop'],
    options: [],
    specifications: {
      Outer: 'Plush Microfiber Sherpa',
      Inner: '100% Hypoallergenic Cotton Jersey',
      Safety: 'Lead-Free, Formaldehyde-Free',
    },
    averageRating: 4.8,
    reviewCount: 35,
  },
  {
    id: '10000000-0000-4000-8000-000000000026',
    slug: 'jewellery-antique-meenakari-payal-anklets',
    rootCategorySlug: 'jewellery-imitation-gold',
    subCategorySlug: 'bangles-kadas',
    department: 'jewellery',
    titleEn: 'Antique Bridal Meenakari & Ghungroo Gold Plated Payal (Pair)',
    titleBn: 'অ্যান্টিক ব্রাইডাল মীনাকারি ও ঘুঙুর গোল্ড প্লেটেড পায়েল (জোড়া)',
    descEn: 'Ornate handcrafted bridal anklets featuring rich royal green and crimson Meenakari enamel, accented with musical brass bells.',
    descBn: 'ঐতিহ্যবাহী মীনাকারি নকশা ও সুমধুর ঘুঙুর সম্বলিত ব্রাইডাল গোল্ড প্লেটেড পায়েল। বিয়ে ও উৎসবে নতুন কনের অনন্য সাজ।',
    brandName: 'Kolkata Jewellers',
    brandSlug: 'kolkata-jewellers',
    priceMinor: '215000',
    compareAtMinor: '260000',
    imageUrl: 'https://images.unsplash.com/photo-1535632066927-ab7c9ab60908?q=80&w=800&auto=format&fit=crop',
    galleryUrls: ['https://images.unsplash.com/photo-1535632066927-ab7c9ab60908?q=80&w=800&auto=format&fit=crop'],
    options: [],
    specifications: {
      Base: 'High Grade Brass Alloy',
      Plating: '24K Micron Gold Electroplated',
      Closure: 'Secure S-Hook Clasp',
    },
    averageRating: 4.9,
    reviewCount: 22,
  },
];

export interface MockCardFilters {
  minPriceMinor?: string;
  maxPriceMinor?: string;
  brandSlug?: string;
  inStock?: boolean;
  sort?: string;
}

function getDepartment(rootSlug: string, subSlug: string): string {
  if (rootSlug === 'bags') return 'bags';
  if (rootSlug === 'baby-products') return 'baby';
  if (rootSlug === 'jewellery-imitation-gold') return 'jewellery';
  if (subSlug === 'kids') return 'kids';
  if (['mens-panjabi', 'polo-shirts', 'formal-shirts', 'casual-shirts'].includes(subSlug)) return 'men';
  if (['sarees', 'salwar-kameez', 'kurtis-tunics'].includes(subSlug)) return 'women';
  return 'women';
}

/**
 * Returns all mock products formatted as ProductCard DTOs.
 */
export function getMockProductCards(
  locale = 'en',
  categorySlug?: string,
  queryText?: string,
  filters?: MockCardFilters,
): ProductCard[] {
  const isBn = locale === 'bn';

  let list = [...MOCK_PRODUCT_DEFINITIONS];

  if (categorySlug) {
    list = list.filter(
      (p) => p.rootCategorySlug === categorySlug || p.subCategorySlug === categorySlug,
    );
  }

  if (queryText && queryText.trim()) {
    const q = queryText.toLowerCase().trim();
    list = list.filter(
      (p) =>
        p.titleEn.toLowerCase().includes(q) ||
        p.titleBn.toLowerCase().includes(q) ||
        p.descEn.toLowerCase().includes(q) ||
        p.descBn.toLowerCase().includes(q) ||
        p.brandName.toLowerCase().includes(q),
    );
  }

  if (filters?.brandSlug) {
    list = list.filter((p) => p.brandSlug === filters.brandSlug);
  }

  if (filters?.minPriceMinor && !isNaN(Number(filters.minPriceMinor))) {
    const minP = BigInt(filters.minPriceMinor);
    list = list.filter((p) => BigInt(p.priceMinor) >= minP);
  }

  if (filters?.maxPriceMinor && !isNaN(Number(filters.maxPriceMinor))) {
    const maxP = BigInt(filters.maxPriceMinor);
    list = list.filter((p) => BigInt(p.priceMinor) <= maxP);
  }

  if (filters?.sort) {
    switch (filters.sort) {
      case 'price_asc':
        list.sort((a, b) => {
          const diff = BigInt(a.priceMinor) - BigInt(b.priceMinor);
          return diff < 0n ? -1 : diff > 0n ? 1 : 0;
        });
        break;
      case 'price_desc':
        list.sort((a, b) => {
          const diff = BigInt(b.priceMinor) - BigInt(a.priceMinor);
          return diff < 0n ? -1 : diff > 0n ? 1 : 0;
        });
        break;
      case 'bestselling':
        list.sort((a, b) => b.reviewCount - a.reviewCount);
        break;
      case 'trending':
        list.sort((a, b) => b.averageRating * b.reviewCount - a.averageRating * a.reviewCount);
        break;
      case 'newest':
      default:
        // Default list order
        break;
    }
  }

  return list.map((def) => toProductCard(def, isBn));
}

/**
 * Converts a MockProductDef into a ProductCard DTO.
 */
function toProductCard(def: MockProductDef, isBn: boolean): ProductCard {
  const primaryCategory = MOCK_ROOT_CATEGORIES.find((c) => c.slug === def.rootCategorySlug);

  const image: ImageView = {
    url: def.imageUrl,
    thumbnailUrl: def.imageUrl,
    width: 800,
    height: 1000,
    alt: isBn ? def.titleBn : def.titleEn,
    byteSize: 120000,
  };

  const department = def.department || getDepartment(def.rootCategorySlug, def.subCategorySlug);

  return {
    id: def.id,
    slug: def.slug,
    title: isBn ? def.titleBn : def.titleEn,
    brand: {
      id: `brand-${def.brandSlug}`,
      name: def.brandName,
      slug: def.brandSlug,
    },
    primaryCategory: {
      id: primaryCategory?.id || 'cat-root',
      slug: def.rootCategorySlug,
      name: primaryCategory ? (isBn ? primaryCategory.nameBn : primaryCategory.nameEn) : 'Clothing',
    },
    image,
    priceFromMinor: def.priceMinor,
    compareAtMinor: def.compareAtMinor,
    currency: 'BDT',
    inStock: true,
    requiresSize: Boolean(def.options.some((o) => o.code.toLowerCase() === 'size')),
    ratingSummary: {
      averageRating: def.averageRating,
      reviewCount: def.reviewCount,
    },
    // Convenient extended fields for frontend components
    minPriceMinor: def.priceMinor,
    primaryImageUrl: def.imageUrl,
    brandName: def.brandName,
    hasStock: true,
    ratingAverage: def.averageRating,
    reviewCount: def.reviewCount,
    department,
    subCategorySlug: def.subCategorySlug,
    rootCategorySlug: def.rootCategorySlug,
  } as any;
}

/**
 * Returns the full ProductDetail for a given slug.
 */
export function getMockProductDetail(slug: string, locale = 'en'): ProductDetail | null {
  const isBn = locale === 'bn';
  const def = MOCK_PRODUCT_DEFINITIONS.find((p) => p.slug === slug);
  if (!def) return null;

  const card = toProductCard(def, isBn);

  const images: ImageView[] = def.galleryUrls.map((url, idx) => ({
    url,
    thumbnailUrl: url,
    width: 800,
    height: 1000,
    alt: `${card.title} - photo ${idx + 1}`,
    byteSize: 120000,
  }));

  const options = def.options.map((opt, oIdx) => ({
    id: `opt-${def.slug}-${opt.code}`,
    code: opt.code,
    label: isBn ? opt.labelBn : opt.labelEn,
    values: opt.values.map((v, vIdx) => ({
      id: `val-${opt.code}-${v.code}`,
      code: v.code,
      label: isBn ? v.labelBn : v.labelEn,
      sortOrder: vIdx + 1,
    })),
  }));

  // Build variants
  const variants: PublicVariant[] = [];
  if (def.options.length > 0) {
    const firstOpt = def.options[0];
    for (const val of firstOpt.values) {
      variants.push({
        id: `var-${def.slug}-${val.code}`,
        sku: `SKU-${def.slug.substring(0, 10).toUpperCase()}-${val.code.toUpperCase()}`,
        options: [{ code: firstOpt.code, valueCode: val.code, label: isBn ? val.labelBn : val.labelEn }],
        priceMinor: def.priceMinor,
        compareAtMinor: def.compareAtMinor,
        available: true,
        weightGrams: 350,
      });
    }
  } else {
    variants.push({
      id: `var-${def.slug}-standard`,
      sku: `SKU-${def.slug.substring(0, 12).toUpperCase()}-STD`,
      options: [],
      priceMinor: def.priceMinor,
      compareAtMinor: def.compareAtMinor,
      available: true,
      weightGrams: 200,
    });
  }

  // Related products from same category
  const related = MOCK_PRODUCT_DEFINITIONS.filter(
    (p) => p.rootCategorySlug === def.rootCategorySlug && p.id !== def.id,
  )
    .slice(0, 4)
    .map((p) => toProductCard(p, isBn));

  return {
    ...card,
    requiresSize: Boolean(def.options.some((o) => o.code.toLowerCase() === 'size')),
    description: isBn ? def.descBn : def.descEn,
    material: def.specifications['Fabric'] || def.specifications['Material'] || null,
    specifications: def.specifications,
    images: images.length > 0 ? images : (card.image ? [card.image] : []),
    options,
    variants,
    relatedProducts: related,
    seo: {
      title: `${card.title} | B2C ClothMart`,
      description: isBn ? def.descBn : def.descEn,
      primaryKeyword: def.rootCategorySlug,
      secondaryKeywords: [def.brandName, 'online shopping bangladesh'],
    },
    video: null,
  };
}

