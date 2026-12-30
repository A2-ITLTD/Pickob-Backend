import mongoose from "mongoose";

const PaymentProvidersSchema = new mongoose.Schema(
  {
    stripe: {
      enabled: { type: Boolean, default: false },
      publicKey: { type: String },
    },
    razorpay: {
      enabled: { type: Boolean, default: false },
      keyId: { type: String },
    },
  },
  { _id: false },
);

const SocialLinkSchema = new mongoose.Schema(
  {
    url: { type: String, default: "" },
    enabled: { type: Boolean, default: true },
  },
  { _id: false },
);

const PolicyItemSchema = new mongoose.Schema(
  {
    type: { type: String, default: "qa" },
    question: { type: String, default: "" },
    answer: { type: String, default: "" },
  },
  { _id: false },
);

const PolicySectionSchema = new mongoose.Schema(
  {
    heading: { type: String, default: "" },
    content: { type: String, default: "" },
  },
  { _id: false },
);

// About Us items can be either a paragraph block (heading/content) or a
// Q&A block (question/answer) — `type` decides which fields apply.
const AboutItemSchema = new mongoose.Schema(
  {
    type: { type: String, enum: ["paragraph", "qa"], default: "paragraph" },
    heading: { type: String, default: "" },
    content: { type: String, default: "" },
    question: { type: String, default: "" },
    answer: { type: String, default: "" },
  },
  { _id: false },
);

// One weekday's chatbot availability.
//   mode "off"    → widget hidden all day
//   mode "allday" → widget shown all day
//   mode "range"  → shown between start & end (end < start ⇒ wraps past midnight,
//                   e.g. 17:00→09:00 means 5 PM through 9 AM next morning)
const ChatbotDaySchema = new mongoose.Schema(
  {
    mode: { type: String, enum: ["off", "allday", "range"], default: "range" },
    start: { type: String, default: "17:00" }, // "HH:MM", 24-hour
    end: { type: String, default: "09:00" },
  },
  { _id: false },
);

// Default: Sun–Thu evening→morning (5 PM–9 AM), Fri & Sat all day. Index 0 = Sun.
function defaultChatbotDays() {
  const range = { mode: "range", start: "17:00", end: "09:00" };
  const allDay = { mode: "allday", start: "00:00", end: "23:59" };
  return [range, range, range, range, range, allDay, allDay];
}

const SettingsSchema = new mongoose.Schema({
  // Support chatbot availability (all in Bangladesh time, Asia/Dhaka).
  chatbotSchedule: {
    enabled: { type: Boolean, default: true }, // master on/off
    days: { type: [ChatbotDaySchema], default: defaultChatbotDays },
  },

  // Floating chat launcher config (the round Messenger-style button + its
  // 3-option popup). Admin-configurable from Settings → Chat Widget; the public
  // widget reads these at runtime via /api/admin/top-banner.
  //   enabled              → master on/off for the whole launcher
  //   facebookMessengerUrl → e.g. https://m.me/yourpage (blank hides the button)
  //   whatsappNumber       → digits only, e.g. 8801XXXXXXXXX (blank hides it)
  //   sessionTtlMinutes    → idle minutes before the in-site chat asks for
  //                          name + number again; same number resumes the old
  //                          thread, a different number starts a fresh one
  chatWidget: {
    enabled: { type: Boolean, default: true },
    facebookMessengerUrl: { type: String, default: "" },
    whatsappNumber: { type: String, default: "" },
    sessionTtlMinutes: { type: Number, default: 60 },
  },
  // Product description page layout controls (admin-configurable from
  // Settings → Product Page Layout; read publicly via /api/admin/top-banner).
  //   showRelatedProducts / showRecentlyViewed → master on/off per section
  //   *Position → where the section renders on the product page:
  //     "before_description" → right after the info tabs, before the
  //                            detailed description blocks
  //     "after_description"  → immediately after the detailed description
  //     "bottom"             → at the very bottom of the page
  productPageLayout: {
    showRelatedProducts: { type: Boolean, default: true },
    relatedProductsPosition: {
      type: String,
      enum: ["before_description", "after_description", "bottom"],
      default: "before_description",
    },
    showRecentlyViewed: { type: Boolean, default: true },
    recentlyViewedPosition: {
      type: String,
      enum: ["before_description", "after_description", "bottom"],
      default: "bottom",
    },
  },
  storeName: { type: String, default: "Pickob" },
  storeEmail: { type: String, default: "" },
  footerInfo: {
    phone: { type: String, default: "" },
    email: { type: String, default: "" },
    address: { type: String, default: "" },
  },
  contactInfo: {
    phone: { type: String, default: "" },
    email: { type: String, default: "" },
    address: { type: String, default: "" },
  },
  supportInfo: {
    phone: { type: String, default: "" },
    email: { type: String, default: "" },
  },
  socialLinks: {
    facebook: { type: SocialLinkSchema, default: () => ({}) },
    instagram: { type: SocialLinkSchema, default: () => ({}) },
    twitter: { type: SocialLinkSchema, default: () => ({}) },
    tiktok: { type: SocialLinkSchema, default: () => ({}) },
    youtube: { type: SocialLinkSchema, default: () => ({}) },
  },
  taxPercent: { type: Number, default: 0 },
  lowStockThreshold: { type: Number, default: 5 },
  defaultShipping: { type: Number, default: 0 },
  paymentProviders: { type: PaymentProvidersSchema, default: () => ({}) },
  cloudinaryFolder: { type: String, default: "Pickob/products" },
  topBannerEnabled: { type: Boolean, default: false },
  topBannerHtml: { type: String, default: "" },
  topBannerConfig: {
    imageUrl: { type: String, default: "" },
    linkUrl: { type: String, default: "" },
    bgColor: { type: String, default: "" },
    text: { type: String, default: "" },
    height: { type: String, default: "" },
  },
  adsenseEnabled: { type: Boolean, default: false },
  adsensePublisherId: { type: String, default: "" },
  adsenseSlot: { type: String, default: "" },
  websiteLogo: {
    public_id: { type: String, default: "" },
    url: { type: String, default: "" },
    width: { type: Number },
    height: { type: Number },
    format: { type: String, default: "" },
  },
  favicon: {
    public_id: { type: String, default: "" },
    url: { type: String, default: "" },
    width: { type: Number },
    height: { type: Number },
    format: { type: String, default: "" },
  },
  megaMenuTags: [
    {
      name: { type: String, trim: true },
      href: { type: String, trim: true },
      icon: { type: String, trim: true },
      color: { type: String, trim: true },
      isActive: { type: Boolean, default: true },
      order: { type: Number, default: 0 },
    },
  ],
  productBadgeOptions: [
    {
      key: { type: String, trim: true, lowercase: true },
      label: { type: String, trim: true },
      color: { type: String, trim: true },
    },
  ],
  shipmentConfig: {
    pickupAddress: { type: String, default: "" },
    defaultCourierSlug: { type: String, default: "pathao" },
    bookSetsStatus: { type: String, default: "shipped" },
  },
  mobileBanking: {
    bkash: {
      enabled: { type: Boolean, default: false },
      merchantNumber: { type: String, default: "" },
      appKey: { type: String, default: "" },
      appSecret: { type: String, default: "" },
      username: { type: String, default: "" },
      password: { type: String, default: "" },
      mode: { type: String, enum: ["sandbox", "live"], default: "sandbox" },
    },
    nagad: {
      enabled: { type: Boolean, default: false },
      merchantNumber: { type: String, default: "" },
      merchantId: { type: String, default: "" },
      merchantKey: { type: String, default: "" },
      mode: { type: String, enum: ["sandbox", "live"], default: "sandbox" },
    },
    rocket: {
      enabled: { type: Boolean, default: false },
      merchantNumber: { type: String, default: "" },
      apiKey: { type: String, default: "" },
      mode: { type: String, enum: ["sandbox", "live"], default: "sandbox" },
    },
  },
  facebookPixel: {
    pixelId: { type: String, default: "" },
    accessToken: { type: String, default: "" },
    testEventCode: { type: String, default: "" },
    browserSideTracking: { type: Boolean, default: true },
    serverSideTracking: { type: Boolean, default: false },
    active: { type: Boolean, default: false },
    installed: { type: Boolean, default: false },
  },
  googleTagManager: {
    containerId: { type: String, default: "" },
    active: { type: Boolean, default: false },
    installed: { type: Boolean, default: false },
  },
  googleAnalytics4: {
    measurementId: { type: String, default: "" },
    active: { type: Boolean, default: false },
    installed: { type: Boolean, default: false },
  },
  fakeOrderProtection: {
    phoneOrder: {
      enabled: { type: Boolean, default: true },
      limitDuration: { type: Number, default: 5 },
      limitDurationUnit: { type: String, default: "minutes" },
      blocklist: { type: String, default: "" },
    },
    ipOrder: {
      enabled: { type: Boolean, default: true },
      limitDuration: { type: Number, default: 5 },
      limitDurationUnit: { type: String, default: "minutes" },
      blocklist: { type: String, default: "" },
    },
    deviceOrder: {
      enabled: { type: Boolean, default: true },
      limitDuration: { type: Number, default: 5 },
      limitDurationUnit: { type: String, default: "minutes" },
    },
    active: { type: Boolean, default: false },
    installed: { type: Boolean, default: false },
  },
  tiktokPixel: {
    pixelId: { type: String, default: "" },
    accessToken: { type: String, default: "" },
    testEventCode: { type: String, default: "" },
    active: { type: Boolean, default: false },
    installed: { type: Boolean, default: false },
  },
  googleAdsense: {
    publisherId: { type: String, default: "" },
    adSlotId: { type: String, default: "" },
    autoAds: { type: Boolean, default: false },
    active: { type: Boolean, default: false },
    installed: { type: Boolean, default: false },
    pageSettings: {
      homepage: { type: Boolean, default: true },
      productPage: { type: Boolean, default: true },
      categoryPage: { type: Boolean, default: true },
      blogPage: { type: Boolean, default: true },
    },
  },
  customCode: {
    headerCode: { type: String, default: "" },
    bodyCode: { type: String, default: "" },
    footerCode: { type: String, default: "" },
    active: { type: Boolean, default: true },
  },
  footerLinks: {
    quickLinks: [
      {
        label: { type: String, default: "" },
        href: { type: String, default: "" },
        _id: false,
      },
    ],
    customerService: [
      {
        label: { type: String, default: "" },
        href: { type: String, default: "" },
        _id: false,
      },
    ],
  },
  policyContent: {
    shipping: { type: [PolicyItemSchema], default: [] },
    warranty: { type: [PolicyItemSchema], default: [] },
    return: { type: [PolicyItemSchema], default: [] },
    faq: { type: [PolicyItemSchema], default: [] },
    privacy: { type: [PolicySectionSchema], default: [] },
    terms: { type: [PolicySectionSchema], default: [] },
    about: { type: [AboutItemSchema], default: [] },
  },
  updatedAt: { type: Date, default: Date.now },
});

SettingsSchema.pre("save", function () {
  this.updatedAt = Date.now();
});

export default mongoose.models.Setting ||
  mongoose.model("Setting", SettingsSchema);
