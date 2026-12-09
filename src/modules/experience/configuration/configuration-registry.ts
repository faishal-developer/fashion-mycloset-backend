import type { ConfigurationSchemaDefinition } from './configuration.types.js';

export const MAX_CONFIGURATION_PAYLOAD_BYTES = 64 * 1024; // 64 KiB
export const MAX_HOMEPAGE_GRAPH_BYTES = 256 * 1024; // 256 KiB
export const MAX_HOMEPAGE_SECTIONS = 50;
export const MAX_HOMEPAGE_TARGETS = 2000;
export const MAX_HOMEPAGE_SECTION_PRESENTATION_BYTES = 2 * 1024; // 2 KiB

export const CANONICAL_CONFIGURATION_REGISTRY: Record<
  string,
  ConfigurationSchemaDefinition
> = {
  business_identity: {
    key: 'business_identity',
    currentSchemaVersion: 1,
    maxByteSize: MAX_CONFIGURATION_PAYLOAD_BYTES,
    permissions: {
      view: ['content.view'],
      edit: ['content.edit'],
      publish: ['content.publish'],
    },
    defaultPayload: {
      name: 'b2cClothMart',
      tagline: {
        bn: 'সেরা পোশাকের অনলাইন ঠিকানা',
        en: 'Premium Apparel & Lifestyle',
      },
      contact: {
        email: 'support@example.com',
        phone: '+8801700000000',
        address: 'Dhaka, Bangladesh',
      },
      socialLinks: [
        { platform: 'facebook', url: 'https://facebook.com/b2cClothMart' },
      ],
      trustBadges: ['100% Authentic', 'Cash on Delivery', 'Easy 7-day Return'],
    },
  },

  public_copy: {
    key: 'public_copy',
    currentSchemaVersion: 1,
    maxByteSize: MAX_CONFIGURATION_PAYLOAD_BYTES,
    permissions: {
      view: ['content.view'],
      edit: ['content.edit'],
      publish: ['content.publish'],
    },
    defaultPayload: {
      'header.search_placeholder': {
        bn: 'পণ্য খুঁজুন...',
        en: 'Search products...',
      },
      'cart.empty_message': {
        bn: 'আপনার কার্ট খালি রয়েছে',
        en: 'Your cart is empty',
      },
      'checkout.cod_notice': {
        bn: 'ক্যাশ অন ডেলিভারি প্রযোজ্য',
        en: 'Cash on delivery available',
      },
    },
  },

  policies: {
    key: 'policies',
    currentSchemaVersion: 1,
    maxByteSize: MAX_CONFIGURATION_PAYLOAD_BYTES,
    permissions: {
      view: ['content.view'],
      edit: ['content.edit'],
      publish: ['content.publish'],
    },
    defaultPayload: {
      delivery: {
        title: { bn: 'ডেলিভারি নীতিমালা', en: 'Delivery Policy' },
        body: {
          bn: 'ঢাকা সিটির মধ্যে ২-৩ কার্যদিবস এবং ঢাকার বাইরে ৩-৫ কার্যদিবসের মধ্যে ডেলিভারি সম্পন্ন হয়।',
          en: 'Delivery takes 2-3 business days inside Dhaka and 3-5 business days outside Dhaka.',
        },
      },
      return: {
        title: { bn: 'রিটার্ন নীতিমালা', en: 'Return Policy' },
        body: {
          bn: 'পণ্য প্রাপ্তির ৭ দিনের মধ্যে অব্যবহৃত অবস্থায় রিটার্ন গ্রহণযোগ্য।',
          en: 'Returns are accepted within 7 days of delivery in unused condition.',
        },
      },
      privacy: {
        title: { bn: 'গোপনীয়তা নীতিমালা', en: 'Privacy Policy' },
        body: {
          bn: 'আমরা আপনার ব্যক্তিগত তথ্যের গোপনীয়তা রক্ষা করতে প্রতিশ্রুতিবদ্ধ।',
          en: 'We are committed to safeguarding your personal data privacy.',
        },
      },
      terms: {
        title: { bn: 'শর্তাবলী', en: 'Terms & Conditions' },
        body: {
          bn: 'আমাদের প্ল্যাটফর্ম ব্যবহারের সাধারণ নিয়ম ও শর্তাবলী।',
          en: 'General terms and conditions for using our shopping platform.',
        },
      },
      about: {
        title: { bn: 'আমাদের সম্পর্কে', en: 'About Us' },
        body: {
          bn: 'আমরা বাংলাদেশের শীর্ষস্থানীয় ফ্যাশন ও লাইফস্টাইল ই-কমার্স প্ল্যাটফর্ম।',
          en: 'We are a leading lifestyle and fashion e-commerce platform in Bangladesh.',
        },
      },
      contact: {
        title: { bn: 'যোগাযোগ', en: 'Contact Us' },
        body: {
          bn: 'যেকোনো অনুসন্ধানের জন্য আমাদের সাপোর্ট সেন্টারে যোগাযোগ করুন।',
          en: 'Reach out to our customer care team for any inquiries.',
        },
      },
    },
  },

  navigation: {
    key: 'navigation',
    currentSchemaVersion: 1,
    maxByteSize: MAX_CONFIGURATION_PAYLOAD_BYTES,
    permissions: {
      view: ['content.view'],
      edit: ['content.edit'],
      publish: ['content.publish'],
    },
    defaultPayload: {
      entries: [
        {
          label: { bn: 'পোশাক', en: 'Clothing' },
          path: '/catalog/categories/clothing',
        },
        {
          label: { bn: 'ব্যাগ', en: 'Bags' },
          path: '/catalog/categories/bags',
        },
        {
          label: { bn: 'শিশু পণ্য', en: 'Baby Products' },
          path: '/catalog/categories/baby-products',
        },
        {
          label: { bn: 'জুয়েলারি', en: 'Jewellery' },
          path: '/catalog/categories/jewellery-imitation-gold',
        },
      ],
    },
  },

  theme: {
    key: 'theme',
    currentSchemaVersion: 1,
    maxByteSize: MAX_CONFIGURATION_PAYLOAD_BYTES,
    permissions: {
      view: ['content.view'],
      edit: ['content.edit'],
      publish: ['content.publish'],
    },
    defaultPayload: {
      colors: {
        primary: '#1E40AF',
        secondary: '#0F766E',
        background: '#FFFFFF',
        text: '#111827',
        accent: '#F59E0B',
      },
      fontFamily: 'Inter',
      fontScale: 1.0,
      borderRadius: 8,
      themeMode: 'light',
    },
  },

  homepage: {
    key: 'homepage',
    currentSchemaVersion: 1,
    maxByteSize: MAX_CONFIGURATION_PAYLOAD_BYTES,
    permissions: {
      view: ['content.view'],
      edit: ['content.edit'],
      publish: ['content.publish'],
    },
    defaultPayload: {
      headerBanner: true,
      heroLayout: 'standard',
      accentColor: '#1E40AF',
    },
  },

  notification_templates: {
    key: 'notification_templates',
    currentSchemaVersion: 1,
    maxByteSize: MAX_CONFIGURATION_PAYLOAD_BYTES,
    permissions: {
      view: ['content.view', 'engagement.manage'],
      edit: ['content.edit', 'engagement.manage'],
      publish: ['content.publish', 'engagement.manage'],
    },
    defaultPayload: {
      templates: [
        {
          key: 'customer_registration_otp',
          channel: 'sms',
          body: {
            bn: 'আপনার যাচাইকরণ কোড হলো {{otpCode}}। এটি ৫ মিনিটের জন্য কার্যকর থাকবে।',
            en: 'Your verification code is {{otpCode}}. Valid for 5 minutes.',
          },
          allowedVariables: ['otpCode'],
        },
        {
          key: 'password_reset_otp',
          channel: 'sms',
          body: {
            bn: 'পাসওয়ার্ড রিসেট কোড: {{otpCode}}। কাউকে বলবেন না।',
            en: 'Password reset code: {{otpCode}}. Do not share with anyone.',
          },
          allowedVariables: ['otpCode'],
        },
        {
          key: 'order_placed_confirmation',
          channel: 'sms',
          body: {
            bn: 'আপনার অর্ডার {{orderNumber}} গৃহীত হয়েছে। মোট: {{payableTotal}} টাকা।',
            en: 'Your order {{orderNumber}} has been placed. Total: {{payableTotal}} BDT.',
          },
          allowedVariables: ['orderNumber', 'payableTotal', 'customerName'],
        },
        {
          key: 'order_shipped_notification',
          channel: 'sms',
          body: {
            bn: 'অর্ডার {{orderNumber}} পাঠানো হয়েছে। ট্র্যাকিং: {{trackingNumber}}।',
            en: 'Order {{orderNumber}} has shipped. Tracking: {{trackingNumber}}.',
          },
          allowedVariables: ['orderNumber', 'trackingNumber', 'courierName'],
        },
        {
          key: 'order_delivered_notification',
          channel: 'sms',
          body: {
            bn: 'অর্ডার {{orderNumber}} সফলভাবে ডেলিভারি সম্পন্ন হয়েছে। সাথে থাকার জন্য ধন্যবাদ!',
            en: 'Order {{orderNumber}} was delivered successfully. Thank you for shopping with us!',
          },
          allowedVariables: ['orderNumber', 'customerName'],
        },
      ],
    },
  },

  support_hours: {
    key: 'support_hours',
    currentSchemaVersion: 1,
    maxByteSize: MAX_CONFIGURATION_PAYLOAD_BYTES,
    permissions: {
      view: ['content.view'],
      edit: ['content.edit'],
      publish: ['content.publish'],
    },
    defaultPayload: {
      timezone: 'Asia/Dhaka',
      weeklySchedule: [
        { dayOfWeek: 0, open: '09:00', close: '21:00', isClosed: false },
        { dayOfWeek: 1, open: '09:00', close: '21:00', isClosed: false },
        { dayOfWeek: 2, open: '09:00', close: '21:00', isClosed: false },
        { dayOfWeek: 3, open: '09:00', close: '21:00', isClosed: false },
        { dayOfWeek: 4, open: '09:00', close: '21:00', isClosed: false },
        { dayOfWeek: 5, open: '09:00', close: '21:00', isClosed: false },
        { dayOfWeek: 6, open: '09:00', close: '21:00', isClosed: false },
      ],
      holidays: [],
      estimatedResponseTimeText: {
        bn: 'সাধারণত ২ ঘণ্টার মধ্যে উত্তর দেওয়া হয়',
        en: 'Typically replies within 2 hours',
      },
    },
  },

  support_offline_notice: {
    key: 'support_offline_notice',
    currentSchemaVersion: 1,
    maxByteSize: MAX_CONFIGURATION_PAYLOAD_BYTES,
    permissions: {
      view: ['content.view'],
      edit: ['content.edit'],
      publish: ['content.publish'],
    },
    defaultPayload: {
      active: true,
      notice: {
        bn: 'আমরা বর্তমানে অফলাইনে আছি। অনুগ্রহ করে মেসেজ রেখে যান, খোলার পর দ্রুত যোগাযোগ করা হবে।',
        en: 'We are currently offline. Please leave a message and we will respond during business hours.',
      },
    },
  },

  canned_replies: {
    key: 'canned_replies',
    currentSchemaVersion: 1,
    maxByteSize: MAX_CONFIGURATION_PAYLOAD_BYTES,
    permissions: {
      view: ['content.view'],
      edit: ['content.edit'],
      publish: ['content.publish'],
    },
    defaultPayload: {
      replies: [
        {
          id: 'greeting',
          title: 'Welcome Greeting',
          content: {
            bn: 'আসসালামু আলাইকুম, কীভাবে আপনাকে সহায়তা করতে পারি?',
            en: 'Hello! How may we assist you today?',
          },
        },
        {
          id: 'delivery_query',
          title: 'Delivery Time Query',
          content: {
            bn: 'আমাদের সাধারণ ডেলিভারি সময় ঢাকা সিটিতে ২-৩ দিন এবং ঢাকার বাইরে ৩-৫ দিন।',
            en: 'Standard delivery takes 2-3 business days inside Dhaka and 3-5 days nationwide.',
          },
        },
      ],
    },
  },

  'diagnostics.logging': {
    key: 'diagnostics.logging',
    currentSchemaVersion: 1,
    maxByteSize: MAX_CONFIGURATION_PAYLOAD_BYTES,
    permissions: {
      view: ['diagnostics.view'],
      edit: ['diagnostics.manage'],
      publish: ['diagnostics.manage'],
    },
    defaultPayload: {
      logLevel: 'info',
      sampleRate: 1.0,
      redactPii: true,
    },
  },

  'settings.maintenance': {
    key: 'settings.maintenance',
    currentSchemaVersion: 1,
    maxByteSize: MAX_CONFIGURATION_PAYLOAD_BYTES,
    permissions: {
      view: ['settings.view'],
      edit: ['settings.manage'],
      publish: ['settings.manage'],
    },
    defaultPayload: {
      maintenanceMode: false,
      notice: {
        bn: 'প্ল্যাটফর্মটি বর্তমানে রক্ষণাবেক্ষণে রয়েছে। কিছুক্ষণ পর আবার চেষ্টা করুন।',
        en: 'The store is temporarily undergoing scheduled maintenance. Please check back shortly.',
      },
    },
  },

  'jobs.maintenance_window': {
    key: 'jobs.maintenance_window',
    currentSchemaVersion: 1,
    maxByteSize: MAX_CONFIGURATION_PAYLOAD_BYTES,
    permissions: {
      view: ['jobs.view'],
      edit: ['jobs.manage'],
      publish: ['jobs.manage'],
    },
    defaultPayload: {
      startHour: 3,
      endHour: 7,
      timezone: 'Asia/Dhaka',
    },
  },
};
