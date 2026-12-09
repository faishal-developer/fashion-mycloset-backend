/**
 * Approved Delivery Dictionary Data for Bangladesh
 * Official administrative districts and mapped delivery areas with postal codes.
 * Conforms to API SPECIFICATION.md §§ 4.1, 4.2.
 */

export interface RawDistrict {
  code: string;
  nameEn: string;
  nameBn: string;
  division: string;
}

export interface RawArea {
  code: string;
  nameEn: string;
  nameBn: string;
  districtCode: string;
  postalCode?: string;
}

export const APPROVED_DISTRICTS: RawDistrict[] = [
  // Dhaka Division
  { code: 'BD-13', nameEn: 'Dhaka', nameBn: 'ঢাকা', division: 'Dhaka' },
  { code: 'BD-18', nameEn: 'Gazipur', nameBn: 'গাজীপুর', division: 'Dhaka' },
  {
    code: 'BD-40',
    nameEn: 'Narayanganj',
    nameBn: 'নারায়ণগঞ্জ',
    division: 'Dhaka',
  },
  { code: 'BD-42', nameEn: 'Narsingdi', nameBn: 'নরসিংদী', division: 'Dhaka' },
  { code: 'BD-59', nameEn: 'Tangail', nameBn: 'টাঙ্গাইল', division: 'Dhaka' },
  {
    code: 'BD-26',
    nameEn: 'Kishoreganj',
    nameBn: 'কিশোরগঞ্জ',
    division: 'Dhaka',
  },
  {
    code: 'BD-33',
    nameEn: 'Manikganj',
    nameBn: 'মানিকগঞ্জ',
    division: 'Dhaka',
  },
  {
    code: 'BD-35',
    nameEn: 'Munshiganj',
    nameBn: 'মুন্সিগঞ্জ',
    division: 'Dhaka',
  },
  { code: 'BD-17', nameEn: 'Faridpur', nameBn: 'ফরিদপুর', division: 'Dhaka' },
  {
    code: 'BD-20',
    nameEn: 'Gopalganj',
    nameBn: 'গোপালগঞ্জ',
    division: 'Dhaka',
  },
  {
    code: 'BD-32',
    nameEn: 'Madaripur',
    nameBn: 'মাদারীপুর',
    division: 'Dhaka',
  },
  { code: 'BD-53', nameEn: 'Rajbari', nameBn: 'রাজবাড়ী', division: 'Dhaka' },
  {
    code: 'BD-56',
    nameEn: 'Shariatpur',
    nameBn: 'শরীয়তপুর',
    division: 'Dhaka',
  },

  // Chittagong Division
  {
    code: 'BD-15',
    nameEn: 'Chittagong',
    nameBn: 'চট্টগ্রাম',
    division: 'Chittagong',
  },
  {
    code: 'BD-10',
    nameEn: 'Coxs Bazar',
    nameBn: 'কক্সবাজার',
    division: 'Chittagong',
  },
  {
    code: 'BD-12',
    nameEn: 'Comilla',
    nameBn: 'কুমিল্লা',
    division: 'Chittagong',
  },
  { code: 'BD-16', nameEn: 'Feni', nameBn: 'ফেনী', division: 'Chittagong' },
  {
    code: 'BD-07',
    nameEn: 'Brahmanbaria',
    nameBn: 'ব্রাহ্মণবাড়িয়া',
    division: 'Chittagong',
  },
  {
    code: 'BD-09',
    nameEn: 'Chandpur',
    nameBn: 'চাঁদপুর',
    division: 'Chittagong',
  },
  {
    code: 'BD-38',
    nameEn: 'Noakhali',
    nameBn: 'নোয়াখালী',
    division: 'Chittagong',
  },
  {
    code: 'BD-31',
    nameEn: 'Lakshmipur',
    nameBn: 'লক্ষ্মীপুর',
    division: 'Chittagong',
  },
  {
    code: 'BD-28',
    nameEn: 'Khagrachhari',
    nameBn: 'খাগড়াছড়ি',
    division: 'Chittagong',
  },
  {
    code: 'BD-51',
    nameEn: 'Rangamati',
    nameBn: 'রাঙ্গামাটি',
    division: 'Chittagong',
  },
  {
    code: 'BD-01',
    nameEn: 'Bandarban',
    nameBn: 'বান্দরবান',
    division: 'Chittagong',
  },

  // Rajshahi Division
  {
    code: 'BD-54',
    nameEn: 'Rajshahi',
    nameBn: 'রাজশাহী',
    division: 'Rajshahi',
  },
  { code: 'BD-04', nameEn: 'Bogra', nameBn: 'বগুড়া', division: 'Rajshahi' },
  { code: 'BD-48', nameEn: 'Pabna', nameBn: 'পাবনা', division: 'Rajshahi' },
  {
    code: 'BD-58',
    nameEn: 'Sirajganj',
    nameBn: 'সিরাজগঞ্জ',
    division: 'Rajshahi',
  },
  { code: 'BD-43', nameEn: 'Natore', nameBn: 'নাটোর', division: 'Rajshahi' },
  { code: 'BD-36', nameEn: 'Naogaon', nameBn: 'নওগাঁ', division: 'Rajshahi' },
  {
    code: 'BD-11',
    nameEn: 'Chapai Nawabganj',
    nameBn: 'চাঁপাইনবাবগঞ্জ',
    division: 'Rajshahi',
  },
  {
    code: 'BD-24',
    nameEn: 'Joypurhat',
    nameBn: 'জয়পুরহাট',
    division: 'Rajshahi',
  },

  // Khulna Division
  { code: 'BD-27', nameEn: 'Khulna', nameBn: 'খুলনা', division: 'Khulna' },
  { code: 'BD-23', nameEn: 'Jessore', nameBn: 'যশোর', division: 'Khulna' },
  { code: 'BD-29', nameEn: 'Kushtia', nameBn: 'কুষ্টিয়া', division: 'Khulna' },
  {
    code: 'BD-57',
    nameEn: 'Satkhira',
    nameBn: 'সাতক্ষীরা',
    division: 'Khulna',
  },
  { code: 'BD-05', nameEn: 'Bagerhat', nameBn: 'বাগেরহাট', division: 'Khulna' },
  { code: 'BD-22', nameEn: 'Jhenaidah', nameBn: 'ঝিনাইদহ', division: 'Khulna' },
  {
    code: 'BD-14',
    nameEn: 'Chuadanga',
    nameBn: 'চুয়াডাঙ্গা',
    division: 'Khulna',
  },
  { code: 'BD-34', nameEn: 'Magura', nameBn: 'মাগুরা', division: 'Khulna' },
  { code: 'BD-37', nameEn: 'Narail', nameBn: 'নড়াইল', division: 'Khulna' },
  { code: 'BD-30', nameEn: 'Meherpur', nameBn: 'মেহেরপুর', division: 'Khulna' },

  // Sylhet Division
  { code: 'BD-60', nameEn: 'Sylhet', nameBn: 'সিলেট', division: 'Sylhet' },
  {
    code: 'BD-39',
    nameEn: 'Moulvibazar',
    nameBn: 'মৌলভীবাজার',
    division: 'Sylhet',
  },
  { code: 'BD-21', nameEn: 'Habiganj', nameBn: 'হবিগঞ্জ', division: 'Sylhet' },
  {
    code: 'BD-62',
    nameEn: 'Sunamganj',
    nameBn: 'সুনামগঞ্জ',
    division: 'Sylhet',
  },

  // Barisal Division
  { code: 'BD-06', nameEn: 'Barisal', nameBn: 'বরিশাল', division: 'Barisal' },
  { code: 'BD-03', nameEn: 'Bhola', nameBn: 'ভোলা', division: 'Barisal' },
  {
    code: 'BD-49',
    nameEn: 'Patuakhali',
    nameBn: 'পটুয়াখালী',
    division: 'Barisal',
  },
  {
    code: 'BD-50',
    nameEn: 'Pirojpur',
    nameBn: 'পিরোজপুর',
    division: 'Barisal',
  },
  { code: 'BD-02', nameEn: 'Barguna', nameBn: 'বরগুনা', division: 'Barisal' },
  {
    code: 'BD-25',
    nameEn: 'Jhalokati',
    nameBn: 'ঝালকাঠি',
    division: 'Barisal',
  },

  // Rangpur Division
  { code: 'BD-55', nameEn: 'Rangpur', nameBn: 'রংপুর', division: 'Rangpur' },
  {
    code: 'BD-19',
    nameEn: 'Dinajpur',
    nameBn: 'দিনাজপুর',
    division: 'Rangpur',
  },
  {
    code: 'BD-47',
    nameEn: 'Nilphamari',
    nameBn: 'নীলফামারী',
    division: 'Rangpur',
  },
  {
    code: 'BD-46',
    nameEn: 'Kurigram',
    nameBn: 'কুড়িগ্রাম',
    division: 'Rangpur',
  },
  {
    code: 'BD-52',
    nameEn: 'Gaibandha',
    nameBn: 'গাইবান্ধা',
    division: 'Rangpur',
  },
  {
    code: 'BD-61',
    nameEn: 'Thakurgaon',
    nameBn: 'ঠাকুরগাঁও',
    division: 'Rangpur',
  },
  {
    code: 'BD-45',
    nameEn: 'Panchagarh',
    nameBn: 'পঞ্চগড়',
    division: 'Rangpur',
  },
  {
    code: 'BD-44',
    nameEn: 'Lalmonirhat',
    nameBn: 'লালমনিরহাট',
    division: 'Rangpur',
  },

  // Mymensingh Division
  {
    code: 'BD-41',
    nameEn: 'Mymensingh',
    nameBn: 'ময়মনসিংহ',
    division: 'Mymensingh',
  },
  {
    code: 'BD-25-JML',
    nameEn: 'Jamalpur',
    nameBn: 'জামালপুর',
    division: 'Mymensingh',
  },
  {
    code: 'BD-44-NET',
    nameEn: 'Netrokona',
    nameBn: 'নেত্রকোণা',
    division: 'Mymensingh',
  },
  {
    code: 'BD-57-SHR',
    nameEn: 'Sherpur',
    nameBn: 'শেরপুর',
    division: 'Mymensingh',
  },
];

export const APPROVED_AREAS: RawArea[] = [
  // Dhaka (BD-13)
  {
    code: 'BD-13-DHANMONDI',
    nameEn: 'Dhanmondi',
    nameBn: 'ধানমন্ডি',
    districtCode: 'BD-13',
    postalCode: '1205',
  },
  {
    code: 'BD-13-GULSHAN',
    nameEn: 'Gulshan',
    nameBn: 'গুলশান',
    districtCode: 'BD-13',
    postalCode: '1212',
  },
  {
    code: 'BD-13-BANANI',
    nameEn: 'Banani',
    nameBn: 'বনানী',
    districtCode: 'BD-13',
    postalCode: '1213',
  },
  {
    code: 'BD-13-MIRPUR',
    nameEn: 'Mirpur',
    nameBn: 'মিরপুর',
    districtCode: 'BD-13',
    postalCode: '1216',
  },
  {
    code: 'BD-13-UTTARA',
    nameEn: 'Uttara',
    nameBn: 'উত্তরা',
    districtCode: 'BD-13',
    postalCode: '1230',
  },
  {
    code: 'BD-13-MOHAMMADPUR',
    nameEn: 'Mohammadpur',
    nameBn: 'মোহাম্মদপুর',
    districtCode: 'BD-13',
    postalCode: '1207',
  },
  {
    code: 'BD-13-MOTIJHEEL',
    nameEn: 'Motijheel',
    nameBn: 'মতিঝিল',
    districtCode: 'BD-13',
    postalCode: '1000',
  },
  {
    code: 'BD-13-BASHUNDHARA',
    nameEn: 'Bashundhara R/A',
    nameBn: 'বসুন্ধরা আ/এ',
    districtCode: 'BD-13',
    postalCode: '1229',
  },
  {
    code: 'BD-13-OLD-DHAKA',
    nameEn: 'Old Dhaka',
    nameBn: 'পুরান ঢাকা',
    districtCode: 'BD-13',
    postalCode: '1100',
  },
  {
    code: 'BD-13-RAMNA',
    nameEn: 'Ramna',
    nameBn: 'রমনা',
    districtCode: 'BD-13',
    postalCode: '1217',
  },
  {
    code: 'BD-13-KHILGAON',
    nameEn: 'Khilgaon',
    nameBn: 'খিলগাঁও',
    districtCode: 'BD-13',
    postalCode: '1219',
  },
  {
    code: 'BD-13-BADDA',
    nameEn: 'Badda',
    nameBn: 'বাড্ডা',
    districtCode: 'BD-13',
    postalCode: '1214',
  },
  {
    code: 'BD-13-SAVAR',
    nameEn: 'Savar',
    nameBn: 'সাভার',
    districtCode: 'BD-13',
    postalCode: '1340',
  },
  {
    code: 'BD-13-KERANIGANJ',
    nameEn: 'Keraniganj',
    nameBn: 'কেরানীগঞ্জ',
    districtCode: 'BD-13',
    postalCode: '1310',
  },

  // Gazipur (BD-18)
  {
    code: 'BD-18-GAZIPUR-SADAR',
    nameEn: 'Gazipur Sadar',
    nameBn: 'গাজীপুর সদর',
    districtCode: 'BD-18',
    postalCode: '1700',
  },
  {
    code: 'BD-18-TONGI',
    nameEn: 'Tongi',
    nameBn: 'টঙ্গী',
    districtCode: 'BD-18',
    postalCode: '1710',
  },
  {
    code: 'BD-18-KALIAKAIR',
    nameEn: 'Kaliakair',
    nameBn: 'কালিয়াকৈর',
    districtCode: 'BD-18',
    postalCode: '1750',
  },

  // Narayanganj (BD-40)
  {
    code: 'BD-40-NARAYANGANJ-SADAR',
    nameEn: 'Narayanganj Sadar',
    nameBn: 'নারায়ণগঞ্জ সদর',
    districtCode: 'BD-40',
    postalCode: '1400',
  },
  {
    code: 'BD-40-FATULLAH',
    nameEn: 'Fatullah',
    nameBn: 'ফতুল্লা',
    districtCode: 'BD-40',
    postalCode: '1420',
  },
  {
    code: 'BD-40-SIDDHIRGANJ',
    nameEn: 'Siddhirganj',
    nameBn: 'সিদ্ধিরগঞ্জ',
    districtCode: 'BD-40',
    postalCode: '1430',
  },

  // Chittagong (BD-15)
  {
    code: 'BD-15-AGRABAD',
    nameEn: 'Agrabad',
    nameBn: 'আগ্রাবাদ',
    districtCode: 'BD-15',
    postalCode: '4100',
  },
  {
    code: 'BD-15-GEC',
    nameEn: 'GEC Circle',
    nameBn: 'জিইসি মোড়',
    districtCode: 'BD-15',
    postalCode: '4000',
  },
  {
    code: 'BD-15-NASIRABAD',
    nameEn: 'Nasirabad',
    nameBn: 'নাসিরাবাদ',
    districtCode: 'BD-15',
    postalCode: '4203',
  },
  {
    code: 'BD-15-HALISHAHAR',
    nameEn: 'Halishahar',
    nameBn: 'হালিশহর',
    districtCode: 'BD-15',
    postalCode: '4216',
  },
  {
    code: 'BD-15-PANCHLAISH',
    nameEn: 'Panchlaish',
    nameBn: 'পাঁচলাইশ',
    districtCode: 'BD-15',
    postalCode: '4203',
  },
  {
    code: 'BD-15-KOTWALI',
    nameEn: 'Kotwali',
    nameBn: 'কোতোয়ালী',
    districtCode: 'BD-15',
    postalCode: '4000',
  },

  // Sylhet (BD-60)
  {
    code: 'BD-60-SYLHET-SADAR',
    nameEn: 'Sylhet Sadar',
    nameBn: 'সিলেট সদর',
    districtCode: 'BD-60',
    postalCode: '3100',
  },
  {
    code: 'BD-60-ZINDABAZAR',
    nameEn: 'Zindabazar',
    nameBn: 'জিন্দাবাজার',
    districtCode: 'BD-60',
    postalCode: '3100',
  },
  {
    code: 'BD-60-AMBORKHANA',
    nameEn: 'Amborkhana',
    nameBn: 'আম্বরখানা',
    districtCode: 'BD-60',
    postalCode: '3100',
  },

  // Rajshahi (BD-54)
  {
    code: 'BD-54-RAJSHAHI-SADAR',
    nameEn: 'Rajshahi Sadar',
    nameBn: 'রাজশাহী সদর',
    districtCode: 'BD-54',
    postalCode: '6000',
  },
  {
    code: 'BD-54-BOALIA',
    nameEn: 'Boalia',
    nameBn: 'বোয়ালিয়া',
    districtCode: 'BD-54',
    postalCode: '6100',
  },
  {
    code: 'BD-54-MOTIHAR',
    nameEn: 'Motihar',
    nameBn: 'মতিহার',
    districtCode: 'BD-54',
    postalCode: '6205',
  },

  // Khulna (BD-27)
  {
    code: 'BD-27-KHULNA-SADAR',
    nameEn: 'Khulna Sadar',
    nameBn: 'খুলনা সদর',
    districtCode: 'BD-27',
    postalCode: '9100',
  },
  {
    code: 'BD-27-SONADANGA',
    nameEn: 'Sonadanga',
    nameBn: 'সোনাডাঙ্গা',
    districtCode: 'BD-27',
    postalCode: '9000',
  },
  {
    code: 'BD-27-KHALISPUR',
    nameEn: 'Khalispur',
    nameBn: 'খালিশপুর',
    districtCode: 'BD-27',
    postalCode: '9202',
  },

  // Barisal (BD-06)
  {
    code: 'BD-06-BARISAL-SADAR',
    nameEn: 'Barisal Sadar',
    nameBn: 'বরিশাল সদর',
    districtCode: 'BD-06',
    postalCode: '8200',
  },
  {
    code: 'BD-06-KOTWALI',
    nameEn: 'Kotwali',
    nameBn: 'কোতোয়ালী',
    districtCode: 'BD-06',
    postalCode: '8200',
  },

  // Rangpur (BD-55)
  {
    code: 'BD-55-RANGPUR-SADAR',
    nameEn: 'Rangpur Sadar',
    nameBn: 'রংপুর সদর',
    districtCode: 'BD-55',
    postalCode: '5400',
  },
  {
    code: 'BD-55-MODHUPUR',
    nameEn: 'Modhupur',
    nameBn: 'মধুপুর',
    districtCode: 'BD-55',
    postalCode: '5402',
  },

  // Mymensingh (BD-41)
  {
    code: 'BD-41-MYMENSINGH-SADAR',
    nameEn: 'Mymensingh Sadar',
    nameBn: 'ময়মনসিংহ সদর',
    districtCode: 'BD-41',
    postalCode: '2200',
  },
];
