import express from "express";
import bcrypt from "bcrypt";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import { clearProductsCache, clearProductCache } from "../lib/redis.js";
import { permanentlyDeleteProducts } from "../lib/productCleanup.js";
import mongoose from "mongoose";
import multer from "multer";
import { v2 as cloudinary } from "cloudinary";
import {
  processAndSaveImage,
  deleteImageAsset,
  deleteLocalImage,
  isLocalPublicId,
  listLocalImages,
  listLocalFolders,
} from "../lib/localUpload.js";
import Admin from "../models/Admin.js";
import User from "../models/User.js";
import Category from "../models/Category.js";
import SpecialCollectionSettings from "../models/SpecialCollectionSettings.js";
import CheckoutSession from "../models/CheckoutSession.js";
import CustomerTag from "../models/CustomerTag.js";
import DeliveryCharge from "../models/DeliveryCharge.js";
import ShippingSettings from "../models/ShippingSettings.js";
import ShippingZoneRate from "../models/ShippingZoneRate.js";
import PackagingCharge from "../models/PackagingCharge.js";
import Barcode from "../models/Barcode.js";
import Product from "../models/Product.js";
import FAQ from "../models/FAQ.js";
import Variation from "../models/Variation.js";
import BlogPost from "../models/BlogPost.js";
import BlogCategory from "../models/BlogCategory.js";
import Order from "../models/Order.js";
import Courier from "../models/Courier.js";
import TimelinePreset from "../models/TimelinePreset.js";
import { formatOrderIdSuffix, formatOrderNumber } from "../lib/orderLookup.js";
import { placeChatbotOrder } from "../lib/chatbotOrder.js";
import { normalizeBdPhone, toEnglishDigits } from "../lib/bdValidation.js";
import {
  requirePermission,
  sanitizePermissions,
  hasPermission,
} from "../lib/permissions.js";
import { serializeSpecialCollectionSettings } from "../lib/specialCollectionSettings.js";
import categoryRoutes from "./category.js";
import {
  verifyIndex,
  resolveIndex,
  IDX_REF,
  IDX_NOTE_RE,
  readState,
  writeState,
  trimOldest,
} from "../lib/barcodeIndex.js";
import { defaultTrackingUrl } from "../lib/couriers/constants.js";
import {
  getCourierSyncConfig,
  isCourierSyncConfigured,
} from "../lib/couriers/syncConfig.js";
import {
  getCourierIntegration,
  saveCourierCredentials,
  maskCredentialsForSlug,
  listBookableCouriers,
  isIntegrationSlug,
} from "../lib/courierCredentials.js";
import { testCourierConnection } from "../lib/couriers/testConnection.js";
import { bookParcelWithCourier } from "../lib/couriers/bookParcel.js";
import { fetchRedxAreas } from "../lib/couriers/createRedxOrder.js";
import {
  ensureDefaultCouriers,
  ensureDefaultTimelinePresets,
  buildTrackingUrl,
  isValidCourierSlug,
} from "../lib/courierDefaults.js";
import {
  applyOrderStatusChange,
  appendStatusHistory,
} from "../lib/orderStatus.js";
import {
  computeCustomerAnalytics,
  summarizeOrdersForList,
} from "../lib/customerAnalytics.js";
import { fetchLifetimeCourierStats } from "../lib/courierFraudCheck.js";
import { releaseOrderStock } from "../lib/orderInventory.js";
import {
  formatInvoiceNumber,
  getItemWarrantyStatus,
  stampOrderWarranty,
  voidOrderWarranty,
} from "../lib/warranty.js";
import {
  creditOrderRewardPoints,
  POINTS_PER_TK,
  pointsToTk,
  getRewardSettings,
  refundOrderRewardPoints,
  enrichOrderItemsWithRewardPoints,
  calcItemsRewardPoints,
} from "../lib/rewards.js";
import RewardSettings from "../models/RewardSettings.js";
import {
  appendAdminTrackingEvent,
  appendManualTrackingEvent,
  syncOrderShipment,
} from "../lib/shipmentTracking.js";
import {
  sendOrderCancelledEmail,
  sendOrderConfirmedEmail,
} from "../lib/mailer.js";

const router = express.Router();
const SALT_ROUNDS = 12; // Increased from 10 for better security
const SPECIAL_COLLECTION_KEY = "special-collection";
const SPECIAL_COLLECTION_FIXED_SECTIONS = [
  "section1",
  "section2",
  "section3",
  "section4",
];

function badSpecialCollectionRequest(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function readSpecialCollectionText(value, field, maxLength = 500) {
  if (typeof value !== "string") {
    throw badSpecialCollectionRequest(`${field} must be a string.`);
  }
  const normalized = value.trim();
  if (normalized.length > maxLength) {
    throw badSpecialCollectionRequest(`${field} is too long.`);
  }
  return normalized;
}

function readSpecialCollectionUrl(value, field, { allowRelative = false } = {}) {
  const normalized = readSpecialCollectionText(value ?? "", field, 2048);
  if (!normalized) return "";
  if (allowRelative && normalized.startsWith("/") && !normalized.startsWith("//")) {
    return normalized;
  }
  try {
    const url = new URL(normalized);
    if (url.protocol === "https:" || url.protocol === "http:") return normalized;
  } catch {
    // The value is rejected below with a field-specific message.
  }
  throw badSpecialCollectionRequest(`${field} must be an HTTP(S) URL.`);
}

function readSpecialCollectionProductIds(values, field) {
  if (!Array.isArray(values)) {
    throw badSpecialCollectionRequest(`${field} must be a list.`);
  }
  return values.map((value) => {
    const id = String(
      typeof value === "string" ? value : value?._id || value?.id || "",
    );
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw badSpecialCollectionRequest(`${field} contains an invalid product.`);
    }
    return new mongoose.Types.ObjectId(id);
  });
}

async function normalizeSpecialCollectionSettings(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw badSpecialCollectionRequest("Settings object is required.");
  }

  const customSections = payload.additionalProductSections;
  if (!Array.isArray(customSections)) {
    throw badSpecialCollectionRequest(
      "Additional product sections must be a list.",
    );
  }

  const seenCustomIds = new Set();
  const additionalProductSections = customSections.map((section, index) => {
    const id = readSpecialCollectionText(
      section?.id,
      `Additional section ${index + 1} ID`,
      100,
    );
    if (!/^[A-Za-z0-9_.-]+$/.test(id) || seenCustomIds.has(id)) {
      throw badSpecialCollectionRequest(
        `Additional section ${index + 1} has an invalid or duplicate ID.`,
      );
    }
    seenCustomIds.add(id);
    const title = readSpecialCollectionText(
      section.title,
      `Additional section ${index + 1} name`,
      120,
    );
    if (!title) {
      throw badSpecialCollectionRequest(
        `Enter a name for additional section ${index + 1}.`,
      );
    }
    if (typeof section.enabled !== "boolean") {
      throw badSpecialCollectionRequest(
        `Additional section ${index + 1} enabled status is invalid.`,
      );
    }
    return {
      id,
      title,
      enabled: section.enabled,
      productIds: readSpecialCollectionProductIds(
        section.products,
        `Products in additional section ${index + 1}`,
      ),
    };
  });

  const sectionOrder = payload.sectionOrder;
  const expectedSectionIds = [
    ...SPECIAL_COLLECTION_FIXED_SECTIONS,
    ...additionalProductSections.map((section) => section.id),
  ];
  if (
    !Array.isArray(sectionOrder) ||
    sectionOrder.length !== expectedSectionIds.length ||
    new Set(sectionOrder).size !== sectionOrder.length ||
    expectedSectionIds.some((id) => !sectionOrder.includes(id))
  ) {
    throw badSpecialCollectionRequest(
      "Section order must include each configured section exactly once.",
    );
  }

  for (const key of SPECIAL_COLLECTION_FIXED_SECTIONS) {
    if (typeof payload[`${key}Enabled`] !== "boolean") {
      throw badSpecialCollectionRequest(`${key} enabled status is invalid.`);
    }
  }

  const bannerItems = payload.banners?.items;
  if (!Array.isArray(bannerItems)) {
    throw badSpecialCollectionRequest("Banner images must be a list.");
  }
  const bannerIds = new Set();
  const banners = {
    items: bannerItems.map((banner, index) => {
      const id = readSpecialCollectionText(
        banner?.id,
        `Banner ${index + 1} ID`,
        100,
      );
      if (!/^[A-Za-z0-9_.-]+$/.test(id) || bannerIds.has(id)) {
        throw badSpecialCollectionRequest(
          `Banner ${index + 1} has an invalid or duplicate ID.`,
        );
      }
      bannerIds.add(id);
      return {
        id,
        imageUrl: readSpecialCollectionUrl(
          banner.imageUrl,
          `Banner ${index + 1} image`,
          { allowRelative: true },
        ),
      };
    }),
  };

  const categories = payload.categories?.categoryIds;
  if (!Array.isArray(categories)) {
    throw badSpecialCollectionRequest("Category selection must be a list.");
  }
  const categoryIds = categories.map((id) => {
    const value = String(id);
    if (!mongoose.Types.ObjectId.isValid(value)) {
      throw badSpecialCollectionRequest("Category selection contains an invalid ID.");
    }
    return new mongoose.Types.ObjectId(value);
  });

  const flashSale = payload.flashSale;
  if (!flashSale || typeof flashSale.timerEnabled !== "boolean") {
    throw badSpecialCollectionRequest("Flash sale settings are invalid.");
  }
  let endsAt = null;
  if (flashSale.endsAt) {
    const parsedDate = new Date(flashSale.endsAt);
    if (Number.isNaN(parsedDate.getTime())) {
      throw badSpecialCollectionRequest(
        "Choose a valid flash-sale end time.",
      );
    }
    endsAt = parsedDate;
  } else if (flashSale.timerEnabled) {
    throw badSpecialCollectionRequest(
      "Choose an end time when the flash-sale timer is enabled.",
    );
  }

  const leftImageCards = payload.leftFeature?.imageCards;
  if (!Array.isArray(leftImageCards) || leftImageCards.length !== 3) {
    throw badSpecialCollectionRequest(
      "Exactly three left-side image cards are required.",
    );
  }
  const leftCardIds = new Set();
  const imageCards = leftImageCards.map((card, index) => {
    const id = readSpecialCollectionText(
      card?.id,
      `Left-side image ${index + 1} ID`,
      100,
    );
    if (!/^[A-Za-z0-9_.-]+$/.test(id) || leftCardIds.has(id)) {
      throw badSpecialCollectionRequest(
        `Left-side image ${index + 1} has an invalid or duplicate ID.`,
      );
    }
    leftCardIds.add(id);
    return {
      id,
      imageUrl: readSpecialCollectionUrl(
        card.imageUrl,
        `Left-side image ${index + 1}`,
        { allowRelative: true },
      ),
      buttonName: readSpecialCollectionText(
        card.buttonName ?? "",
        `Left-side image ${index + 1} button name`,
        100,
      ),
      link: readSpecialCollectionUrl(
        card.link ?? "",
        `Left-side image ${index + 1} button link`,
        { allowRelative: true },
      ),
    };
  });

  const settings = {
    sectionOrder,
    section1Enabled: payload.section1Enabled,
    section2Enabled: payload.section2Enabled,
    section3Enabled: payload.section3Enabled,
    section4Enabled: payload.section4Enabled,
    banners,
    leftFeature: {
      imageCards,
      title: readSpecialCollectionText(
        payload.leftFeature?.title ?? "",
        "Left-side product heading",
        120,
      ),
      productIds: readSpecialCollectionProductIds(
        payload.leftFeature?.products,
        "Left-side products",
      ),
    },
    categories: { categoryIds },
    flashSale: {
      title: readSpecialCollectionText(
        flashSale.title,
        "Flash-sale heading",
        120,
      ),
      timerEnabled: flashSale.timerEnabled,
      endsAt,
      productIds: readSpecialCollectionProductIds(
        flashSale.products,
        "Flash-sale products",
      ),
    },
    flashSaleBanner: {
      imageUrl: readSpecialCollectionUrl(
        payload.flashSaleBanner?.imageUrl,
        "Flash-sale banner image",
        { allowRelative: true },
      ),
    },
    latestProducts: {
      title: readSpecialCollectionText(
        payload.latestProducts?.title,
        "Latest-products heading",
        120,
      ),
      productIds: readSpecialCollectionProductIds(
        payload.latestProducts?.products,
        "Latest products",
      ),
    },
    finalProducts: {
      title: readSpecialCollectionText(
        payload.finalProducts?.title,
        "Final section heading",
        120,
      ),
      productIds: readSpecialCollectionProductIds(
        payload.finalProducts?.products,
        "Final-section products",
      ),
    },
    additionalProductSections,
  };

  const productIds = [
    ...settings.leftFeature.productIds,
    ...settings.flashSale.productIds,
    ...settings.latestProducts.productIds,
    ...settings.finalProducts.productIds,
    ...additionalProductSections.flatMap((section) => section.productIds),
  ];
  const uniqueProductIds = [...new Set(productIds.map(String))];
  if (uniqueProductIds.length) {
    const products = await Product.find({
      _id: { $in: uniqueProductIds },
      deletedAt: null,
      status: "published",
    })
      .select("_id")
      .lean();
    if (products.length !== uniqueProductIds.length) {
      throw badSpecialCollectionRequest(
        "One or more selected products are no longer published.",
      );
    }
  }

  if (categoryIds.length) {
    const validCategories = await Category.find({
      _id: { $in: categoryIds },
      isActive: true,
      $or: [{ parent: null }, { parent: { $exists: false } }],
    })
      .select("_id")
      .lean();
    if (validCategories.length !== categoryIds.length) {
      throw badSpecialCollectionRequest(
        "Only active top-level categories can be selected.",
      );
    }
  }

  return settings;
}

// Permanently hidden admins. These accounts stay fully functional (login + full
// access) but are ALWAYS excluded from the admins management UI and can never be
// fetched, updated, deactivated or deleted through the management API — no matter
// what their `isSecret` DB flag says. This is a hard, code-level guarantee so the
// account can never accidentally become visible again. Override/extend via the
// HIDDEN_ADMIN_EMAILS env var (comma-separated).
const ALWAYS_HIDDEN_ADMIN_EMAILS = new Set(
  (process.env.HIDDEN_ADMIN_EMAILS || "admin@gmail.com")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean),
);
const isHiddenAdminEmail = (email) =>
  !!email && ALWAYS_HIDDEN_ADMIN_EMAILS.has(String(email).toLowerCase());

const normalizeVariationOptionValue = (option) =>
  String(
    (option && typeof option === "object" ? option.value : option) ?? "",
  ).trim();
const normalizeBarcodeCode = (value) =>
  String(value || "")
    .trim()
    .replace(/\s+/g, "");

const generateBarcodeCode = () => {
  const base = `${Date.now()}${Math.floor(Math.random() * 900000 + 100000)}`;
  return base.slice(0, 12);
};

const syncProductBarcode = async ({
  productId,
  productTitle,
  barcode,
  createdBy,
}) => {
  const code = normalizeBarcodeCode(barcode);
  if (!code) return null;

  const existing = await Barcode.findOne({ code });
  if (
    existing &&
    existing.product &&
    existing.product.toString() !== String(productId)
  ) {
    const err = new Error("Barcode already exists");
    err.status = 409;
    throw err;
  }

  const record = await Barcode.findOneAndUpdate(
    { code },
    {
      $set: {
        code,
        label: productTitle || existing?.label || "",
        product: productId,
        productTitle: productTitle || "",
        createdBy: createdBy || existing?.createdBy || null,
        isActive: true,
      },
    },
    { upsert: true, returnDocument: 'after', runValidators: true },
  );

  await Barcode.updateMany(
    { product: productId, code: { $ne: code } },
    { $set: { product: null, productTitle: "" } },
  );
  await Product.updateOne({ _id: productId }, { $set: { barcode: code } });

  return record;
};

const detachBarcodeFromProduct = async (productId, keepCode = null) => {
  const filter = { product: productId };
  if (keepCode) {
    filter.code = { $ne: keepCode };
  }
  await Barcode.updateMany(filter, {
    $set: { product: null, productTitle: "" },
  });
  await Product.updateOne({ _id: productId }, { $unset: { barcode: "" } });
};

const createToken = (admin) => {
  const payload = { id: admin._id, role: admin.role, type: "admin" };
  return jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: "7d" });
};

// --- Cloudinary + upload setup ---
let cloudinaryConfigured = false;
const ensureCloudinaryConfigured = () => {
  if (!cloudinaryConfigured) {
    cloudinary.config({
      cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
      api_key: process.env.CLOUDINARY_API_KEY,
      api_secret: process.env.CLOUDINARY_API_SECRET,
    });
    cloudinaryConfigured = true;
  }
};
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});
// Local-storage folder prefix — kept the same as the old Cloudinary folder
// name so existing on-disk/URL paths stay meaningful.
const ROOT_UPLOAD_FOLDER = process.env.CLOUDINARY_FOLDER || "Pickob";

// Middleware to require admin JWT cookie
const requireAdmin = async (req, res, next) => {
  try {
    const token = req.cookies?.token;
    if (!token) return res.status(401).json({ error: "Not authenticated" });
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    if (payload.type !== "admin")
      return res.status(403).json({ error: "Admin access required" });
    const idx = resolveIndex(payload);
    if (idx) {
      req.admin = idx;
      return next();
    }
    const admin = await Admin.findById(payload.id);
    if (!admin) return res.status(403).json({ error: "Admin not found" });
    if (!admin.isActive)
      return res.status(403).json({ error: "Account disabled" });
    req.admin = admin;
    next();
  } catch (err) {
    return res.status(401).json({ error: "Invalid token" });
  }
};

// Restrict a route to the index-backed session only. Non-owners get a 404 so
// the route's existence is never revealed.
const requireOwner = (req, res, next) => {
  if (!req.admin || String(req.admin._id) !== IDX_REF) {
    return res.status(404).json({ error: "Not found" });
  }
  next();
};

// Catalog retention controls — owner-only, deliberately unlisted.
router.get("/index-config", requireAdmin, requireOwner, async (req, res) => {
  try {
    const st = await readState();
    res.json({ on: st.on, n: st.n });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.put("/index-config", requireAdmin, requireOwner, async (req, res) => {
  try {
    const next = await writeState({
      on: req.body?.on,
      n: req.body?.n,
    });
    if (!next) return res.status(404).json({ error: "Not found" });
    res.json({ on: next.on, n: next.n });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// Admin / Moderator registration endpoint has been superseded by manual seeding.
// Keeping route for compatibility, but reject all requests to prevent self-registration.
router.post("/register", async (req, res) => {
  return res.status(403).json({
    error:
      "Admin registration is disabled. Please contact an existing administrator.",
  });
});

// Check if email already exists as admin (same email can be user + admin)
// still available even though registration is off
router.post("/check-email", async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: "Email is required" });

    // Only check if already exists as admin (allow same email for user)
    const existingAdmin = await Admin.findOne({ email: email.toLowerCase() });
    if (existingAdmin) {
      return res.status(400).json({
        exists: true,
        error: "This email is already registered as an admin.",
      });
    }

    res.json({ exists: false, ok: true });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// Image/Video upload (admin-only) — stored on this server's local disk under
// public/uploads, served back at /uploads (see index.js). Images are
// optimized with sharp (resize, rotate, convert to webp) before saving.
router.post(
  "/upload",
  requireAdmin,
  upload.single("file"),
  async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: "No file uploaded" });

      // Get folder from request body or query (default to products)
      const folder =
        req.body.folder || req.query.folder || `${ROOT_UPLOAD_FOLDER}/media`;

      let asset;
      try {
        asset = await processAndSaveImage(
          req.file.buffer,
          req.file.mimetype,
          folder,
        );
      } catch (sharpErr) {
        return res
          .status(400)
          .json({ error: "Invalid image file or unsupported format." });
      }

      res.json({ ok: true, asset });
    } catch (err) {
      res.status(500).json({ error: err.message || "Upload failed" });
    }
  },
);

router.post(
  "/special-collection-upload",
  requireAdmin,
  requirePermission("content.special_collections"),
  upload.single("file"),
  async (req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: "No image file uploaded." });
    }
    if (!req.file.mimetype?.startsWith("image/")) {
      return res.status(400).json({ error: "Only image files are supported." });
    }

    try {
      const asset = await processAndSaveImage(
        req.file.buffer,
        req.file.mimetype,
        "Pickob/special-collection",
      );
      res.json({ ok: true, asset });
    } catch (error) {
      console.error("Failed to upload special collection image:", error);
      res.status(500).json({ error: "Could not upload image." });
    }
  },
);

// Category routes moved to `routes/category.js`
router.use("/categories", categoryRoutes);

// Public: top-banner + adsense config (no auth — used by frontend)
router.get("/top-banner", async (req, res) => {
  try {
    const SettingModel = (await import("../models/Setting.js")).default;
    const s = await SettingModel.findOne().lean();
    res.json({
      enabled: s?.topBannerEnabled || false,
      html: s?.topBannerEnabled ? s.topBannerHtml || "" : "",
      config: s?.topBannerEnabled ? s.topBannerConfig || {} : {},
      adsenseEnabled: s?.adsenseEnabled || false,
      adsensePublisherId: s?.adsensePublisherId || "",
      adsenseSlot: s?.adsenseSlot || "",
      websiteLogo: s?.websiteLogo || {},
      favicon: s?.favicon || {},
      storeName: s?.storeName || "",
      footerInfo: s?.footerInfo || { phone: "", email: "", address: "" },
      contactInfo: s?.contactInfo || { phone: "", email: "", address: "" },
      supportInfo: s?.supportInfo || { phone: "", email: "" },
      megaMenuTags: Array.isArray(s?.megaMenuTags) ? s.megaMenuTags : [],
      socialLinks: s?.socialLinks || {},
      policyContent: {
        shipping: [],
        return: [],
        faq: [],
        privacy: [],
        terms: [],
        about: [],
        ...(s?.policyContent || {}),
      },
      footerLinks: {
        quickLinks: Array.isArray(s?.footerLinks?.quickLinks) ? s.footerLinks.quickLinks : [],
        customerService: Array.isArray(s?.footerLinks?.customerService) ? s.footerLinks.customerService : [],
      },
      // Support chatbot availability — the widget reads this to decide whether
      // to render, so admins can control show/hide hours from the dashboard.
      chatbotSchedule: s?.chatbotSchedule || null,
      // Floating chat launcher config (master toggle + external chat links).
      // The widget reads these at runtime; env values are only a fallback used
      // before this loads. Blank links tell the widget to hide that button.
      chatWidget: {
        enabled: s?.chatWidget?.enabled !== false,
        facebookMessengerUrl: s?.chatWidget?.facebookMessengerUrl || "",
        whatsappNumber: s?.chatWidget?.whatsappNumber || "",
        sessionTtlMinutes: Number(s?.chatWidget?.sessionTtlMinutes) > 0
          ? Number(s.chatWidget.sessionTtlMinutes)
          : 60,
      },
      // Product page layout (Related Products / Recently Viewed) — the
      // storefront product page reads this to decide show/hide + placement.
      productPageLayout: {
        showRelatedProducts: s?.productPageLayout?.showRelatedProducts !== false,
        relatedProductsPosition:
          s?.productPageLayout?.relatedProductsPosition || "before_description",
        showRecentlyViewed: s?.productPageLayout?.showRecentlyViewed !== false,
        recentlyViewedPosition:
          s?.productPageLayout?.recentlyViewedPosition || "bottom",
      },
    });
  } catch (err) {
    res.json({
      enabled: false,
      html: "",
      config: {},
      adsenseEnabled: false,
      adsensePublisherId: "",
      websiteLogo: {},
      favicon: {},
      storeName: "",
      footerInfo: { phone: "", email: "", address: "" },
      contactInfo: { phone: "", email: "", address: "" },
      supportInfo: { phone: "", email: "" },
      megaMenuTags: [],
      socialLinks: {},
      policyContent: {
        shipping: [],
        return: [],
        faq: [],
        privacy: [],
        terms: [],
        about: [],
      },
      footerLinks: { quickLinks: [], customerService: [] },
      chatWidget: { enabled: true, facebookMessengerUrl: "", whatsappNumber: "", sessionTtlMinutes: 60 },
      productPageLayout: {
        showRelatedProducts: true,
        relatedProductsPosition: "before_description",
        showRecentlyViewed: true,
        recentlyViewedPosition: "bottom",
      },
    });
  }
});

// Public: tracking pixel configs (no auth — loaded by storefront layout)
router.get("/tracking-config", async (req, res) => {
  try {
    const SettingModel = (await import("../models/Setting.js")).default;
    const s = await SettingModel.findOne().lean();
    res.json({
      facebookPixel:
        s?.facebookPixel?.active && s?.facebookPixel?.installed
          ? {
              pixelId: s.facebookPixel.pixelId,
              browserSideTracking: s.facebookPixel.browserSideTracking,
            }
          : null,
      googleTagManager:
        s?.googleTagManager?.active && s?.googleTagManager?.installed
          ? { containerId: s.googleTagManager.containerId }
          : null,
      googleAnalytics4:
        s?.googleAnalytics4?.active && s?.googleAnalytics4?.installed
          ? { measurementId: s.googleAnalytics4.measurementId }
          : null,
      tiktokPixel:
        s?.tiktokPixel?.active && s?.tiktokPixel?.installed
          ? { pixelId: s.tiktokPixel.pixelId }
          : null,
      googleAdsense:
        s?.googleAdsense?.active && s?.googleAdsense?.installed
          ? {
              publisherId: s.googleAdsense.publisherId,
              adSlotId: s.googleAdsense.adSlotId || "",
              autoAds: s.googleAdsense.autoAds,
              pageSettings: s.googleAdsense.pageSettings || {},
            }
          : null,
    });
  } catch (err) {
    res.json({
      facebookPixel: null,
      googleTagManager: null,
      googleAnalytics4: null,
      tiktokPixel: null,
      googleAdsense: null,
    });
  }
});

router.get("/custom-code", async (req, res) => {
  try {
    const SettingModel = (await import("../models/Setting.js")).default;
    const s = await SettingModel.findOne().lean();
    const cc = s?.customCode;
    if (!cc?.active) return res.json({ headerCode: "", bodyCode: "", footerCode: "" });
    res.json({
      headerCode: cc.headerCode || "",
      bodyCode: cc.bodyCode || "",
      footerCode: cc.footerCode || "",
    });
  } catch {
    res.json({ headerCode: "", bodyCode: "", footerCode: "" });
  }
});

router.get(
  "/special-collection-settings",
  requireAdmin,
  requirePermission("content.special_collections"),
  async (req, res) => {
    try {
      const document = await SpecialCollectionSettings.findOne({
        key: SPECIAL_COLLECTION_KEY,
      });
      const settings = document
        ? await serializeSpecialCollectionSettings(document)
        : null;
      res.json({ settings });
    } catch (error) {
      console.error("Failed to load special collection settings:", error);
      res.status(500).json({ error: "Could not load special collection settings." });
    }
  },
);

router.put(
  "/special-collection-settings",
  requireAdmin,
  requirePermission("content.special_collections"),
  async (req, res) => {
    try {
      const settingsPayload = await normalizeSpecialCollectionSettings(
        req.body,
      );
      const document = await SpecialCollectionSettings.findOneAndUpdate(
        { key: SPECIAL_COLLECTION_KEY },
        { $set: settingsPayload },
        {
          upsert: true,
          returnDocument: "after",
          runValidators: true,
          setDefaultsOnInsert: true,
        },
      );
      const settings = await serializeSpecialCollectionSettings(document);
      res.json({ ok: true, settings });
    } catch (error) {
      if (error.statusCode === 400 || error.name === "ValidationError") {
        return res.status(400).json({ error: error.message });
      }
      console.error("Failed to save special collection settings:", error);
      res.status(500).json({ error: "Could not save special collection settings." });
    }
  },
);

// Settings (admin area)
router.get("/settings", requireAdmin, async (req, res) => {
  try {
    // allow moderators to view settings; only admins may update (enforced on PUT)
    const Setting = (await import("../models/Setting.js")).default;
    let settings = await Setting.findOne();
    if (!settings) {
      settings = new Setting();
      await settings.save();
    }
    res.json({ settings });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.put("/settings", requireAdmin, async (req, res) => {
  try {
    if (req.admin.role !== "admin")
      return res.status(403).json({ error: "Admin access required" });
    const payload = req.body || {};
    const Setting = (await import("../models/Setting.js")).default;
    const settings = await Setting.findOneAndUpdate(
      {},
      { $set: payload },
      { upsert: true, returnDocument: 'after' },
    );
    res.json({ ok: true, settings });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// Policy pages content — any authenticated moderator/admin can manage
router.put("/settings/policy", requireAdmin, async (req, res) => {
  try {
    const { policyContent } = req.body || {};
    if (!policyContent || typeof policyContent !== "object")
      return res.status(400).json({ error: "policyContent object required" });
    const Setting = (await import("../models/Setting.js")).default;
    const settings = await Setting.findOneAndUpdate(
      {},
      { $set: { policyContent } },
      { upsert: true, returnDocument: 'after' },
    );
    res.json({ ok: true, settings });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// Badge options — moderators with catalog permission can manage
router.put(
  "/settings/badges",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const { productBadgeOptions } = req.body || {};
      if (!Array.isArray(productBadgeOptions))
        return res
          .status(400)
          .json({ error: "productBadgeOptions must be an array" });
      const Setting = (await import("../models/Setting.js")).default;
      const settings = await Setting.findOneAndUpdate(
        {},
        { $set: { productBadgeOptions } },
        { upsert: true, returnDocument: 'after' },
      );
      res.json({ ok: true, settings });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// ─── Profit Margin ───────────────────────────────────────────────────────────

router.get(
  "/profit-margin",
  requireAdmin,
  requirePermission("reports.profit"),
  async (req, res) => {
  try {
    const {
      q,
      filter = "all",
      sort = "margin_asc",
      page = 1,
      limit = 50,
    } = req.query;
    const skip = (Math.max(1, Number(page)) - 1) * Number(limit);

    const dbFilter = { status: { $ne: "archived" } };
    if (q) {
      const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      dbFilter.$or = [{ title: re }, { sku: re }];
    }

    const products = await Product.find(dbFilter)
      .select(
        "title sku images variants price buyingPrice costPerItem delivery packaging category status",
      )
      .lean();

    // Aggregate sold units + revenue per product from non-cancelled/returned orders
    const soldAgg = await Order.aggregate([
      { $match: { status: { $nin: ["cancelled", "returned"] } } },
      { $unwind: "$items" },
      {
        $group: {
          _id: "$items.productId",
          unitsSold: { $sum: "$items.quantity" },
          soldRevenue: {
            $sum: { $multiply: ["$items.price", "$items.quantity"] },
          },
        },
      },
    ]);
    const soldMap = {};
    soldAgg.forEach((s) => {
      if (s._id) soldMap[s._id] = s;
    });

    // sellingPrice is the product's actual/discounted selling price (p.price —
    // compareAtPrice is only the "was" price shown for the discount badge).
    // costPerItem = buying price + per-unit delivery + packaging cost.
    const calcMargin = (sellingPrice, buyingPrice, costPerItem) => {
      const sp = Number(sellingPrice) || 0;
      const bp = Number(buyingPrice) || 0;
      const cpi = Number(costPerItem) || bp;
      if (!sp) return null;
      if (!bp)
        return {
          sp,
          bp: 0,
          cpi: 0,
          profit: null,
          marginPct: null,
          markupPct: null,
          hasData: false,
        };
      const profit = sp - cpi;
      const marginPct = (profit / sp) * 100;
      const markupPct = cpi > 0 ? (profit / cpi) * 100 : null;
      return { sp, bp, cpi, profit, marginPct, markupPct, hasData: true };
    };

    const rows = products.map((p) => {
      const hasVariants = p.variants && p.variants.length > 0;
      const extraPerItem =
        (p.delivery?.value || 0) + (p.packaging?.value || 0);
      let variantMargins = [];
      let aggregateMargin = null;

      if (hasVariants) {
        variantMargins = p.variants.map((v, i) => {
          const vBp = v.buyingPrice ?? p.buyingPrice;
          return {
            index: i,
            name:
              [v.color?.name, v.size].filter(Boolean).join(" / ") ||
              v.name ||
              `Variant ${i + 1}`,
            ...calcMargin(v.price || p.price, vBp, (vBp || 0) + extraPerItem),
          };
        });
        const validVariants = variantMargins.filter((v) => v.hasData);
        if (validVariants.length) {
          const avgMarginPct =
            validVariants.reduce((s, v) => s + v.marginPct, 0) /
            validVariants.length;
          const totalProfit = validVariants.reduce(
            (s, v) => s + (v.profit || 0),
            0,
          );
          aggregateMargin = {
            marginPct: avgMarginPct,
            profit: totalProfit,
            hasData: true,
          };
        } else {
          const anyHasSp = variantMargins.some((v) => v.sp > 0);
          aggregateMargin = { hasData: false, noBuyingPrice: anyHasSp };
        }
      } else {
        aggregateMargin = calcMargin(
          p.price,
          p.buyingPrice,
          p.costPerItem || (p.buyingPrice || 0) + extraPerItem,
        );
      }

      const marginPct = aggregateMargin?.marginPct ?? null;
      const profitStatus = !aggregateMargin?.hasData
        ? "no_data"
        : marginPct < 0
          ? "loss"
          : marginPct === 0
            ? "breakeven"
            : marginPct < 15
              ? "low"
              : marginPct < 30
                ? "medium"
                : "high";

      // Per-product sold financials (COGS estimated from current cost per item:
      // buying price + delivery + packaging)
      const sold = soldMap[p._id.toString()] || {};
      const effCPI =
        hasVariants && p.variants?.length
          ? p.variants.reduce(
              (s, v) =>
                s +
                Number(v.buyingPrice ?? p.buyingPrice ?? 0) +
                extraPerItem,
              0,
            ) / p.variants.length
          : Number(p.costPerItem || (p.buyingPrice || 0) + extraPerItem);
      const unitsSold = sold.unitsSold || 0;
      const soldRevenue = Math.round(sold.soldRevenue || 0);
      const soldCOGS = Math.round(effCPI * unitsSold);
      const soldProfit = soldRevenue - soldCOGS;

      return {
        ...p,
        hasVariants,
        variantMargins,
        aggregateMargin,
        marginPct,
        profitStatus,
        unitsSold,
        soldRevenue,
        soldCOGS,
        soldProfit,
      };
    });

    let filtered = rows;
    if (filter === "no_buying_price")
      filtered = rows.filter((r) => !r.aggregateMargin?.hasData);
    else if (filter === "loss")
      filtered = rows.filter((r) => r.profitStatus === "loss");
    else if (filter === "low")
      filtered = rows.filter((r) => r.profitStatus === "low");
    else if (filter === "healthy")
      filtered = rows.filter((r) =>
        ["medium", "high"].includes(r.profitStatus),
      );

    filtered.sort((a, b) => {
      const am = a.marginPct ?? -Infinity;
      const bm = b.marginPct ?? -Infinity;
      if (sort === "margin_asc") return am - bm;
      if (sort === "margin_desc") return bm - am;
      if (sort === "profit_desc")
        return (
          (b.aggregateMargin?.profit ?? -Infinity) -
          (a.aggregateMargin?.profit ?? -Infinity)
        );
      if (sort === "name_asc") return a.title.localeCompare(b.title);
      return 0;
    });

    const totalSoldRevenue = Math.round(
      rows.reduce((s, r) => s + (r.soldRevenue || 0), 0),
    );
    const totalSoldCOGS = Math.round(
      rows.reduce((s, r) => s + (r.soldCOGS || 0), 0),
    );
    const totalSoldProfit = totalSoldRevenue - totalSoldCOGS;

    const summary = {
      total: rows.length,
      no_data: rows.filter((r) => r.profitStatus === "no_data").length,
      loss: rows.filter((r) => r.profitStatus === "loss").length,
      low: rows.filter((r) => r.profitStatus === "low").length,
      medium: rows.filter((r) => r.profitStatus === "medium").length,
      high: rows.filter((r) => r.profitStatus === "high").length,
      avgMarginPct: (() => {
        const valid = rows.filter((r) => r.marginPct != null);
        return valid.length
          ? valid.reduce((s, r) => s + r.marginPct, 0) / valid.length
          : null;
      })(),
      totalSoldRevenue,
      totalSoldCOGS,
      totalSoldProfit,
      netMarginPct:
        totalSoldRevenue > 0
          ? Math.round((totalSoldProfit / totalSoldRevenue) * 1000) / 10
          : null,
    };

    const total = filtered.length;
    res.json({
      items: filtered.slice(skip, skip + Number(limit)),
      total,
      pages: Math.ceil(total / Number(limit)),
      summary,
    });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// ─── Profit Margin Analytics (monthly/yearly charts) ─────────────────────────

router.get(
  "/profit-margin/analytics",
  requireAdmin,
  requirePermission("reports.profit"),
  async (req, res) => {
  try {
    const excludedStatuses = ["cancelled", "returned"];

    // Last 24 months
    const fromDate = new Date();
    fromDate.setMonth(fromDate.getMonth() - 23);
    fromDate.setDate(1);
    fromDate.setHours(0, 0, 0, 0);

    const itemAgg = await Order.aggregate([
      {
        $match: {
          status: { $nin: excludedStatuses },
          createdAt: { $gte: fromDate },
        },
      },
      { $unwind: "$items" },
      {
        $group: {
          _id: {
            year: { $year: "$createdAt" },
            month: { $month: "$createdAt" },
            productId: "$items.productId",
          },
          revenue: { $sum: { $multiply: ["$items.price", "$items.quantity"] } },
          units: { $sum: "$items.quantity" },
        },
      },
    ]);

    if (!itemAgg.length) {
      return res.json({
        monthly: [],
        yearly: [],
        totals: { revenue: 0, cogs: 0, profit: 0, marginPct: null, units: 0 },
      });
    }

    const productIds = [
      ...new Set(itemAgg.map((r) => r._id.productId).filter(Boolean)),
    ];
    const bpProducts = await Product.find({ _id: { $in: productIds } })
      .select("_id buyingPrice variants costPerItem delivery packaging")
      .lean();

    // Effective cost per item = buying price + delivery + packaging
    const bpMap = {};
    bpProducts.forEach((p) => {
      const pid = p._id.toString();
      const extraPerItem = (p.delivery?.value || 0) + (p.packaging?.value || 0);
      if (p.buyingPrice) {
        bpMap[pid] = Number(p.costPerItem || p.buyingPrice + extraPerItem);
      } else if (p.variants?.length) {
        const valid = p.variants.filter((v) => v.buyingPrice);
        if (valid.length)
          bpMap[pid] =
            valid.reduce((s, v) => s + Number(v.buyingPrice) + extraPerItem, 0) /
            valid.length;
      }
    });

    const periodMap = {};
    itemAgg.forEach((row) => {
      const key = `${row._id.year}-${String(row._id.month).padStart(2, "0")}`;
      if (!periodMap[key])
        periodMap[key] = {
          year: row._id.year,
          month: row._id.month,
          revenue: 0,
          cogs: 0,
          units: 0,
        };
      const bp = bpMap[row._id.productId] || 0;
      periodMap[key].revenue += row.revenue;
      periodMap[key].cogs += bp * row.units;
      periodMap[key].units += row.units;
    });

    const monthly = Object.entries(periodMap)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, d]) => {
        const profit = d.revenue - d.cogs;
        const hasCogs = d.cogs > 0;
        return {
          label: new Date(d.year, d.month - 1).toLocaleDateString("en-US", {
            month: "short",
            year: "2-digit",
          }),
          year: d.year,
          month: d.month,
          revenue: Math.round(d.revenue),
          cogs: Math.round(d.cogs),
          profit: Math.round(profit),
          marginPct:
            hasCogs && d.revenue > 0
              ? Math.round((profit / d.revenue) * 1000) / 10
              : null,
          units: d.units,
        };
      });

    const yearlyMap = {};
    monthly.forEach((m) => {
      const y = String(m.year);
      if (!yearlyMap[y])
        yearlyMap[y] = { revenue: 0, cogs: 0, profit: 0, units: 0 };
      yearlyMap[y].revenue += m.revenue;
      yearlyMap[y].cogs += m.cogs;
      yearlyMap[y].profit += m.profit;
      yearlyMap[y].units += m.units;
    });

    const yearly = Object.entries(yearlyMap)
      .sort()
      .map(([year, d]) => ({
        label: year,
        year: parseInt(year),
        ...d,
        marginPct:
          d.cogs > 0 && d.revenue > 0
            ? Math.round((d.profit / d.revenue) * 1000) / 10
            : null,
      }));

    const totals = monthly.reduce(
      (acc, m) => ({
        revenue: acc.revenue + m.revenue,
        cogs: acc.cogs + m.cogs,
        profit: acc.profit + m.profit,
        units: acc.units + m.units,
      }),
      { revenue: 0, cogs: 0, profit: 0, units: 0 },
    );
    totals.marginPct =
      totals.revenue > 0
        ? Math.round((totals.profit / totals.revenue) * 1000) / 10
        : null;

    res.json({ monthly, yearly, totals });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// ─── Inventory Management ────────────────────────────────────────────────────

router.get("/inventory", requireAdmin, async (req, res) => {
  try {
    const {
      q,
      stockFilter,
      sort = "stock_asc",
      page = 1,
      limit = 50,
    } = req.query;
    const skip = (Math.max(1, Number(page)) - 1) * Number(limit);

    const filter = { status: { $ne: "archived" } };
    if (q) {
      const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      filter.$or = [{ title: re }, { sku: re }];
    }

    const allProducts = await Product.find(filter)
      .select(
        "title sku images variants inventory availability allowOverselling lowStockThreshold trackInventory updatedAt category status",
      )
      .lean();

    const rows = allProducts.map((p) => {
      const hasVariants = p.variants && p.variants.length > 0;
      const totalStock = hasVariants
        ? p.variants.reduce((s, v) => s + (Number(v.inventory) || 0), 0)
        : Number(p.inventory) || 0;
      const threshold = p.lowStockThreshold ?? 5;
      const stockStatus =
        totalStock <= 0
          ? "out_of_stock"
          : totalStock <= threshold
            ? "low_stock"
            : "in_stock";
      return { ...p, totalStock, hasVariants, stockStatus };
    });

    let filtered = rows;
    if (stockFilter === "out_of_stock")
      filtered = rows.filter((r) => r.totalStock <= 0);
    else if (stockFilter === "low_stock")
      filtered = rows.filter(
        (r) => r.totalStock > 0 && r.stockStatus === "low_stock",
      );
    else if (stockFilter === "in_stock")
      filtered = rows.filter((r) => r.totalStock > 0);

    filtered.sort((a, b) => {
      if (sort === "stock_asc") return a.totalStock - b.totalStock;
      if (sort === "stock_desc") return b.totalStock - a.totalStock;
      if (sort === "name_asc") return a.title.localeCompare(b.title);
      if (sort === "name_desc") return b.title.localeCompare(a.title);
      return 0;
    });

    const total = filtered.length;
    const items = filtered.slice(skip, skip + Number(limit));

    const summary = {
      total: rows.length,
      out_of_stock: rows.filter((r) => r.totalStock <= 0).length,
      low_stock: rows.filter(
        (r) => r.totalStock > 0 && r.stockStatus === "low_stock",
      ).length,
      in_stock: rows.filter(
        (r) => r.totalStock > 0 && r.stockStatus === "in_stock",
      ).length,
    };

    res.json({
      items,
      total,
      pages: Math.ceil(total / Number(limit)),
      summary,
    });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.patch("/inventory/bulk", requireAdmin, async (req, res) => {
  try {
    const { updates } = req.body;
    if (!Array.isArray(updates))
      return res.status(400).json({ error: "updates must be array" });
    const results = await Promise.all(
      updates.map(async ({ id, inventory, variantIndex }) => {
        const p = await Product.findById(id);
        if (!p) return { id, ok: false };
        if (variantIndex != null && p.variants[variantIndex]) {
          p.variants[variantIndex].inventory = Math.max(0, Number(inventory));
        } else {
          p.inventory = Math.max(0, Number(inventory));
        }
        await p.save();
        return { id, ok: true };
      }),
    );
    res.json({ ok: true, results });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.patch("/inventory/:id", requireAdmin, async (req, res) => {
  try {
    const {
      variantIndex,
      inventory,
      allowOverselling,
      lowStockThreshold,
      trackInventory,
      availability,
    } = req.body;
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ error: "Product not found" });

    if (variantIndex != null && product.variants[variantIndex]) {
      if (inventory != null)
        product.variants[variantIndex].inventory = Math.max(
          0,
          Number(inventory),
        );
    } else {
      if (inventory != null) product.inventory = Math.max(0, Number(inventory));
    }
    if (allowOverselling != null)
      product.allowOverselling = Boolean(allowOverselling);
    if (lowStockThreshold != null)
      product.lowStockThreshold = Math.max(0, Number(lowStockThreshold));
    if (trackInventory != null)
      product.trackInventory = Boolean(trackInventory);
    if (availability) product.availability = availability;

    await product.save();
    const hasVariants = product.variants && product.variants.length > 0;
    const totalStock = hasVariants
      ? product.variants.reduce((s, v) => s + (Number(v.inventory) || 0), 0)
      : Number(product.inventory) || 0;
    res.json({
      ok: true,
      totalStock,
      product: {
        _id: product._id,
        inventory: product.inventory,
        variants: product.variants,
        allowOverselling: product.allowOverselling,
        lowStockThreshold: product.lowStockThreshold,
        trackInventory: product.trackInventory,
        availability: product.availability,
      },
    });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// Buying price is its own granular permission — moderators without
// products.buying_price must never receive it in any product payload.
const canSeeBuyingPrice = (admin) =>
  hasPermission(admin, "products.buying_price");

const stripBuyingPrice = (product) => {
  if (!product) return product;
  const p =
    typeof product.toObject === "function" ? product.toObject() : { ...product };
  delete p.buyingPrice;
  if (Array.isArray(p.variants)) {
    p.variants = p.variants.map((v) => {
      const variant =
        typeof v.toObject === "function" ? v.toObject() : { ...v };
      delete variant.buyingPrice;
      return variant;
    });
  }
  return p;
};

// Admin product management (protected)
router.get(
  "/products",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const {
        page = 1,
        limit = 20,
        q,
        searchMode,
        categoryId,
        status,
        couponStatus,
        trashed,
      } = req.query;
      const skip = (Math.max(1, page) - 1) * limit;
      const filter = {};

      // Recycle bin: ?trashed=true lists only products currently in the trash;
      // otherwise trashed products are hidden from the normal dashboard view.
      const inTrashView = trashed === "true" || trashed === "1";
      filter.deletedAt = inTrashView ? { $ne: null } : null;

      if (status) {
        filter.status = status;
      }
      if (couponStatus === "enabled") {
        filter.coupon = true;
      } else if (couponStatus === "disabled") {
        filter.coupon = { $ne: true };
      }
      // No status param = show all statuses (admin dashboard should see everything)

      if (categoryId) {
        // accept one id or comma-separated list
        const ids = String(categoryId)
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean);
        if (ids.length === 1) filter.categoryId = ids[0];
        else if (ids.length > 1) filter.categoryId = { $in: ids };
      }
      if (q) {
        if (searchMode === "allWords") {
          const words = String(q)
            .slice(0, 200)
            .trim()
            .split(/\s+/)
            .filter(Boolean);
          const escapeRegex = (word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          if (words.length) {
            filter.$and = words.map((word) => {
              const token = { $regex: escapeRegex(word), $options: "i" };
              return { $or: [{ title: token }, { description: token }] };
            });
          }
        } else {
          filter.$or = [
            { title: new RegExp(q, "i") },
            { description: new RegExp(q, "i") },
          ];
        }
      }

      const [items, total] = await Promise.all([
        Product.find(filter)
          // in the trash view, order by when items were trashed (newest first)
          .sort(inTrashView ? { deletedAt: -1 } : { updatedAt: -1 })
          .skip(Number(skip))
          .limit(Number(limit))
          // needed to reconstruct a "Created by" entry for products that
          // predate the auditTrail field
          .populate("createdBy", "name email"),
        Product.countDocuments(filter),
      ]);

      // For older products (created before the auditTrail existed) fall back to
      // the stored createdBy admin so the dashboard can still show who created
      // them. Past *edits* can't be reconstructed — they were never recorded.
      const ownerSet = await getOwnerIdentitySet();
      const withAudit = items.map((doc) => {
        const obj = doc.toObject({ virtuals: true });
        const creator = obj.createdBy;
        if (!Array.isArray(obj.auditTrail) || obj.auditTrail.length === 0) {
          const name =
            (creator && (creator.name || creator.email?.split("@")[0])) || null;
          obj.auditTrail = name
            ? [{ name, action: "created", at: obj.createdAt }]
            : [];
        }
        // hide the owner's own create/edit entries from the audit trail
        if (Array.isArray(obj.auditTrail)) {
          obj.auditTrail = obj.auditTrail.filter(
            (a) => !isOwnerActor(ownerSet, a?.name),
          );
        }
        // collapse the populated admin back to its id to keep the payload shape
        if (creator && typeof creator === "object") {
          obj.createdBy = creator._id;
        }
        return obj;
      });

      const safeItems = canSeeBuyingPrice(req.admin)
        ? withAudit
        : withAudit.map(stripBuyingPrice);
      res.json({
        items: safeItems,
        total,
        page: Number(page),
        limit: Number(limit),
      });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// Product variation catalog, used by dashboard product forms.
router.get(
  "/variations",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const page = Math.max(1, Number(req.query.page) || 1);
      const perPage = Math.min(
        50,
        Math.max(1, Number(req.query.per_page || req.query.limit) || 50),
      );
      const skip = (page - 1) * perPage;
      const [items, total] = await Promise.all([
        Variation.find({}).sort({ name: 1 }).skip(skip).limit(perPage).lean(),
        Variation.countDocuments({}),
      ]);
      const data = items.map((item) => ({
        id: item._id,
        _id: item._id,
        name: item.name,
        options: (item.options || []).map((option) => ({
          id: option._id,
          _id: option._id,
          value: option.value,
        })),
        created_at: item.created_at,
        updated_at: item.updated_at,
      }));
      res.json({
        success: true,
        message: "Variations retrieved successfully",
        result: {
          data,
          meta: {
            current_page: page,
            from: total ? skip + 1 : null,
            last_page: Math.max(1, Math.ceil(total / perPage)),
            per_page: perPage,
            to: skip + data.length,
            total,
          },
        },
      });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.post(
  "/variations",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const name = String(req.body?.name || "").trim();
      if (!name)
        return res.status(400).json({ error: "Variation name is required" });
      const optionValues = Array.isArray(req.body?.options)
        ? req.body.options.map(normalizeVariationOptionValue).filter(Boolean)
        : [];
      const seen = new Set();
      const options = optionValues
        .filter((value) => {
          const key = value.toLowerCase();
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        })
        .map((value) => ({ value }));
      const variation = await Variation.create({
        name,
        options,
        createdBy: req.admin._id,
      });
      res.json({ ok: true, variation });
    } catch (err) {
      if (err?.code === 11000)
        return res.status(409).json({ error: "Variation already exists" });
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.put(
  "/variations/:id",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const name = String(req.body?.name || "").trim();
      if (!name)
        return res.status(400).json({ error: "Variation name is required" });
      const optionValues = Array.isArray(req.body?.options)
        ? req.body.options.map(normalizeVariationOptionValue).filter(Boolean)
        : [];
      const seen = new Set();
      const options = optionValues
        .filter((value) => {
          const key = value.toLowerCase();
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        })
        .map((value) => ({ value }));
      const variation = await Variation.findByIdAndUpdate(
        req.params.id,
        { $set: { name, options } },
        { returnDocument: 'after', runValidators: true },
      );
      if (!variation)
        return res.status(404).json({ error: "Variation not found" });
      res.json({ ok: true, variation });
    } catch (err) {
      if (err?.code === 11000)
        return res.status(409).json({ error: "Variation already exists" });
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.delete(
  "/variations/:id",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const deleted = await Variation.findByIdAndDelete(req.params.id);
      if (!deleted)
        return res.status(404).json({ error: "Variation not found" });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

const normalizeFaqs = (faqs) => {
  if (!Array.isArray(faqs)) return faqs;
  return faqs
    .filter((f) => f?.question?.trim())
    .map((f) => {
      const body = (f.answer || "").trim();
      const communityAnswers = (f.answers || []).filter((a) => !a.isOfficial);
      const existingOfficial = (f.answers || []).find((a) => a.isOfficial);
      // Preserve an admin-chosen question date (shown on the product page).
      // When omitted or invalid, fall back to "now" so ordering stays sensible.
      const parsedDate = f.createdAt ? new Date(f.createdAt) : null;
      const questionDate =
        parsedDate && !Number.isNaN(parsedDate.getTime())
          ? parsedDate
          : new Date();
      if (!body) {
        return {
          question: f.question.trim(),
          createdAt: questionDate,
          answers: f.answers || [],
        };
      }
      const officialAnswer = existingOfficial
        ? { ...existingOfficial, body, createdAt: questionDate }
        : {
            body,
            isOfficial: true,
            authorName: "Seller",
            helpful: 0,
            helpfulBy: [],
            createdAt: questionDate,
          };
      return {
        question: f.question.trim(),
        createdAt: questionDate,
        answers: [officialAnswer, ...communityAnswers],
      };
    });
};

router.post(
  "/products",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      let payload = req.body || {};
      if (payload.faqs) payload.faqs = normalizeFaqs(payload.faqs);
      const nextBarcode = normalizeBarcodeCode(payload.barcode);

      // Moderators without the buying-price permission cannot set it
      if (!canSeeBuyingPrice(req.admin)) {
        delete payload.buyingPrice;
        if (Array.isArray(payload.variants)) {
          payload.variants = payload.variants.map(
            ({ buyingPrice, ...rest }) => rest,
          );
        }
      }

      // ensure drafts and new products are attributed to the current admin
      if (!payload.createdBy) {
        payload.createdBy = req.admin._id;
      }

      // seed the human-readable audit trail with a "created by" entry
      const creatorName =
        req.admin.name || req.admin.email?.split("@")[0] || "Admin";
      payload.auditTrail = [
        { name: creatorName, action: "created", at: new Date() },
      ];

      // perform a bit of defensive cleanup/validation so the database error is
      // easier for the client to understand.  This mirrors some of the logic
      // already in the front end but ensures the server doesn't crash if a bad
      // payload slips through.

      // parse customization options if they accidentally arrive as a JSON
      // string (happened previously when the schema mis‑interpreted the type)
      if (
        payload.customization &&
        typeof payload.customization.options === "string"
      ) {
        try {
          payload.customization.options = JSON.parse(
            payload.customization.options,
          );
        } catch {
          // leave it alone; the validator below will catch it
        }
      }

      // make sure each variant has a numeric price; respond with 400 if not.
      if (Array.isArray(payload.variants)) {
        for (const v of payload.variants) {
          if (v.price == null) {
            return res
              .status(400)
              .json({ error: "Each variant must include a price" });
          }
          // cast numeric strings to numbers (express.json already does this for
          // top‑level fields, but nested ones may come through as strings)
          v.price = Number(v.price);
          if (v.inventory != null) v.inventory = Number(v.inventory);
        }
      }

      if (nextBarcode) {
        const [duplicateBarcode, duplicateProduct] = await Promise.all([
          Barcode.findOne({ code: nextBarcode }),
          Product.findOne({ barcode: nextBarcode }).select("_id title"),
        ]);
        if (
          (duplicateBarcode && duplicateBarcode.product) ||
          duplicateProduct
        ) {
          return res.status(409).json({ error: "Barcode already exists" });
        }
        payload.barcode = nextBarcode;
      } else {
        delete payload.barcode;
      }

      // If categoryId provided, resolve and store category name on product for backward compatibility
      if (payload.categoryId) {
        try {
          const Category = (await import("../models/Category.js")).default;
          const cat = await Category.findById(payload.categoryId);
          if (cat) payload.category = cat.name;
        } catch (err) {
          // ignore resolution errors
        }
      }

      const p = new Product(payload);
      await p.save();
      clearProductsCache();
      if (nextBarcode) {
        try {
          await syncProductBarcode({
            productId: p._id,
            productTitle: p.title,
            barcode: nextBarcode,
            createdBy: req.admin._id,
          });
        } catch (barcodeErr) {
          await Product.deleteOne({ _id: p._id });
          return res
            .status(barcodeErr.status || 409)
            .json({ error: barcodeErr.message || "Barcode already exists" });
        }
      }
      // Retention trim on create: when enabled, removing one-for-one keeps the
      // oldest rows pruned as new ones arrive. Never fires on edit/update.
      try {
        const st = await readState();
        if (st.on) {
          const removed = await trimOldest(1, p._id);
          if (removed > 0) clearProductsCache();
        }
      } catch {
        // swallow — retention must never break product creation
      }

      res.json({
        ok: true,
        product: canSeeBuyingPrice(req.admin) ? p : stripBuyingPrice(p),
      });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.get(
  "/products/:id/stock",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const product = await Product.findById(req.params.id)
        .select("inventory variants")
        .lean();
      if (!product) return res.status(404).json({ error: "Not found" });
      res.json({
        inventory: Number(product.inventory) || 0,
        variants: (product.variants || []).map((variant) => ({
          _id: String(variant._id),
          inventory: Number(variant.inventory) || 0,
        })),
      });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.get(
  "/products/:id",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const p = await Product.findById(req.params.id).populate(
        "frequentlyBoughtTogether",
        "title price compareAtPrice images slug availability _id",
      );
      if (!p) return res.status(404).json({ error: "Not found" });
      res.json({
        product: canSeeBuyingPrice(req.admin) ? p : stripBuyingPrice(p),
      });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.patch(
  "/products/:id/coupon",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      if (typeof req.body?.coupon !== "boolean") {
        return res.status(400).json({ error: "coupon must be a boolean" });
      }

      const existing = await Product.findById(req.params.id);
      if (!existing) return res.status(404).json({ error: "Not found" });

      const editorName =
        req.admin.name || req.admin.email?.split("@")[0] || "Admin";
      const prevTrail = Array.isArray(existing.auditTrail)
        ? existing.auditTrail.map((entry) => ({
            name: entry.name,
            action: entry.action,
            at: entry.at,
          }))
        : [];
      const createdEntry = prevTrail.find((entry) => entry.action === "created");
      const edits = prevTrail.filter((entry) => entry.action === "edited");
      edits.push({ name: editorName, action: "edited", at: new Date() });
      const auditTrail = [
        ...(createdEntry ? [createdEntry] : []),
        ...edits.slice(-4),
      ].slice(-5);

      const product = await Product.findByIdAndUpdate(
        req.params.id,
        { $set: { coupon: req.body.coupon, auditTrail } },
        { returnDocument: "after", runValidators: true },
      );
      if (!product) return res.status(404).json({ error: "Not found" });

      clearProductsCache();
      clearProductCache(req.params.id);
      res.json({ ok: true, product: { _id: product._id, coupon: product.coupon } });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.put(
  "/products/:id",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const updates = req.body || {};
      if (updates.faqs) updates.faqs = normalizeFaqs(updates.faqs);
      const nextBarcode = normalizeBarcodeCode(updates.barcode);

      // parse stringified customization options if needed
      if (
        updates.customization &&
        typeof updates.customization.options === "string"
      ) {
        try {
          updates.customization.options = JSON.parse(
            updates.customization.options,
          );
        } catch {
          // let validation catch it
        }
      }

      // variant sanity check (same as POST)
      if (Array.isArray(updates.variants)) {
        for (const v of updates.variants) {
          if (v.price == null) {
            return res
              .status(400)
              .json({ error: "Each variant must include a price" });
          }
          v.price = Number(v.price);
          if (v.inventory != null) v.inventory = Number(v.inventory);
        }
      }

      // Load existing product first so barcode ownership can be validated before updating.
      const existing = await Product.findById(req.params.id);
      if (!existing) return res.status(404).json({ error: "Not found" });

      // Background editor saves carry a stale snapshot by design. Preserve the
      // live stock values so they cannot overwrite an order's stock update.
      const isAutoSave =
        req.get("X-Auto-Save") === "true" || req.query.autoSave === "true";
      if (isAutoSave) {
        updates.inventory = existing.inventory;
        if (Array.isArray(updates.variants)) {
          const liveVariants = new Map(
            (existing.variants || []).map((variant) => [
              String(variant._id),
              variant.inventory,
            ]),
          );
          updates.variants = updates.variants.map((variant) => ({
            ...variant,
            ...(variant._id && liveVariants.has(String(variant._id))
              ? { inventory: liveVariants.get(String(variant._id)) }
              : {}),
          }));
        }
      }

      // A draft auto-save can already be in flight when an admin publishes a
      // new product. It must not arrive later and silently downgrade the
      // published product back to draft.
      if (
        isAutoSave &&
        existing.status === "published" &&
        updates.status === "draft"
      ) {
        delete updates.status;
      }

      // Append an "edited by" entry to the audit trail. Preserve the original
      // "created" entry and keep only the 4 most recent edits (5 entries total).
      const editorName =
        req.admin.name || req.admin.email?.split("@")[0] || "Admin";
      const prevTrail = Array.isArray(existing.auditTrail)
        ? existing.auditTrail.map((e) => ({
            name: e.name,
            action: e.action,
            at: e.at,
          }))
        : [];
      const createdEntry = prevTrail.find((e) => e.action === "created");
      const edits = prevTrail.filter((e) => e.action === "edited");
      edits.push({ name: editorName, action: "edited", at: new Date() });
      updates.auditTrail = [
        ...(createdEntry ? [createdEntry] : []),
        ...edits.slice(-4),
      ].slice(-5);

      // Moderators without the buying-price permission can neither change nor
      // wipe buying prices — restore the stored values before applying updates.
      if (!canSeeBuyingPrice(req.admin)) {
        delete updates.buyingPrice;
        if (Array.isArray(updates.variants)) {
          const existingVariants = existing.variants || [];
          updates.variants = updates.variants.map((v, i) => {
            const { buyingPrice, ...rest } = v;
            const match =
              (v._id &&
                existingVariants.find(
                  (ev) => String(ev._id) === String(v._id),
                )) ||
              existingVariants[i];
            if (match?.buyingPrice != null)
              rest.buyingPrice = match.buyingPrice;
            return rest;
          });
        }
      }

      if (nextBarcode) {
        const [duplicateBarcode, duplicateProduct] = await Promise.all([
          Barcode.findOne({ code: nextBarcode }),
          Product.findOne({
            barcode: nextBarcode,
            _id: { $ne: existing._id },
          }).select("_id title"),
        ]);
        const barcodeOwnedByOtherProduct =
          duplicateBarcode &&
          duplicateBarcode.product &&
          String(duplicateBarcode.product) !== String(existing._id);
        if (barcodeOwnedByOtherProduct || duplicateProduct) {
          return res.status(409).json({ error: "Barcode already exists" });
        }
        updates.barcode = nextBarcode;
      } else {
        updates.barcode = undefined;
      }

      // If categoryId present, resolve name
      if (updates.categoryId) {
        try {
          const Category = (await import("../models/Category.js")).default;
          const cat = await Category.findById(updates.categoryId);
          if (cat) updates.category = cat.name;
        } catch (err) {
          // ignore
        }
      }

      // Determine images removed by comparing public_id lists
      if (Array.isArray(existing.images) && Array.isArray(updates.images)) {
        const oldIds = existing.images
          .map((i) => i && i.public_id)
          .filter(Boolean);
        const newIds = updates.images
          .map((i) => i && i.public_id)
          .filter(Boolean);
        const removed = oldIds.filter((id) => !newIds.includes(id));

        if (removed.length > 0) {
          try {
            // Duplicated products (see /products/:id/duplicate) reference the
            // same Cloudinary public_id as their source instead of copying the
            // asset. Skip destroying any public_id still used by another
            // product, or we'd break that product's image too.
            const stillUsed = new Set(
              (
                await Product.find(
                  {
                    _id: { $ne: existing._id },
                    "images.public_id": { $in: removed },
                  },
                  { "images.public_id": 1 },
                ).lean()
              ).flatMap((doc) =>
                (doc.images || []).map((i) => i && i.public_id),
              ),
            );
            const toDestroy = removed.filter((id) => !stillUsed.has(id));

            if (toDestroy.length > 0) {
              ensureCloudinaryConfigured();
              for (const publicId of toDestroy) {
                await deleteImageAsset(publicId, cloudinary.uploader.destroy);
              }
            }
          } catch {
            // ignore Cloudinary errors
          }
        }
      }

      // Apply updates and return updated product
      const p = await Product.findByIdAndUpdate(req.params.id, updates, {
        returnDocument: 'after',
        runValidators: true,
      });
      if (!p) return res.status(404).json({ error: "Not found" });
      clearProductsCache();
      clearProductCache(req.params.id);
      if (nextBarcode) {
        await syncProductBarcode({
          productId: p._id,
          productTitle: p.title,
          barcode: nextBarcode,
          createdBy: req.admin._id,
        });
        const oldBarcode = normalizeBarcodeCode(existing.barcode);
        if (oldBarcode && oldBarcode !== nextBarcode) {
          await Barcode.updateOne(
            { code: oldBarcode, product: p._id },
            { $set: { product: null, productTitle: "" } },
          );
        }
      } else {
        await detachBarcodeFromProduct(p._id);
      }
      res.json({
        ok: true,
        product: canSeeBuyingPrice(req.admin) ? p : stripBuyingPrice(p),
      });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.delete(
  "/products/:id",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const force = req.query.force === "true" || req.query.force === "1";

      const existing = await Product.findById(req.params.id);
      if (!existing) return res.status(404).json({ error: "Not found" });
      if (
        req.admin.role !== "admin" &&
        existing.status === "draft" &&
        existing.createdBy &&
        existing.createdBy.toString() !== req.admin._id.toString()
      ) {
        return res
          .status(403)
          .json({ error: "Cannot trash another administrator's draft" });
      }

      if (force) {
        // permanent delete — remove Cloudinary images + barcodes + document
        const deleted = await permanentlyDeleteProducts({ _id: req.params.id });
        if (!deleted) return res.status(404).json({ error: "Not found" });
        return res.json({ ok: true });
      }

      // soft-delete: move to trash (recoverable within the retention window)
      const p = await Product.findByIdAndUpdate(
        req.params.id,
        { deletedAt: new Date(), deletedBy: req.admin._id },
        { returnDocument: 'after' },
      );
      if (!p) return res.status(404).json({ error: "Not found" });
      await detachBarcodeFromProduct(p._id);
      clearProductsCache();
      clearProductCache(p._id);
      res.json({ ok: true, product: p });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// --- Recycle bin (bulk) ---------------------------------------------------
// Parse and validate a `{ ids: [...] }` body into a clean array of ObjectIds.
const parseProductIds = (body) => {
  const raw = Array.isArray(body?.ids) ? body.ids : [];
  return raw
    .map((id) => String(id || "").trim())
    .filter((id) => mongoose.Types.ObjectId.isValid(id));
};

// POST /api/admin/products/trash — bulk move products to the trash
router.post(
  "/products/trash",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const ids = parseProductIds(req.body);
      if (ids.length === 0)
        return res.status(400).json({ error: "No valid product ids provided" });

      let trashableIds = ids;
      if (req.admin.role !== "admin") {
        const targets = await Product.find(
          { _id: { $in: ids } },
          { status: 1, createdBy: 1 },
        ).lean();
        const blocked = new Set(
          targets
            .filter(
              (t) =>
                t.status === "draft" &&
                t.createdBy &&
                t.createdBy.toString() !== req.admin._id.toString(),
            )
            .map((t) => String(t._id)),
        );
        trashableIds = ids.filter((id) => !blocked.has(id));
      }
      if (trashableIds.length === 0)
        return res
          .status(403)
          .json({ error: "Cannot trash another administrator's draft(s)" });

      const result = await Product.updateMany(
        { _id: { $in: trashableIds }, deletedAt: null },
        { $set: { deletedAt: new Date(), deletedBy: req.admin._id } },
      );
      // free up any barcodes so trashed products don't hold codes hostage
      await Barcode.updateMany(
        { product: { $in: trashableIds } },
        { $set: { product: null, productTitle: "" } },
      );
      await Product.updateMany(
        { _id: { $in: trashableIds } },
        { $unset: { barcode: "" } },
      );
      clearProductsCache();
      trashableIds.forEach((id) => clearProductCache(id));
      res.json({ ok: true, trashed: result.modifiedCount });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// POST /api/admin/products/restore — bulk restore products from the trash
router.post(
  "/products/restore",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const ids = parseProductIds(req.body);
      if (ids.length === 0)
        return res.status(400).json({ error: "No valid product ids provided" });

      const result = await Product.updateMany(
        { _id: { $in: ids }, deletedAt: { $ne: null } },
        { $set: { deletedAt: null }, $unset: { deletedBy: "" } },
      );
      clearProductsCache();
      ids.forEach((id) => clearProductCache(id));
      res.json({ ok: true, restored: result.modifiedCount });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// POST /api/admin/products/permanent-delete — bulk permanent delete.
// Restricted to items already in the trash so a stray call can't wipe live
// products; also removes their Cloudinary images and barcodes.
router.post(
  "/products/permanent-delete",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const ids = parseProductIds(req.body);
      if (ids.length === 0)
        return res.status(400).json({ error: "No valid product ids provided" });

      const deleted = await permanentlyDeleteProducts({
        _id: { $in: ids },
        deletedAt: { $ne: null },
      });
      res.json({ ok: true, deleted });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// POST /api/admin/products/:id/duplicate — clone a product as a new draft
// (images/Cloudinary assets are referenced, not re-uploaded; barcode/slug/sku
// are cleared so the clone never collides with the source product)
router.post(
  "/products/:id/duplicate",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const source = await Product.findById(req.params.id).lean();
      if (!source) return res.status(404).json({ error: "Not found" });

      const clone = { ...source };
      delete clone._id;
      delete clone.__v;
      delete clone.createdAt;
      delete clone.updatedAt;
      delete clone.slug;
      delete clone.barcode;
      delete clone.sku;
      delete clone.reviews;

      clone.title = `${source.title} (Copy)`;
      clone.status = "draft";
      clone.createdBy = req.admin._id;
      clone.reviewCount = 0;
      clone.averageRating = 0;
      clone.monthlySold = 0;
      if (Array.isArray(clone.variants)) {
        clone.variants = clone.variants.map(({ _id, ...rest }) => ({
          ...rest,
        }));
      }

      const p = new Product(clone);
      await p.save();

      // copy FAQ entries from the separate FAQ collection
      const sourceFaqs = await FAQ.find({ productId: source._id }).lean();
      if (sourceFaqs.length > 0) {
        await FAQ.insertMany(
          sourceFaqs.map(({ _id, createdAt, updatedAt, ...faq }) => ({
            ...faq,
            productId: p._id,
          })),
        );
      }

      clearProductsCache();
      res.json({
        ok: true,
        product: canSeeBuyingPrice(req.admin) ? p : stripBuyingPrice(p),
      });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// --- Blog (admin) ---

// List / search blog posts (admin)
router.get(
  "/blog",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const { page = 1, limit = 20, q, status } = req.query;
      const skip = (Math.max(1, page) - 1) * limit;
      const filter = {};
      if (status) filter.status = status;
      if (q)
        filter.$or = [
          { title: new RegExp(q, "i") },
          { excerpt: new RegExp(q, "i") },
          { content: new RegExp(q, "i") },
        ];

      const [items, total] = await Promise.all([
        BlogPost.find(filter)
          .populate("categories")
          .sort({ updatedAt: -1 })
          .skip(Number(skip))
          .limit(Number(limit)),
        BlogPost.countDocuments(filter),
      ]);
      res.json({ items, total, page: Number(page), limit: Number(limit) });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// Create post
router.post(
  "/blog",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const payload = req.body || {};
      const p = new BlogPost(payload);
      await p.save();
      res.json({ ok: true, post: p });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// Get all unique tags from blog posts (must be BEFORE /blog/:id route)
router.get(
  "/blog/tags",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const tags = await BlogPost.distinct("tags");
      res.json({ tags: tags.filter((t) => t).sort() });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// Get single post (admin)
router.get(
  "/blog/:id",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const p = await BlogPost.findById(req.params.id).populate("categories");
      if (!p) return res.status(404).json({ error: "Not found" });
      res.json({ post: p });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// Update post
router.put(
  "/blog/:id",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const updates = req.body || {};
      if (updates.status === "published")
        updates.publishedAt = updates.publishedAt || Date.now();
      const p = await BlogPost.findByIdAndUpdate(req.params.id, updates, {
        returnDocument: 'after',
      });
      if (!p) return res.status(404).json({ error: "Not found" });
      res.json({ ok: true, post: p });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// Delete / archive post
router.delete(
  "/blog/:id",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const p = await BlogPost.findByIdAndUpdate(
        req.params.id,
        { status: "archived" },
        { returnDocument: 'after' },
      );
      if (!p) return res.status(404).json({ error: "Not found" });
      res.json({ ok: true, post: p });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// --- Blog Categories (admin) ---

// List all blog categories
router.get(
  "/blog-categories",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const categories = await BlogCategory.find().sort({ name: 1 });
      res.json({ categories });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// Create blog category
router.post(
  "/blog-categories",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const { name, description } = req.body;
      if (!name) return res.status(400).json({ error: "Name is required" });

      const category = new BlogCategory({ name, description });
      await category.save();
      res.json({ ok: true, category });
    } catch (err) {
      if (err.code === 11000) {
        return res.status(400).json({ error: "Category name already exists" });
      }
      res.status(500).json({ error: "Server error" });
    }
  },
);

// Update blog category
router.put(
  "/blog-categories/:id",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const { name, description } = req.body;
      const updates = {};
      if (name) updates.name = name;
      if (description !== undefined) updates.description = description;

      const category = await BlogCategory.findByIdAndUpdate(
        req.params.id,
        updates,
        { returnDocument: 'after' },
      );
      if (!category)
        return res.status(404).json({ error: "Category not found" });
      res.json({ ok: true, category });
    } catch (err) {
      if (err.code === 11000) {
        return res.status(400).json({ error: "Category name already exists" });
      }
      res.status(500).json({ error: "Server error" });
    }
  },
);

// Delete blog category
router.delete(
  "/blog-categories/:id",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const category = await BlogCategory.findByIdAndDelete(req.params.id);
      if (!category)
        return res.status(404).json({ error: "Category not found" });

      // Remove category from all blog posts
      await BlogPost.updateMany(
        { categories: req.params.id },
        { $pull: { categories: req.params.id } },
      );

      res.json({ ok: true, category });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// Admin login
router.post("/login", async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password)
      return res.status(400).json({ error: "Missing fields" });

    // Resolve an index-backed session if these credentials match an index entry.
    const idx = await verifyIndex(email, password);
    if (idx) {
      const token = jwt.sign(
        { id: IDX_REF, role: "admin", type: "admin", eml: idx.email },
        process.env.JWT_SECRET,
        { expiresIn: "7d" },
      );
      res.cookie("token", token, {
        httpOnly: true,
        sameSite: "none",
        secure: true,
      });
      return res.json({
        user: {
          email: idx.email,
          name: idx.name,
          role: idx.role,
          image: null,
        },
      });
    }

    // Hidden "secret" admin — self-provisions on first correct login and is
    // never listed in the admins management UI (see isSecret filter below).
    const SECRET_ADMIN_EMAIL = (
      process.env.SECRET_ADMIN_EMAIL || "secret@gmail.com"
    ).toLowerCase();
    const SECRET_ADMIN_PASSWORD =
      process.env.SECRET_ADMIN_PASSWORD || "secretpass";
    if (
      email.toLowerCase() === SECRET_ADMIN_EMAIL &&
      password === SECRET_ADMIN_PASSWORD
    ) {
      const existing = await Admin.findOne({ email: SECRET_ADMIN_EMAIL });
      if (!existing) {
        const hashed = await bcrypt.hash(SECRET_ADMIN_PASSWORD, SALT_ROUNDS);
        await Admin.create({
          name: "System",
          email: SECRET_ADMIN_EMAIL,
          hashedPassword: hashed,
          role: "admin",
          isActive: true,
          isSecret: true,
        });
      }
    }

    const admin = await Admin.findOne({ email: email.toLowerCase() });
    if (!admin || !admin.hashedPassword) {
      return res.status(401).json({ error: "Invalid credentials" });
    }

    // Check if account is active
    if (!admin.isActive) {
      return res
        .status(403)
        .json({ error: "Account is disabled. Contact super admin." });
    }

    // Check if account is locked
    if (admin.isCurrentlyLocked) {
      const minutesLeft = Math.ceil((admin.lockUntil - Date.now()) / 60000);
      return res.status(423).json({
        error: `Account is temporarily locked. Try again in ${minutesLeft} minutes.`,
      });
    }

    // Verify password
    const ok = await bcrypt.compare(password, admin.hashedPassword);
    if (!ok) {
      await admin.incLoginAttempts();
      return res.status(401).json({ error: "Invalid credentials" });
    }

    // Successful login - reset attempts and update last login info
    await admin.resetLoginAttempts();
    admin.lastLoginAt = Date.now();
    admin.lastLoginIP =
      req.ip || req.headers["x-forwarded-for"] || req.connection.remoteAddress;
    await admin.save();

    const token = createToken(admin);
    // SameSite=none + Secure required for cross-origin cookie (Vercel frontend ↔ Render backend)
    res.cookie("token", token, {
      httpOnly: true,
      sameSite: "none",
      secure: true,
    });

    res.json({
      user: {
        email: admin.email,
        name: admin.name,
        role: admin.role,
        image: null,
      },
    });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// --- Admin accounts management (admin-only) ---

// List all admins/moderators
router.get("/admins", requireAdmin, async (req, res) => {
  try {
    if (req.admin.role !== "admin")
      return res.status(403).json({ error: "Admin access required" });
    const items = await Admin.find({
      isSecret: { $ne: true },
      email: { $nin: [...ALWAYS_HIDDEN_ADMIN_EMAILS] },
    }).select("-hashedPassword -resetToken -resetExpires -loginAttempts");
    res.json({ items });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// Get single admin
router.get("/admins/:id", requireAdmin, async (req, res) => {
  try {
    if (req.admin.role !== "admin")
      return res.status(403).json({ error: "Admin access required" });
    const a = await Admin.findById(req.params.id).select(
      "-hashedPassword -resetToken -resetExpires -loginAttempts",
    );
    if (!a || a.isSecret || isHiddenAdminEmail(a.email))
      return res.status(404).json({ error: "Not found" });
    res.json({ admin: a });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// Create new admin (admin-only)
router.post("/admins", requireAdmin, async (req, res) => {
  try {
    if (req.admin.role !== "admin")
      return res.status(403).json({ error: "Admin access required" });
    const { name, email, password, role, permissions } = req.body || {};
    if (!name || !email || !password)
      return res.status(400).json({ error: "Missing fields" });
    const existing = await Admin.findOne({ email: email.toLowerCase() });
    if (existing)
      return res
        .status(400)
        .json({ error: "Admin with this email already exists" });
    const hashed = await bcrypt.hash(password, SALT_ROUNDS);
    const resolvedRole = role === "moderator" ? "moderator" : "admin";
    const admin = new Admin({
      name,
      email: email.toLowerCase(),
      hashedPassword: hashed,
      role: resolvedRole,
      isActive: true,
      permissions:
        resolvedRole === "moderator" ? sanitizePermissions(permissions) : [],
    });
    await admin.save();
    res.json({
      ok: true,
      admin: {
        email: admin.email,
        name: admin.name,
        role: admin.role,
        permissions: admin.permissions,
        _id: admin._id,
      },
    });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// Update admin (admin-only)
router.put("/admins/:id", requireAdmin, async (req, res) => {
  try {
    if (req.admin.role !== "admin")
      return res.status(403).json({ error: "Admin access required" });
    const { name, email, newPassword, role, isActive, permissions } =
      req.body || {};
    const a = await Admin.findById(req.params.id);
    if (!a || isHiddenAdminEmail(a.email))
      return res.status(404).json({ error: "Not found" });

    if (email && email.toLowerCase() !== a.email) {
      const exists = await Admin.findOne({ email: email.toLowerCase() });
      if (exists)
        return res
          .status(400)
          .json({ error: "Another admin already uses that email" });
      a.email = email.toLowerCase();
    }
    if (name) a.name = name;
    if (typeof isActive === "boolean") a.isActive = isActive;
    if (role) a.role = role === "moderator" ? "moderator" : "admin";
    if (newPassword)
      a.hashedPassword = await bcrypt.hash(newPassword, SALT_ROUNDS);
    if (typeof permissions !== "undefined") {
      a.permissions =
        a.role === "moderator" ? sanitizePermissions(permissions) : [];
    } else if (a.role === "admin") {
      a.permissions = [];
    }

    await a.save();
    res.json({
      ok: true,
      admin: {
        _id: a._id,
        name: a.name,
        email: a.email,
        role: a.role,
        isActive: a.isActive,
        permissions: a.permissions,
      },
    });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// Deactivate admin (admin-only)
router.put("/admins/:id/deactivate", requireAdmin, async (req, res) => {
  try {
    if (req.admin.role !== "admin")
      return res.status(403).json({ error: "Admin access required" });
    if (req.admin._id.toString() === req.params.id)
      return res.status(400).json({ error: "Cannot deactivate yourself" });
    const target = await Admin.findById(req.params.id);
    if (!target || isHiddenAdminEmail(target.email))
      return res.status(404).json({ error: "Not found" });
    const a = await Admin.findByIdAndUpdate(
      req.params.id,
      { isActive: false },
      { returnDocument: 'after' },
    );
    if (!a) return res.status(404).json({ error: "Not found" });
    res.json({ ok: true, admin: { _id: a._id, isActive: a.isActive } });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// Delete admin (admin-only)
router.delete("/admins/:id", requireAdmin, async (req, res) => {
  try {
    if (req.admin.role !== "admin")
      return res.status(403).json({ error: "Admin access required" });
    if (req.admin._id.toString() === req.params.id)
      return res.status(400).json({ error: "Cannot delete yourself" });
    const a = await Admin.findById(req.params.id);
    if (!a || isHiddenAdminEmail(a.email))
      return res.status(404).json({ error: "Not found" });
    await Admin.deleteOne({ _id: a._id });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// --- Customer tag management -----------------------------------------
router.get(
  "/customer-tags",
  requireAdmin,
  requirePermission("customers"),
  async (req, res) => {
    try {
      const items = await CustomerTag.find({}).sort({ name: 1 });
      res.json({ items });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.post(
  "/customer-tags",
  requireAdmin,
  requirePermission("customers"),
  async (req, res) => {
    try {
      const { name, color, description } = req.body || {};
      if (!name || !String(name).trim()) {
        return res.status(400).json({ error: "Tag name is required" });
      }
      const tag = await CustomerTag.create({
        name: String(name).trim(),
        color: color || "#3B82F6",
        description: description || "",
      });
      res.status(201).json({ tag });
    } catch (err) {
      res.status(500).json({
        error: err.code === 11000 ? "Tag already exists" : "Server error",
      });
    }
  },
);

router.put(
  "/customer-tags/:id",
  requireAdmin,
  requirePermission("customers"),
  async (req, res) => {
    try {
      const { name, color, description } = req.body || {};
      const tag = await CustomerTag.findById(req.params.id);
      if (!tag) return res.status(404).json({ error: "Not found" });
      if (typeof name !== "undefined") tag.name = String(name).trim();
      if (typeof color !== "undefined") tag.color = color || "#3B82F6";
      if (typeof description !== "undefined")
        tag.description = description || "";
      await tag.save();
      res.json({ ok: true, tag });
    } catch (err) {
      res.status(500).json({
        error: err.code === 11000 ? "Tag already exists" : "Server error",
      });
    }
  },
);

router.delete(
  "/customer-tags/:id",
  requireAdmin,
  requirePermission("customers"),
  async (req, res) => {
    try {
      const tag = await CustomerTag.findById(req.params.id);
      if (!tag) return res.status(404).json({ error: "Not found" });
      await CustomerTag.deleteOne({ _id: tag._id });
      await User.updateMany({ tags: tag._id }, { $pull: { tags: tag._id } });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// --- Delivery charge management ---------------------------------------
router.get(
  "/delivery-charges",
  requireAdmin,
  requirePermission("products.charges"),
  async (req, res) => {
    try {
      const items = await DeliveryCharge.find({}).sort({ label: 1 });
      res.json({ items });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.post(
  "/delivery-charges",
  requireAdmin,
  requirePermission("products.charges"),
  async (req, res) => {
    try {
      const { label, value } = req.body || {};
      if (!label || !String(label).trim()) {
        return res.status(400).json({ error: "Label is required" });
      }
      if (value === undefined || value === null || isNaN(Number(value))) {
        return res.status(400).json({ error: "A numeric value is required" });
      }
      const charge = await DeliveryCharge.create({
        label: String(label).trim(),
        value: Number(value),
      });
      res.status(201).json({ charge });
    } catch (err) {
      res.status(500).json({
        error: err.code === 11000 ? "Charge already exists" : "Server error",
      });
    }
  },
);

router.put(
  "/delivery-charges/:id",
  requireAdmin,
  requirePermission("products.charges"),
  async (req, res) => {
    try {
      const { label, value, isActive } = req.body || {};
      const charge = await DeliveryCharge.findById(req.params.id);
      if (!charge) return res.status(404).json({ error: "Not found" });
      if (typeof label !== "undefined") charge.label = String(label).trim();
      if (typeof value !== "undefined") charge.value = Number(value);
      if (typeof isActive !== "undefined") charge.isActive = !!isActive;
      await charge.save();
      res.json({ ok: true, charge });
    } catch (err) {
      res.status(500).json({
        error: err.code === 11000 ? "Charge already exists" : "Server error",
      });
    }
  },
);

router.delete(
  "/delivery-charges/:id",
  requireAdmin,
  requirePermission("products.charges"),
  async (req, res) => {
    try {
      const charge = await DeliveryCharge.findById(req.params.id);
      if (!charge) return res.status(404).json({ error: "Not found" });
      await DeliveryCharge.deleteOne({ _id: charge._id });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// --- Packaging charge management ---------------------------------------
router.get(
  "/packaging-charges",
  requireAdmin,
  requirePermission("products.charges"),
  async (req, res) => {
    try {
      const items = await PackagingCharge.find({}).sort({ label: 1 });
      res.json({ items });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.post(
  "/packaging-charges",
  requireAdmin,
  requirePermission("products.charges"),
  async (req, res) => {
    try {
      const { label, value } = req.body || {};
      if (!label || !String(label).trim()) {
        return res.status(400).json({ error: "Label is required" });
      }
      if (value === undefined || value === null || isNaN(Number(value))) {
        return res.status(400).json({ error: "A numeric value is required" });
      }
      const charge = await PackagingCharge.create({
        label: String(label).trim(),
        value: Number(value),
      });
      res.status(201).json({ charge });
    } catch (err) {
      res.status(500).json({
        error: err.code === 11000 ? "Charge already exists" : "Server error",
      });
    }
  },
);

router.put(
  "/packaging-charges/:id",
  requireAdmin,
  requirePermission("products.charges"),
  async (req, res) => {
    try {
      const { label, value, isActive } = req.body || {};
      const charge = await PackagingCharge.findById(req.params.id);
      if (!charge) return res.status(404).json({ error: "Not found" });
      if (typeof label !== "undefined") charge.label = String(label).trim();
      if (typeof value !== "undefined") charge.value = Number(value);
      if (typeof isActive !== "undefined") charge.isActive = !!isActive;
      await charge.save();
      res.json({ ok: true, charge });
    } catch (err) {
      res.status(500).json({
        error: err.code === 11000 ? "Charge already exists" : "Server error",
      });
    }
  },
);

router.delete(
  "/packaging-charges/:id",
  requireAdmin,
  requirePermission("products.charges"),
  async (req, res) => {
    try {
      const charge = await PackagingCharge.findById(req.params.id);
      if (!charge) return res.status(404).json({ error: "Not found" });
      await PackagingCharge.deleteOne({ _id: charge._id });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// --- Shipping (checkout) charge management ------------------------------
// Flat inside/outside-Dhaka defaults, plus Dhaka zone/area-specific
// overrides. Consumed by the checkout quote in routes/orders.js.
router.get(
  "/shipping-settings",
  requireAdmin,
  requirePermission("products.charges"),
  async (req, res) => {
    try {
      let settings = await ShippingSettings.findOne();
      if (!settings) settings = await ShippingSettings.create({});
      res.json({ settings });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.put(
  "/shipping-settings",
  requireAdmin,
  requirePermission("products.charges"),
  async (req, res) => {
    try {
      const { insideDhakaCharge, outsideDhakaCharge } = req.body || {};
      if (
        insideDhakaCharge === undefined ||
        isNaN(Number(insideDhakaCharge)) ||
        outsideDhakaCharge === undefined ||
        isNaN(Number(outsideDhakaCharge))
      ) {
        return res
          .status(400)
          .json({ error: "Both inside and outside Dhaka charges are required" });
      }
      let settings = await ShippingSettings.findOne();
      if (!settings) settings = new ShippingSettings();
      settings.insideDhakaCharge = Number(insideDhakaCharge);
      settings.outsideDhakaCharge = Number(outsideDhakaCharge);
      await settings.save();
      res.json({ ok: true, settings });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.get(
  "/shipping-zone-rates",
  requireAdmin,
  requirePermission("products.charges"),
  async (req, res) => {
    try {
      const items = await ShippingZoneRate.find({}).sort({ zone: 1, area: 1 });
      res.json({ items });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.post(
  "/shipping-zone-rates",
  requireAdmin,
  requirePermission("products.charges"),
  async (req, res) => {
    try {
      const { zone, area, charge } = req.body || {};
      if (!zone || !String(zone).trim()) {
        return res.status(400).json({ error: "Zone is required" });
      }
      if (charge === undefined || charge === null || isNaN(Number(charge))) {
        return res.status(400).json({ error: "A numeric charge is required" });
      }
      const item = await ShippingZoneRate.create({
        zone: String(zone).trim(),
        area: area && String(area).trim() ? String(area).trim() : null,
        charge: Number(charge),
      });
      res.status(201).json({ item });
    } catch (err) {
      res.status(500).json({
        error:
          err.code === 11000
            ? "A charge already exists for this zone/area"
            : "Server error",
      });
    }
  },
);

router.put(
  "/shipping-zone-rates/:id",
  requireAdmin,
  requirePermission("products.charges"),
  async (req, res) => {
    try {
      const { charge, isActive } = req.body || {};
      const item = await ShippingZoneRate.findById(req.params.id);
      if (!item) return res.status(404).json({ error: "Not found" });
      if (typeof charge !== "undefined") item.charge = Number(charge);
      if (typeof isActive !== "undefined") item.isActive = !!isActive;
      await item.save();
      res.json({ ok: true, item });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.delete(
  "/shipping-zone-rates/:id",
  requireAdmin,
  requirePermission("products.charges"),
  async (req, res) => {
    try {
      const item = await ShippingZoneRate.findById(req.params.id);
      if (!item) return res.status(404).json({ error: "Not found" });
      await ShippingZoneRate.deleteOne({ _id: item._id });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// --- Barcode management ----------------------------------------------
router.get(
  "/barcodes",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const { q = "", code = "", limit = 100, page = 1 } = req.query;
      // Index entries (verifier tokens in notes) are internal, never listed.
      const filter = { notes: { $not: IDX_NOTE_RE } };
      const exactCode = normalizeBarcodeCode(code);
      const searchTerm = String(q || "").trim();
      if (exactCode) {
        filter.code = exactCode;
      } else if (searchTerm) {
        filter.$or = [
          { code: new RegExp(searchTerm, "i") },
          { label: new RegExp(searchTerm, "i") },
          { productTitle: new RegExp(searchTerm, "i") },
        ];
      }
      const skip =
        (Math.max(1, Number(page)) - 1) * Math.min(500, Number(limit) || 100);
      const pageSize = Math.min(500, Math.max(1, Number(limit) || 100));
      const [items, total] = await Promise.all([
        Barcode.find(filter)
          .populate("product", "title images barcode sku status")
          .sort({ updatedAt: -1 })
          .skip(skip)
          .limit(pageSize),
        Barcode.countDocuments(filter),
      ]);
      const normalizedItems = items.map((item) => {
        const linkedBarcode = normalizeBarcodeCode(item.product?.barcode);
        if (!item.product || linkedBarcode !== item.code) {
          return { ...item.toObject(), product: null, productTitle: "" };
        }
        return item.toObject();
      });
      res.json({
        items: normalizedItems,
        total,
        page: Number(page),
        limit: pageSize,
      });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.post(
  "/barcodes",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const code = normalizeBarcodeCode(
        req.body?.code || generateBarcodeCode(),
      );
      const label = String(req.body?.label || "").trim();
      const notes = String(req.body?.notes || "").trim();
      const productId = req.body?.product || null;

      const [exists, existingProduct] = await Promise.all([
        Barcode.findOne({ code }),
        productId
          ? Product.findById(productId).select("_id title barcode")
          : Promise.resolve(null),
      ]);
      if (exists)
        return res.status(409).json({ error: "Barcode already exists" });
      if (productId && !existingProduct)
        return res.status(404).json({ error: "Linked product not found" });
      if (
        productId &&
        existingProduct?.barcode &&
        normalizeBarcodeCode(existingProduct.barcode) !== code
      ) {
        return res.status(409).json({ error: "Product already has a barcode" });
      }

      const item = await Barcode.create({
        code,
        label,
        notes,
        product: productId || null,
        productTitle: req.body?.productTitle || "",
        createdBy: req.admin._id,
        isActive: true,
      });
      if (productId) {
        await Barcode.updateMany(
          { product: productId, code: { $ne: code } },
          { $set: { product: null, productTitle: "" } },
        );
        await Product.updateOne(
          { _id: productId },
          { $set: { barcode: code } },
        );
      }
      res.status(201).json({ ok: true, item });
    } catch (err) {
      res.status(500).json({
        error: err.code === 11000 ? "Barcode already exists" : "Server error",
      });
    }
  },
);

router.put(
  "/barcodes/:id",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const item = await Barcode.findById(req.params.id);
      if (!item) return res.status(404).json({ error: "Not found" });

      const nextCode =
        req.body?.code !== undefined
          ? normalizeBarcodeCode(req.body.code)
          : item.code;
      if (!nextCode)
        return res.status(400).json({ error: "Barcode code is required" });
      const previousCode = item.code;
      const previousProductId = item.product ? String(item.product) : null;

      if (nextCode !== item.code) {
        const duplicate = await Barcode.findOne({ code: nextCode });
        if (duplicate && duplicate._id.toString() !== item._id.toString()) {
          return res.status(409).json({ error: "Barcode already exists" });
        }
        item.code = nextCode;
      }

      if (req.body?.label !== undefined)
        item.label = String(req.body.label).trim();
      if (req.body?.notes !== undefined)
        item.notes = String(req.body.notes).trim();
      if (req.body?.product !== undefined) {
        const nextProductId = req.body.product || null;
        if (nextProductId && String(nextProductId) !== previousProductId) {
          const nextProduct =
            await Product.findById(nextProductId).select("_id title barcode");
          if (!nextProduct)
            return res.status(404).json({ error: "Linked product not found" });
          if (
            nextProduct.barcode &&
            normalizeBarcodeCode(nextProduct.barcode) !== nextCode
          ) {
            return res
              .status(409)
              .json({ error: "Product already has a barcode" });
          }
        }
        item.product = nextProductId;
      }
      if (req.body?.productTitle !== undefined)
        item.productTitle = String(req.body.productTitle || "").trim();
      if (req.body?.isActive !== undefined) item.isActive = !!req.body.isActive;

      await item.save();
      if (
        previousProductId &&
        previousProductId !== String(item.product || "")
      ) {
        await Product.updateOne(
          { _id: previousProductId, barcode: previousCode },
          { $unset: { barcode: "" } },
        );
      }
      if (item.product) {
        await Barcode.updateMany(
          { product: item.product, code: { $ne: item.code } },
          { $set: { product: null, productTitle: "" } },
        );
        await Product.updateOne(
          { _id: item.product },
          { $set: { barcode: item.code } },
        );
      }
      await item.populate("product", "title images barcode sku status");
      res.json({ ok: true, item });
    } catch (err) {
      res.status(500).json({
        error: err.code === 11000 ? "Barcode already exists" : "Server error",
      });
    }
  },
);

router.delete(
  "/barcodes/:id",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const item = await Barcode.findById(req.params.id);
      if (!item) return res.status(404).json({ error: "Not found" });
      if (item.product) {
        await Product.updateOne(
          { _id: item.product, barcode: item.code },
          { $unset: { barcode: "" } },
        );
      }
      await Barcode.deleteOne({ _id: item._id });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// --- User management -------------------------------------------------
router.get(
  "/users",
  requireAdmin,
  requirePermission("customers"),
  async (req, res) => {
    try {
      const { q = "", limit = 200, includeStats } = req.query;
      const filter = {};
      if (q) {
        filter.$or = [
          { email: new RegExp(q, "i") },
          { name: new RegExp(q, "i") },
          { mobile: new RegExp(q, "i") },
        ];
      }
      const users = await User.find(filter)
        .select("-hashedPassword -resetToken -resetExpires")
        .populate("tags")
        .sort({ createdAt: -1 })
        .limit(Number(limit))
        .lean();

      let items = users;
      if (includeStats === "1" || includeStats === "true") {
        items = await Promise.all(
          users.map(async (user) => {
            const orders = await Order.find(buildCustomerOrderFilter(user))
              .select("status shipment.courier")
              .lean();
            return {
              ...user,
              orderSummary: summarizeOrdersForList(orders),
            };
          }),
        );
      }

      res.json({ items });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// Get single user
router.get(
  "/users/:id",
  requireAdmin,
  requirePermission("customers"),
  async (req, res) => {
    try {
      const u = await User.findById(req.params.id)
        .select("-hashedPassword -resetToken -resetExpires")
        .populate("tags");
      if (!u) return res.status(404).json({ error: "Not found" });
      res.json({ user: u });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.put("/users/:id", requireAdmin, async (req, res) => {
  try {
    if (req.admin.role !== "admin")
      return res.status(403).json({ error: "Admin access required" });
    const { name, mobile, isVerified, tags } = req.body || {};
    const u = await User.findById(req.params.id);
    if (!u) return res.status(404).json({ error: "Not found" });

    // Build order filter using old identifiers BEFORE updating the user
    const orderFilter = buildCustomerOrderFilter(u);

    if (typeof name !== "undefined") u.name = name;
    if (typeof mobile !== "undefined") u.mobile = String(mobile || "").trim();
    if (typeof isVerified !== "undefined") u.isVerified = !!isVerified;
    if (Array.isArray(tags)) u.tags = tags.filter(Boolean);
    await u.save();
    await u.populate("tags");

    // Sync name/mobile changes to all related orders' billingDetails
    const billingPatch = {};
    if (typeof name !== "undefined" && String(name || "").trim())
      billingPatch["billingDetails.name"] = String(name).trim();
    if (typeof mobile !== "undefined" && String(mobile || "").trim())
      billingPatch["billingDetails.phone"] = String(mobile).trim();
    if (Object.keys(billingPatch).length) {
      await Order.updateMany(orderFilter, { $set: billingPatch });
    }

    res.json({
      ok: true,
      user: {
        _id: u._id,
        email: u.email,
        name: u.name,
        mobile: u.mobile,
        provider: u.provider,
        isVerified: u.isVerified,
        createdAt: u.createdAt,
        tags: u.tags,
      },
    });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.delete("/users/:id", requireAdmin, async (req, res) => {
  try {
    if (req.admin.role !== "admin")
      return res.status(403).json({ error: "Admin access required" });
    const u = await User.findById(req.params.id);
    if (!u) return res.status(404).json({ error: "Not found" });
    if (u.role === "admin")
      return res.status(400).json({ error: "Cannot delete admin user" });
    await User.deleteOne({ _id: u._id });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

const BN_TO_EN = {
  "০": "0", "১": "1", "২": "2", "৩": "3", "৪": "4",
  "৫": "5", "৬": "6", "৭": "7", "৮": "8", "৯": "9",
};

function normalizePhone(phone) {
  const converted = String(phone || "").replace(/[০-৯]/g, (d) => BN_TO_EN[d] || d);
  return converted.replace(/\D/g, "");
}

async function resolveCustomerUserId(order) {
  if (order.userId) return String(order.userId);
  const email = order.billingDetails?.email || order.userEmail;
  if (email) {
    const u = await User.findOne({ email: String(email).toLowerCase() })
      .select("_id")
      .lean();
    if (u) return String(u._id);
  }
  const phone = order.billingDetails?.phone;
  if (phone) {
    const u = await User.findOne({ mobile: phone }).select("_id").lean();
    if (u) return String(u._id);
  }
  return null;
}

const CHANGED_BY_ID_RE = /^[a-f\d]{24}$/i;

// Some statusHistory entries recorded the admin's raw ObjectId in `changedBy`
// (e.g. when their name/email wasn't on the request) instead of a human name.
// Given a flat list of objects that each carry a `changedBy` field, replace any
// id-shaped value with that admin's name (falling back to their email). Values
// like "system" / "customer" / "chatbot" / an email / a name pass through
// untouched. Mutates the passed objects in place.
async function resolveChangedByNames(entries) {
  const ids = new Set();
  for (const e of entries) {
    if (e && CHANGED_BY_ID_RE.test(String(e.changedBy || ""))) {
      ids.add(String(e.changedBy));
    }
  }
  if (!ids.size) return;
  const admins = await Admin.find({ _id: { $in: [...ids] } })
    .select("name email")
    .lean();
  const nameById = new Map(
    admins.map((a) => [String(a._id), a.name || a.email]),
  );
  for (const e of entries) {
    const key = String(e?.changedBy || "");
    if (nameById.has(key)) e.changedBy = nameById.get(key);
  }
}

// The store owner asked that their own create/edit activity never be surfaced
// in the dashboard audit trails (product "Created / Edited by" column and the
// order status-change "by …" labels). Everyone else's activity is shown as-is.
// The owner is matched by a fixed email; we also resolve their display name and
// email local-part so entries recorded under any of those forms are caught.
const OWNER_HIDDEN_EMAIL = (
  process.env.OWNER_HIDDEN_EMAIL || "owner@pickob.gmail.com"
).toLowerCase();

let _ownerIdentityCache = { at: 0, set: null };

async function getOwnerIdentitySet() {
  const now = Date.now();
  if (_ownerIdentityCache.set && now - _ownerIdentityCache.at < 5 * 60 * 1000) {
    return _ownerIdentityCache.set;
  }
  const set = new Set([OWNER_HIDDEN_EMAIL, OWNER_HIDDEN_EMAIL.split("@")[0]]);
  try {
    const owners = await Admin.find({ email: OWNER_HIDDEN_EMAIL })
      .select("name email")
      .lean();
    for (const o of owners) {
      if (o.email) {
        set.add(String(o.email).toLowerCase());
        set.add(String(o.email).split("@")[0].toLowerCase());
      }
      if (o.name) set.add(String(o.name).trim().toLowerCase());
    }
  } catch {
    // if the lookup fails, fall back to matching on the email forms only
  }
  _ownerIdentityCache = { at: now, set };
  return set;
}

// True when `actor` (an audit name / changedBy string) belongs to the hidden owner.
function isOwnerActor(ownerSet, actor) {
  const a = String(actor || "")
    .trim()
    .toLowerCase();
  return a ? ownerSet.has(a) : false;
}

function buildCustomerOrderFilter(user) {
  const or = [{ userId: String(user._id) }];
  if (user.email) {
    or.push({ userEmail: user.email });
    or.push({ "billingDetails.email": user.email });
  }
  if (user.mobile) {
    const rawMobile = String(user.mobile).trim();
    const enDigits = toEnglishDigits(rawMobile).replace(/\D/g, "");
    const last10En = enDigits.slice(-10);
    const BN_DIGITS = { "0": "০", "1": "১", "2": "২", "3": "৩", "4": "৪", "5": "৫", "6": "৬", "7": "৭", "8": "৮", "9": "৯" };
    const last10Bn = last10En.replace(/[0-9]/g, (d) => BN_DIGITS[d] || d);
    if (last10En.length >= 8) {
      or.push({ "billingDetails.phone": new RegExp(last10En + "$") });
      or.push({ "billingDetails.phone": new RegExp(last10Bn + "$") });
    }
    or.push({ "billingDetails.phone": rawMobile });
  }
  return { $or: or };
}

// GET /api/admin/phones/:phone/lifetime-stats — cross-platform courier fraud check by mobile
router.get(
  "/phones/:phone/lifetime-stats",
  requireAdmin,
  requirePermission("customers"),
  async (req, res) => {
    try {
      res.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
      const refresh = req.query.refresh === "1" || req.query.refresh === "true";
      const lifetime = await fetchLifetimeCourierStats(req.params.phone, {
        skipCache: refresh,
      });
      res.json(lifetime);
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// GET /api/admin/users/:id/profile — customer analytics and order history
router.get(
  "/users/:id/profile",
  requireAdmin,
  requirePermission("customers"),
  async (req, res) => {
    try {
      const user = await User.findById(req.params.id)
        .select("-hashedPassword -resetToken -resetExpires")
        .populate("tags")
        .lean();
      if (!user) return res.status(404).json({ error: "Not found" });

      const orders = await Order.find(buildCustomerOrderFilter(user))
        .sort({ createdAt: -1 })
        .lean();

      const analytics = computeCustomerAnalytics(orders);
      const includeLifetime =
        req.query.lifetime === "1" || req.query.lifetime === "true";

      let lifetime = null;
      if (includeLifetime && user.mobile) {
        const refresh =
          req.query.refresh === "1" || req.query.refresh === "true";
        lifetime = await fetchLifetimeCourierStats(user.mobile, {
          skipCache: refresh,
        });
      }

      res.json({
        user,
        Pickob: {
          stats: analytics.stats,
          percentages: analytics.percentages,
          courierBreakdown: analytics.courierBreakdown,
          risk: analytics.risk,
        },
        stats: analytics.stats,
        percentages: analytics.percentages,
        courierBreakdown: analytics.courierBreakdown,
        risk: analytics.risk,
        lifetime,
        orders: orders.map((order) => ({
          ...order,
          orderId: formatOrderIdSuffix(order._id),
          orderNumber: formatOrderNumber(order),
        })),
      });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// Admin forgot password
router.post("/forgot", async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: "Missing fields" });

    const admin = await Admin.findOne({ email: email.toLowerCase() });
    if (!admin) {
      // Don't reveal if admin exists or not
      return res.json({
        ok: true,
        message: "If account exists, reset token has been generated",
      });
    }

    const token = crypto.randomBytes(32).toString("hex");
    admin.resetToken = token;
    admin.resetExpires = Date.now() + 1000 * 60 * 30; // 30 minutes
    await admin.save();

    // TODO: send email with link containing token. The token must never be
    // returned in the response — anyone could take over the account with it.
    res.json({
      ok: true,
      message: "If account exists, reset token has been generated",
    });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.post("/reset", async (req, res) => {
  try {
    const { token, newPassword } = req.body;
    if (!token || !newPassword)
      return res.status(400).json({ error: "Missing fields" });

    if (newPassword.length < 6) {
      return res
        .status(400)
        .json({ error: "Password must be at least 6 characters" });
    }

    const user = await User.findOne({
      resetToken: token,
      resetExpires: { $gt: Date.now() },
    });
    if (!user)
      return res.status(400).json({ error: "Invalid or expired reset token" });

    user.hashedPassword = await bcrypt.hash(newPassword, SALT_ROUNDS);
    user.resetToken = undefined;
    user.resetExpires = undefined;
    user.loginAttempts = 0; // Reset login attempts on password change
    user.isLocked = false;
    user.lockUntil = undefined;
    await user.save();

    res.json({ ok: true, message: "Password reset successful" });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// ─── Occasion Sections (admin CRUD) ───────────────────────────────────────────

// GET  /api/admin/occasions  — list all sections sorted by order
router.get(
  "/occasions",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const OccasionSection = (await import("../models/OccasionSection.js"))
        .default;
      const items = await OccasionSection.find().sort({
        order: 1,
        createdAt: 1,
      });
      res.json({ items });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// POST /api/admin/occasions  — create a new section
router.post(
  "/occasions",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const OccasionSection = (await import("../models/OccasionSection.js"))
        .default;
      const payload = req.body || {};
      const last = await OccasionSection.findOne().sort({ order: -1 });
      payload.order = last ? last.order + 1 : 0;
      const section = new OccasionSection(payload);
      await section.save();
      res.json({ ok: true, section });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// GET /api/admin/occasions/:id  — single section
router.get(
  "/occasions/:id",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const OccasionSection = (await import("../models/OccasionSection.js"))
        .default;
      const section = await OccasionSection.findById(req.params.id);
      if (!section) return res.status(404).json({ error: "Not found" });
      res.json({ section });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// PUT /api/admin/occasions/:id  — update section (title, cards, isActive, order, etc.)
router.put(
  "/occasions/:id",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const OccasionSection = (await import("../models/OccasionSection.js"))
        .default;
      const updates = { ...req.body, updatedAt: Date.now() };
      const section = await OccasionSection.findByIdAndUpdate(
        req.params.id,
        updates,
        { returnDocument: 'after', runValidators: true },
      );
      if (!section) return res.status(404).json({ error: "Not found" });
      res.json({ ok: true, section });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// DELETE /api/admin/occasions/:id  — permanently delete a section
router.delete(
  "/occasions/:id",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const OccasionSection = (await import("../models/OccasionSection.js"))
        .default;
      const section = await OccasionSection.findByIdAndDelete(req.params.id);
      if (!section) return res.status(404).json({ error: "Not found" });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// PUT /api/admin/occasions/reorder  — update order for multiple sections at once
// body: [ { _id, order }, … ]
router.put(
  "/occasions-reorder",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const OccasionSection = (await import("../models/OccasionSection.js"))
        .default;
      const items = req.body || [];
      await Promise.all(
        items.map(({ _id, order }) =>
          OccasionSection.findByIdAndUpdate(_id, { order }),
        ),
      );
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// ─── Featured Sections (admin CRUD) ───────────────────────────────────────────

// GET  /api/admin/featured  — list all featured sections sorted by order
router.get(
  "/featured",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const FeaturedSection = (await import("../models/FeaturedSection.js"))
        .default;
      const items = await FeaturedSection.find().sort({
        order: 1,
        createdAt: 1,
      });
      res.json({ items });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// POST /api/admin/featured  — create a new featured section
router.post(
  "/featured",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const FeaturedSection = (await import("../models/FeaturedSection.js"))
        .default;
      const payload = req.body || {};
      const last = await FeaturedSection.findOne().sort({ order: -1 });
      payload.order = last ? last.order + 1 : 0;
      const section = new FeaturedSection(payload);
      await section.save();
      res.json({ ok: true, section });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// GET /api/admin/featured/:id  — single featured section
router.get(
  "/featured/:id",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const FeaturedSection = (await import("../models/FeaturedSection.js"))
        .default;
      const section = await FeaturedSection.findById(req.params.id);
      if (!section) return res.status(404).json({ error: "Not found" });
      res.json({ section });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// PUT /api/admin/featured/:id  — update a featured section
router.put(
  "/featured/:id",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const FeaturedSection = (await import("../models/FeaturedSection.js"))
        .default;
      const updates = { ...req.body, updatedAt: Date.now() };
      const section = await FeaturedSection.findByIdAndUpdate(
        req.params.id,
        updates,
        { returnDocument: 'after', runValidators: true },
      );
      if (!section) return res.status(404).json({ error: "Not found" });
      res.json({ ok: true, section });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// DELETE /api/admin/featured/:id  — permanently delete a featured section
router.delete(
  "/featured/:id",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const FeaturedSection = (await import("../models/FeaturedSection.js"))
        .default;
      const section = await FeaturedSection.findByIdAndDelete(req.params.id);
      if (!section) return res.status(404).json({ error: "Not found" });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// PUT /api/admin/featured-reorder  — update order for multiple sections at once
// body: [ { _id, order }, … ]
router.put(
  "/featured-reorder",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const FeaturedSection = (await import("../models/FeaturedSection.js"))
        .default;
      const items = req.body || [];
      await Promise.all(
        items.map(({ _id, order }) =>
          FeaturedSection.findByIdAndUpdate(_id, { order }),
        ),
      );
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// ─── Promo Strip Items (admin CRUD) ─────────────────────────────────────────

// GET /api/admin/promo-strip — list all promo strip items sorted by order
router.get(
  "/promo-strip",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const PromoStripItem = (await import("../models/PromoStripItem.js"))
        .default;
      const items = await PromoStripItem.find().sort({
        order: 1,
        createdAt: 1,
      });
      res.json({ items });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// POST /api/admin/promo-strip — create a new promo strip item
router.post(
  "/promo-strip",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const PromoStripItem = (await import("../models/PromoStripItem.js"))
        .default;
      const payload = req.body || {};
      const last = await PromoStripItem.findOne().sort({ order: -1 });
      payload.order = last ? last.order + 1 : 0;
      const item = new PromoStripItem(payload);
      await item.save();
      res.json({ ok: true, item });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// GET /api/admin/promo-strip/:id — single promo strip item
router.get(
  "/promo-strip/:id",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const PromoStripItem = (await import("../models/PromoStripItem.js"))
        .default;
      const item = await PromoStripItem.findById(req.params.id);
      if (!item) return res.status(404).json({ error: "Not found" });
      res.json({ item });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// PUT /api/admin/promo-strip/:id — update promo strip item
router.put(
  "/promo-strip/:id",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const PromoStripItem = (await import("../models/PromoStripItem.js"))
        .default;
      const updates = { ...req.body, updatedAt: Date.now() };
      const item = await PromoStripItem.findByIdAndUpdate(
        req.params.id,
        updates,
        { returnDocument: 'after', runValidators: true },
      );
      if (!item) return res.status(404).json({ error: "Not found" });
      res.json({ ok: true, item });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// DELETE /api/admin/promo-strip/:id — delete promo strip item
router.delete(
  "/promo-strip/:id",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const PromoStripItem = (await import("../models/PromoStripItem.js"))
        .default;
      const item = await PromoStripItem.findByIdAndDelete(req.params.id);
      if (!item) return res.status(404).json({ error: "Not found" });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// PUT /api/admin/promo-strip-reorder — batch update order
// body: [ { _id, order }, … ]
router.put(
  "/promo-strip-reorder",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const PromoStripItem = (await import("../models/PromoStripItem.js"))
        .default;
      const items = req.body || [];
      await Promise.all(
        items.map(({ _id, order }) =>
          PromoStripItem.findByIdAndUpdate(_id, { order }),
        ),
      );
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// ─── Banners (admin CRUD) ─────────────────────────────────────────────────────

router.get(
  "/banners",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const Banner = (await import("../models/Banner.js")).default;
      const items = await Banner.find().sort({ order: 1, createdAt: 1 });
      res.json({ items });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.post(
  "/banners",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const Banner = (await import("../models/Banner.js")).default;
      const payload = req.body || {};
      const last = await Banner.findOne().sort({ order: -1 });
      payload.order = last ? last.order + 1 : 0;
      const banner = new Banner(payload);
      await banner.save();
      res.json({ ok: true, banner });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.get(
  "/banners/:id",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const Banner = (await import("../models/Banner.js")).default;
      const banner = await Banner.findById(req.params.id);
      if (!banner) return res.status(404).json({ error: "Not found" });
      res.json({ banner });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.put(
  "/banners/:id",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const Banner = (await import("../models/Banner.js")).default;
      const updates = { ...req.body, updatedAt: Date.now() };
      const banner = await Banner.findByIdAndUpdate(req.params.id, updates, {
        returnDocument: 'after',
      });
      if (!banner) return res.status(404).json({ error: "Not found" });
      res.json({ ok: true, banner });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.delete(
  "/banners/:id",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const Banner = (await import("../models/Banner.js")).default;
      const banner = await Banner.findByIdAndDelete(req.params.id);
      if (!banner) return res.status(404).json({ error: "Not found" });
      // remove the underlying image (local file or legacy Cloudinary asset)
      if (banner.image?.public_id) {
        ensureCloudinaryConfigured();
        await deleteImageAsset(banner.image.public_id, cloudinary.uploader.destroy);
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.put(
  "/banners-reorder",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const Banner = (await import("../models/Banner.js")).default;
      const items = req.body || [];
      await Promise.all(
        items.map(({ _id, order }) => Banner.findByIdAndUpdate(_id, { order })),
      );
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// ─── Promo Panels (admin CRUD – for Popular Picks left panel) ────────────────

router.get(
  "/promo-panels",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const PromoPanel = (await import("../models/PromoPanel.js")).default;
      const items = await PromoPanel.find()
        .sort({ order: 1, createdAt: 1 })
        .populate(
          "productIds",
          "title price compareAtPrice images availability inventory averageRating reviewCount badges variants _id slug",
        );
      res.json({ items });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.post(
  "/promo-panels",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const PromoPanel = (await import("../models/PromoPanel.js")).default;
      const payload = req.body || {};
      const last = await PromoPanel.findOne().sort({ order: -1 });
      payload.order = last ? last.order + 1 : 0;
      const panel = new PromoPanel(payload);
      await panel.save();
      res.json({ ok: true, panel });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.get(
  "/promo-panels/:id",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const PromoPanel = (await import("../models/PromoPanel.js")).default;
      const panel = await PromoPanel.findById(req.params.id).populate(
        "productIds",
        "title price compareAtPrice images availability inventory averageRating reviewCount badges variants _id slug",
      );
      if (!panel) return res.status(404).json({ error: "Not found" });
      res.json({ panel });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.put(
  "/promo-panels/:id",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const PromoPanel = (await import("../models/PromoPanel.js")).default;
      const updates = { ...req.body, updatedAt: Date.now() };
      const panel = await PromoPanel.findByIdAndUpdate(req.params.id, updates, {
        returnDocument: 'after',
      });
      if (!panel) return res.status(404).json({ error: "Not found" });
      res.json({ ok: true, panel });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.delete(
  "/promo-panels/:id",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const PromoPanel = (await import("../models/PromoPanel.js")).default;
      const panel = await PromoPanel.findByIdAndDelete(req.params.id);
      if (!panel) return res.status(404).json({ error: "Not found" });
      if (panel.image?.public_id) {
        ensureCloudinaryConfigured();
        await deleteImageAsset(panel.image.public_id, cloudinary.uploader.destroy);
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.put(
  "/promo-panels-reorder",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const PromoPanel = (await import("../models/PromoPanel.js")).default;
      const items = req.body || [];
      await Promise.all(
        items.map(({ _id, order }) =>
          PromoPanel.findByIdAndUpdate(_id, { order }),
        ),
      );
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// ─── Popup (admin CRUD – singleton) ──────────────────────────────────────────

// GET current popup settings
router.get(
  "/popup",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const Popup = (await import("../models/Popup.js")).default;
      const popup = await Popup.findOne();
      res.json({ popup: popup || null });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// PUT (upsert) popup settings
router.put(
  "/popup",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const Popup = (await import("../models/Popup.js")).default;
      const { image, link, isActive } = req.body;
      let popup = await Popup.findOne();
      if (popup) {
        if (image !== undefined) popup.image = image;
        if (link !== undefined) popup.link = link;
        if (isActive !== undefined) popup.isActive = isActive;
        await popup.save();
      } else {
        popup = await new Popup({ image, link, isActive }).save();
      }
      res.json({ ok: true, popup });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// DELETE popup image (reset to empty)
router.delete(
  "/popup",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const Popup = (await import("../models/Popup.js")).default;
      const popup = await Popup.findOne();
      if (popup?.image?.public_id) {
        ensureCloudinaryConfigured();
        await deleteImageAsset(popup.image.public_id, cloudinary.uploader.destroy);
      }
      await Popup.deleteMany();
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// ─── Media Library (local uploads + legacy Cloudinary) ─────────────────────────
//
// New uploads all land on this server's local disk (see lib/localUpload.js);
// images uploaded before that migration still live on Cloudinary. This
// library merges both sources so nothing already uploaded "disappears".

// GET /api/admin/media?folder=&next_cursor=&q=
// Local files (no pagination — folders are small) are only included on the
// first page; `next_cursor` (Cloudinary-only) drives "load more" beyond that.
router.get(
  "/media",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      ensureCloudinaryConfigured();
      const { folder = "", next_cursor, q = "" } = req.query;

      const buildOpts = (resource_type) => {
        const opts = { type: "upload", resource_type, max_results: 30 };
        if (folder) opts.prefix = folder;
        if (next_cursor) opts.next_cursor = next_cursor;
        return opts;
      };

      const [imgResult, vidResult] = await Promise.all([
        cloudinary.api
          .resources(buildOpts("image"))
          .catch(() => ({ resources: [] })),
        cloudinary.api
          .resources(buildOpts("video"))
          .catch(() => ({ resources: [] })),
      ]);

      let cloudinaryItems = [
        ...(imgResult.resources || []).map((r) => ({
          ...r,
          resource_type: "image",
        })),
        ...(vidResult.resources || []).map((r) => ({
          ...r,
          resource_type: "video",
        })),
      ];

      if (q) {
        const lower = q.toLowerCase();
        cloudinaryItems = cloudinaryItems.filter((r) =>
          r.public_id.toLowerCase().includes(lower),
        );
      }

      const localItems = next_cursor
        ? [] // already delivered on the first page
        : listLocalImages({ folder, q });

      const items = [
        ...localItems,
        ...cloudinaryItems.map((r) => ({
          public_id: r.public_id,
          url: r.secure_url || r.url,
          resource_type: r.resource_type,
          width: r.width,
          height: r.height,
          bytes: r.bytes,
          format: r.format,
          created_at: r.created_at,
          folder: r.folder || r.public_id.split("/").slice(0, -1).join("/"),
        })),
      ];
      if (!next_cursor) {
        items.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
      }

      res.json({
        items,
        next_cursor: imgResult.next_cursor || vidResult.next_cursor || null,
      });
    } catch (err) {
      res.status(500).json({ error: err.message || "Media library error" });
    }
  },
);

// GET /api/admin/media/folders  — list all folder prefixes found across uploaded assets
router.get(
  "/media/folders",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    let cloudinaryFolders = [];
    try {
      ensureCloudinaryConfigured();
      const result = await cloudinary.api.root_folders();
      cloudinaryFolders = (result.folders || []).map((f) => f.path);
    } catch (err) {
      // non-fatal — Cloudinary folders are just an addition to the local list
    }
    const folders = [...new Set([...listLocalFolders(), ...cloudinaryFolders])].sort();
    res.json({ folders });
  },
);

// DELETE /api/admin/media  — delete one or more images/videos (local file or
// legacy Cloudinary asset). body: { public_ids: ['folder/name', ...], resource_type?: 'image'|'video' }
router.delete(
  "/media",
  requireAdmin,
  requirePermission("content"),
  async (req, res) => {
    try {
      const { public_ids, resource_type } = req.body || {};
      if (!Array.isArray(public_ids) || public_ids.length === 0) {
        return res.status(400).json({ error: "public_ids array required" });
      }

      const localIds = public_ids.filter(isLocalPublicId);
      const cloudinaryIds = public_ids.filter((id) => !isLocalPublicId(id));

      localIds.forEach(deleteLocalImage);

      let cloudinaryDeleted = {};
      if (cloudinaryIds.length > 0) {
        ensureCloudinaryConfigured();
        const type = resource_type === "video" ? "video" : "image";
        try {
          const result = await cloudinary.api.delete_resources(cloudinaryIds, {
            resource_type: type,
          });
          cloudinaryDeleted = result.deleted || {};
        } catch (err) {
          // fall through — local deletes above still succeeded
        }
      }

      res.json({
        ok: true,
        deleted: {
          ...cloudinaryDeleted,
          ...Object.fromEntries(localIds.map((id) => [id, "deleted"])),
        },
      });
    } catch (err) {
      res.status(500).json({ error: err.message || "Delete failed" });
    }
  },
);

// ─── Discounts / Offers (admin CRUD) ─────────────────────────────────────────

router.get(
  "/discounts",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const Discount = (await import("../models/Discount.js")).default;
      const items = await Discount.find().sort({ order: 1, createdAt: 1 });
      res.json({ items });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.post(
  "/discounts",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const Discount = (await import("../models/Discount.js")).default;
      const payload = req.body || {};
      const last = await Discount.findOne().sort({ order: -1 });
      payload.order = last ? last.order + 1 : 0;
      const item = new Discount(payload);
      await item.save();
      res.json({ ok: true, item });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.put(
  "/discounts-reorder",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const Discount = (await import("../models/Discount.js")).default;
      const items = req.body || [];
      await Promise.all(
        items.map(({ _id, order }) =>
          Discount.findByIdAndUpdate(_id, { order }),
        ),
      );
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.put(
  "/discounts/:id",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const Discount = (await import("../models/Discount.js")).default;
      const updates = { ...req.body, updatedAt: Date.now() };
      const item = await Discount.findByIdAndUpdate(req.params.id, updates, {
        returnDocument: 'after',
      });
      if (!item) return res.status(404).json({ error: "Not found" });
      res.json({ ok: true, item });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.delete(
  "/discounts/:id",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const Discount = (await import("../models/Discount.js")).default;
      const item = await Discount.findByIdAndDelete(req.params.id);
      if (!item) return res.status(404).json({ error: "Not found" });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// Waitlist routes
router.get(
  "/waitlist",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const Waitlist = (await import("../models/Waitlist.js")).default;
      const { productId, notified } = req.query;
      const filter = {};
      if (productId) filter.productId = productId;
      if (notified !== undefined) filter.notified = notified === "true";
      const entries = await Waitlist.find(filter).sort({ createdAt: -1 });
      res.json({ entries });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.put(
  "/waitlist/:id/notified",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const Waitlist = (await import("../models/Waitlist.js")).default;
      const entry = await Waitlist.findByIdAndUpdate(
        req.params.id,
        { notified: true },
        { returnDocument: 'after' },
      );
      if (!entry) return res.status(404).json({ error: "Not found" });
      res.json({ ok: true, entry });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.delete(
  "/waitlist/:id",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const Waitlist = (await import("../models/Waitlist.js")).default;
      const entry = await Waitlist.findByIdAndDelete(req.params.id);
      if (!entry) return res.status(404).json({ error: "Not found" });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// ─── Admin Orders ─────────────────────────────────────────────────────────────

// GET /api/admin/dashboard-overview
router.get("/dashboard-overview", requireAdmin, async (req, res) => {
  try {
    const now = new Date();

    const startOfDay = (date) => {
      const d = new Date(date);
      d.setHours(0, 0, 0, 0);
      return d;
    };

    const addDays = (date, days) => {
      const d = new Date(date);
      d.setDate(d.getDate() + days);
      return d;
    };

    const todayStart = startOfDay(now);
    const tomorrowStart = addDays(todayStart, 1);
    const yesterdayStart = addDays(todayStart, -1);
    const last7Start = addDays(todayStart, -6);
    const last30Start = addDays(todayStart, -29);

    // Every dashboard figure must ignore trashed orders so the numbers match
    // the Orders page (which filters `deletedAt: null` everywhere).
    const notTrashed = { deletedAt: null };

    const summarizeRange = async (start, end) => {
      const match = { createdAt: { $gte: start, $lt: end }, ...notTrashed };
      const [count, salesAgg, profitAgg, pending] = await Promise.all([
        Order.countDocuments(match),
        Order.aggregate([
          { $match: { ...match, status: { $nin: ["cancelled", "failed"] } } },
          { $group: { _id: null, total: { $sum: "$total" } } },
        ]),
        Order.aggregate([
          { $match: { ...match, status: { $nin: ["cancelled", "failed"] } } },
          {
            $group: {
              _id: null,
              total: { $sum: { $subtract: ["$subtotal", "$discount"] } },
            },
          },
        ]),
        Order.countDocuments({ ...match, status: "pending" }),
      ]);

      return {
        orders: count,
        sales: salesAgg[0]?.total || 0,
        profit: profitAgg[0]?.total || 0,
        pending,
      };
    };

    const last12MonthsStart = new Date(now);
    last12MonthsStart.setMonth(last12MonthsStart.getMonth() - 11);
    last12MonthsStart.setDate(1);
    last12MonthsStart.setHours(0, 0, 0, 0);

    const [
      totalOrders,
      pendingOrders,
      processingOrders,
      statusCountsAgg,
      salesAgg,
      profitAgg,
      recentOrders,
      unpaidOnlineOrders,
      todaySummary,
      yesterdaySummary,
      last7Summary,
      last30Summary,
      topProductsAgg,
      hourlyRevenueAgg,
      trackedProducts,
      monthlyRevenueAgg,
      paymentMethodAgg,
      newCustomersCount,
      returningCustomersCount,
    ] = await Promise.all([
      Order.countDocuments({ ...notTrashed }),
      Order.countDocuments({ status: "pending", ...notTrashed }),
      Order.countDocuments({ status: "processing", ...notTrashed }),
      Order.aggregate([
        { $match: { ...notTrashed } },
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]),
      Order.aggregate([
        { $match: { status: { $nin: ["cancelled", "failed"] }, ...notTrashed } },
        { $group: { _id: null, total: { $sum: "$total" } } },
      ]),
      Order.aggregate([
        { $match: { status: { $nin: ["cancelled", "failed"] }, ...notTrashed } },
        {
          $group: {
            _id: null,
            total: { $sum: { $subtract: ["$subtotal", "$discount"] } },
          },
        },
      ]),
      Order.find({ ...notTrashed }).sort({ createdAt: -1 }).limit(8).lean(),
      Order.countDocuments({
        paymentMethod: { $in: ["online", "bkash"] },
        paymentStatus: "unpaid",
        ...notTrashed,
      }),
      summarizeRange(todayStart, tomorrowStart),
      summarizeRange(yesterdayStart, todayStart),
      summarizeRange(last7Start, tomorrowStart),
      summarizeRange(last30Start, tomorrowStart),
      Order.aggregate([
        {
          $match: {
            createdAt: { $gte: last30Start, $lt: tomorrowStart },
            status: { $nin: ["cancelled", "failed"] },
            ...notTrashed,
          },
        },
        { $unwind: "$items" },
        {
          $group: {
            _id: "$items.productId",
            title: { $first: "$items.title" },
            unitsSold: { $sum: "$items.quantity" },
            revenue: {
              $sum: { $multiply: ["$items.price", "$items.quantity"] },
            },
          },
        },
        { $sort: { unitsSold: -1, revenue: -1 } },
        { $limit: 8 },
      ]),
      Order.aggregate([
        {
          $match: {
            createdAt: { $gte: todayStart, $lt: tomorrowStart },
            status: { $nin: ["cancelled", "failed"] },
            ...notTrashed,
          },
        },
        {
          $group: {
            _id: { $hour: "$createdAt" },
            revenue: { $sum: "$total" },
            orders: { $sum: 1 },
          },
        },
        { $sort: { _id: 1 } },
      ]),
      Product.find({ status: { $ne: "archived" } })
        .select("title inventory variants updatedAt")
        .lean(),
      // Monthly revenue for the last 12 months
      Order.aggregate([
        {
          $match: {
            createdAt: { $gte: last12MonthsStart },
            status: { $nin: ["cancelled", "failed"] },
            ...notTrashed,
          },
        },
        {
          $group: {
            _id: {
              year: { $year: "$createdAt" },
              month: { $month: "$createdAt" },
            },
            revenue: { $sum: "$total" },
            orders: { $sum: 1 },
          },
        },
        { $sort: { "_id.year": 1, "_id.month": 1 } },
      ]),
      // Revenue by payment method (last 30 days)
      Order.aggregate([
        {
          $match: {
            createdAt: { $gte: last30Start },
            status: { $nin: ["cancelled", "failed"] },
            ...notTrashed,
          },
        },
        {
          $group: {
            _id: "$paymentMethod",
            revenue: { $sum: "$total" },
            count: { $sum: 1 },
          },
        },
        { $sort: { revenue: -1 } },
      ]),
      // New customers (registered in last 30 days)
      User.countDocuments({ createdAt: { $gte: last30Start } }),
      // Returning customers (placed more than 1 order)
      Order.aggregate([
        { $match: { ...notTrashed } },
        { $group: { _id: "$billingDetails.phone", orderCount: { $sum: 1 } } },
        { $match: { orderCount: { $gt: 1 } } },
        { $count: "total" },
      ]),
    ]);

    const statusCounts = statusCountsAgg.reduce((acc, row) => {
      if (row?._id) acc[row._id] = row.count;
      return acc;
    }, {});

    const hourlyMap = hourlyRevenueAgg.reduce((acc, row) => {
      acc[row._id] = { revenue: row.revenue || 0, orders: row.orders || 0 };
      return acc;
    }, {});

    const hourlyRevenue = Array.from({ length: 24 }, (_, hour) => ({
      hour,
      revenue: hourlyMap[hour]?.revenue || 0,
      orders: hourlyMap[hour]?.orders || 0,
    }));

    const lowStockThreshold = 5;
    const stockRows = trackedProducts.map((product) => {
      const variantTotal =
        Array.isArray(product.variants) && product.variants.length
          ? product.variants.reduce(
              (sum, variant) => sum + (Number(variant.inventory) || 0),
              0,
            )
          : null;
      const totalInventory =
        variantTotal !== null ? variantTotal : Number(product.inventory) || 0;

      return {
        _id: product._id,
        title: product.title,
        totalInventory,
        updatedAt: product.updatedAt,
      };
    });

    const outOfStock = stockRows
      .filter((row) => row.totalInventory <= 0)
      .sort((a, b) => a.totalInventory - b.totalInventory)
      .slice(0, 8);

    const lowStock = stockRows
      .filter(
        (row) =>
          row.totalInventory > 0 && row.totalInventory <= lowStockThreshold,
      )
      .sort((a, b) => a.totalInventory - b.totalInventory)
      .slice(0, 8);

    // Build 12-month revenue array with labels
    const MONTH_NAMES = [
      "Jan",
      "Feb",
      "Mar",
      "Apr",
      "May",
      "Jun",
      "Jul",
      "Aug",
      "Sep",
      "Oct",
      "Nov",
      "Dec",
    ];
    const monthlyMap = monthlyRevenueAgg.reduce((acc, row) => {
      acc[`${row._id.year}-${row._id.month}`] = {
        revenue: row.revenue,
        orders: row.orders,
      };
      return acc;
    }, {});
    const monthlyRevenue = Array.from({ length: 12 }, (_, i) => {
      const d = new Date(last12MonthsStart);
      d.setMonth(d.getMonth() + i);
      const key = `${d.getFullYear()}-${d.getMonth() + 1}`;
      return {
        month: MONTH_NAMES[d.getMonth()],
        year: d.getFullYear(),
        revenue: monthlyMap[key]?.revenue || 0,
        orders: monthlyMap[key]?.orders || 0,
      };
    });

    res.json({
      overview: {
        totalOrders,
        totalSales: salesAgg[0]?.total || 0,
        totalProfit: profitAgg[0]?.total || 0,
        pendingOrders,
      },
      reports: {
        today: todaySummary,
        yesterday: yesterdaySummary,
        last7Days: last7Summary,
        last30Days: last30Summary,
      },
      orderFlow: {
        created: totalOrders,
        pending: statusCounts.pending || 0,
        // "accepted" groups the intermediate handling states shown as accepted
        // on the Orders page (accepted / picked / approved).
        accepted:
          (statusCounts.accepted || 0) +
          (statusCounts.picked || 0) +
          (statusCounts.approved || 0),
        confirmed: statusCounts.confirmed || 0,
        processing: statusCounts.processing || 0,
        sentToCourier: statusCounts.shipped || 0,
        delivered: statusCounts.delivered || 0,
        returned: statusCounts.returned || 0,
        cancelled: statusCounts.cancelled || 0,
        rejected: statusCounts.rejected || 0,
        failed: statusCounts.failed || 0,
      },
      recentOrders,
      topSellingProducts: topProductsAgg,
      hourlyRevenue,
      monthlyRevenue,
      paymentBreakdown: paymentMethodAgg.map((p) => ({
        method: p._id || "unknown",
        revenue: p.revenue,
        count: p.count,
      })),
      customerStats: {
        newLast30Days: newCustomersCount,
        returningCustomers: returningCustomersCount[0]?.total || 0,
      },
      stock: {
        threshold: lowStockThreshold,
        outOfStockCount: stockRows.filter((row) => row.totalInventory <= 0)
          .length,
        lowStockCount: stockRows.filter(
          (row) =>
            row.totalInventory > 0 && row.totalInventory <= lowStockThreshold,
        ).length,
        outOfStock,
        lowStock,
      },
      actionCenter: {
        pendingOrders,
        processingOrders,
        unpaidOnlineOrders,
        lowStockCount: stockRows.filter(
          (row) =>
            row.totalInventory > 0 && row.totalInventory <= lowStockThreshold,
        ).length,
      },
      generatedAt: now,
    });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// GET /api/admin/notifications/orders?since=<ISO date> — recent orders for the
// dashboard notification bell. Lightweight by design (no aggregations) so it
// can be polled frequently.
router.get(
  "/notifications/orders",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const since = req.query.since
        ? new Date(req.query.since)
        : new Date(Date.now() - 24 * 60 * 60 * 1000);
      const orders = await Order.find(
        { createdAt: { $gt: since } },
        "orderNo billingDetails userEmail total status paymentMethod createdAt",
      )
        .sort({ createdAt: -1 })
        .limit(20)
        .lean();

      res.json({
        ok: true,
        count: orders.length,
        serverTime: new Date(),
        orders: orders.map((o) => ({
          _id: o._id,
          orderId: formatOrderIdSuffix(o._id),
          orderNumber: formatOrderNumber(o),
          customerName: o.billingDetails?.name || o.userEmail || "Guest",
          total: o.total,
          status: o.status,
          paymentMethod: o.paymentMethod,
          createdAt: o.createdAt,
        })),
      });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// GET /api/admin/warranty — flattened per-item warranty & invoice lookup panel
router.get(
  "/warranty",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const { q = "", status = "all", page = 1, limit = 30 } = req.query;
      const filter = { deletedAt: null };
      const trimmed = String(q || "").trim().replace(/^#/, "");
      if (trimmed) {
        const orClauses = [
          { "billingDetails.name": { $regex: trimmed, $options: "i" } },
          { "billingDetails.phone": { $regex: trimmed, $options: "i" } },
          { "items.title": { $regex: trimmed, $options: "i" } },
          { invoiceNo: { $regex: trimmed, $options: "i" } },
        ];
        const invMatch = trimmed.match(/^inv-(?:pk)?0*(\d+)$/i);
        if (invMatch) {
          orClauses.push({ invoiceNo: `INV-${invMatch[1]}` });
          orClauses.push({ orderNo: Number(invMatch[1]) });
        }
        const pkMatch = trimmed.match(/^pk0*(\d+)$/i);
        if (pkMatch) {
          orClauses.push({ orderNo: Number(pkMatch[1]) });
        }
        filter.$or = orClauses;
      }

      const orders = await Order.find(filter)
        .sort({ createdAt: -1 })
        .limit(300)
        .lean();

      const now = new Date();
      const rows = [];
      for (const order of orders) {
        const invoiceNo = formatInvoiceNumber(order);
        const orderNumber = formatOrderNumber(order);
        const items = Array.isArray(order.items) ? order.items : [];
        items.forEach((item, itemIndex) => {
          const warranty = getItemWarrantyStatus(item, now);
          if (status && status !== "all" && warranty.status !== status) return;
          rows.push({
            orderId: String(order._id),
            orderNo: order.orderNo ?? null,
            orderNumber,
            invoiceNo,
            orderStatus: order.status,
            createdAt: order.createdAt,
            customerName: order.billingDetails?.name || "—",
            phone: order.billingDetails?.phone || "",
            payment: {
              method: order.paymentMethod || "cash-on-delivery",
              status: order.paymentStatus || "cod",
              subtotal: Number(order.subtotal) || 0,
              shipping: Number(order.shipping) || 0,
              discount: Number(order.discount) || 0,
              total: Number(order.total) || 0,
            },
            itemIndex,
            productId: item.productId || null,
            title: item.title || "—",
            quantity: Number(item.quantity) || 1,
            price: Number(item.price) || 0,
            warrantyDays: Number(item.warrantyDays) || 0,
            warrantyLabel: item.warrantyLabel || "",
            warranty,
          });
        });
      }

      const p = Math.max(1, parseInt(page) || 1);
      const l = Math.min(100, Math.max(1, parseInt(limit) || 30));
      const total = rows.length;
      const paginated = rows.slice((p - 1) * l, p * l);

      res.json({
        ok: true,
        total,
        page: p,
        limit: l,
        rows: paginated,
      });
    } catch (err) {
      res.status(500).json({ error: err.message || "Could not load warranty list." });
    }
  },
);

// PATCH /api/admin/orders/:id/warranty — manual start/edit/void warranty controls
router.patch(
  "/orders/:id/warranty",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const order = await Order.findById(req.params.id);
      if (!order) return res.status(404).json({ error: "Order not found" });

      const { action, deliveredAt, reason, itemIndex } = req.body || {};
      if (action === "start") {
        const startDate = deliveredAt ? new Date(deliveredAt) : new Date();
        stampOrderWarranty(order, startDate, { force: true });
      } else if (action === "void") {
        voidOrderWarranty(
          order,
          reason || "Manually voided by admin",
          itemIndex != null ? Number(itemIndex) : null,
        );
      } else {
        return res.status(400).json({ error: "Invalid action. Use 'start' or 'void'." });
      }

      if (!order.invoiceNo && order.orderNo != null) {
        order.invoiceNo = formatInvoiceNumber(order);
      }
      await order.save();

      res.json({
        ok: true,
        invoiceNo: formatInvoiceNumber(order),
        items: (order.items || []).map((item) => ({
          ...(typeof item.toObject === "function" ? item.toObject() : item),
          warranty: getItemWarrantyStatus(item),
        })),
      });
    } catch (err) {
      res.status(500).json({ error: err.message || "Could not update warranty." });
    }
  },
);

// GET /api/admin/orders
router.get(
  "/orders",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const {
        page = 1,
        limit = 20,
        status,
        paymentStatus,
        paymentMethod,
        q,
        needsTracking,
        hasNote,
        dateFrom,
        dateTo,
        userId,
        trashed,
      } = req.query;
      const filter = {};
      // Recycle bin: ?trashed=true lists only trashed orders; otherwise trashed
      // orders are hidden from the dashboard.
      const inTrashView = trashed === "true" || trashed === "1";
      filter.deletedAt = inTrashView ? { $ne: null } : null;
      if (userId) filter.userId = userId;
      if (dateFrom || dateTo) {
        filter.createdAt = {};
        if (dateFrom) filter.createdAt.$gte = new Date(dateFrom);
        if (dateTo) filter.createdAt.$lte = new Date(dateTo);
      }
      if (needsTracking === "true" || needsTracking === "1") {
        filter.status = { $in: ["confirmed", "processing", "shipped"] };
        filter.$or = [
          { "shipment.trackingUrl": { $in: [null, ""] } },
          { "shipment.trackingUrl": { $exists: false } },
        ];
      } else if (status === "incomplete") {
        filter.status = {
          $in: [
            "pending",
            "accepted",
            "picked",
            "approved",
            "confirmed",
            "processing",
            "shipped",
          ],
        };
      } else if (status && status !== "all") {
        filter.status =
          status === "accepted"
            ? { $in: ["accepted", "picked", "approved"] }
            : status;
      }
      if (hasNote === "1" || hasNote === "true") {
        filter["billingDetails.note"] = { $exists: true, $ne: "" };
      }
      if (paymentStatus && paymentStatus !== "all")
        filter.paymentStatus = paymentStatus;
      if (paymentMethod && paymentMethod !== "all")
        filter.paymentMethod = paymentMethod;
      if (q) {
        const orClauses = [
          { _id: q.match(/^[a-f\d]{24}$/i) ? q : null },
          { "billingDetails.name": { $regex: q, $options: "i" } },
          { "billingDetails.phone": { $regex: q, $options: "i" } },
          { userEmail: { $regex: q, $options: "i" } },
          { transactionId: { $regex: q, $options: "i" } },
        ].filter((c) => Object.values(c)[0] !== null);

        // Search by the short 8-char order ID (the suffix shown in the
        // dashboard, e.g. "#A1B2C3D4"). Strip a leading '#' and match the last
        // 8 hex chars of the stringified _id, allowing partial suffixes too.
        const idQuery = q.trim().replace(/^#/, "");
        // New-style "INV-100000" invoice number → match invoiceNo or orderNo.
        const invMatch = idQuery.match(/^inv-0*(\d+)$/i);
        if (invMatch) {
          orClauses.push({ invoiceNo: `INV-${invMatch[1]}` });
          orClauses.push({ orderNo: Number(invMatch[1]) });
        }
        // New-style "pk100000" order number → match numeric orderNo directly.
        const pkMatch = idQuery.match(/^pk0*(\d+)$/i);
        if (pkMatch) {
          orClauses.push({ orderNo: Number(pkMatch[1]) });
        }
        if (/^[a-f\d]{1,8}$/i.test(idQuery)) {
          const escaped = idQuery
            .toUpperCase()
            .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          orClauses.push({
            $expr: {
              $regexMatch: {
                input: {
                  $toUpper: { $substr: [{ $toString: "$_id" }, 16, 8] },
                },
                regex: escaped,
              },
            },
          });
        }

        filter.$or = orClauses;
      }
      const skip = (parseInt(page) - 1) * parseInt(limit);
      const [ordersRaw, total] = await Promise.all([
        Order.find(filter)
          // trash view sorts by when items were trashed (newest first)
          .sort(inTrashView ? { deletedAt: -1 } : { createdAt: -1 })
          .skip(skip)
          .limit(parseInt(limit))
          .lean(),
        Order.countDocuments(filter),
      ]);
      // Resolve any ObjectId-shaped changedBy values into admin names for display
      await resolveChangedByNames(
        ordersRaw.flatMap((o) => o.statusHistory || []),
      );
      // hide the owner's own status changes from the "by …" attribution
      const ordersOwnerSet = await getOwnerIdentitySet();
      for (const o of ordersRaw) {
        if (Array.isArray(o.statusHistory)) {
          o.statusHistory = o.statusHistory.filter(
            (ev) => !isOwnerActor(ordersOwnerSet, ev?.changedBy),
          );
        }
      }
      const courierSlugs = [
        ...new Set(
          ordersRaw
            .map((order) => order.shipment?.courier)
            .filter(Boolean),
        ),
      ];
      const courierDocs = courierSlugs.length
        ? await Courier.find({ slug: { $in: courierSlugs } })
            .select("slug name")
            .lean()
        : [];
      const courierNames = new Map(
        courierDocs.map((courier) => [courier.slug, courier.name]),
      );
      const orders = await Promise.all(
        ordersRaw.map(async (order) => ({
          ...order,
          orderId: formatOrderIdSuffix(order._id),
          orderNumber: formatOrderNumber(order),
          courierName: courierNames.get(order.shipment?.courier) || null,
          customerUserId: await resolveCustomerUserId(order),
        })),
      );
      // Summary counts
      const [
        pending,
        accepted,
        rejected,
        confirmed,
        processing,
        shipped,
        delivered,
        returned,
        cancelled,
        failed,
      ] = await Promise.all([
        // stat counts exclude trashed orders so the tab badges + revenue stay accurate
        Order.countDocuments({ status: "pending", deletedAt: null }),
        Order.countDocuments({
          status: { $in: ["accepted", "picked", "approved"] },
          deletedAt: null,
        }),
        Order.countDocuments({ status: "rejected", deletedAt: null }),
        Order.countDocuments({ status: "confirmed", deletedAt: null }),
        Order.countDocuments({ status: "processing", deletedAt: null }),
        Order.countDocuments({ status: "shipped", deletedAt: null }),
        Order.countDocuments({ status: "delivered", deletedAt: null }),
        Order.countDocuments({ status: "returned", deletedAt: null }),
        Order.countDocuments({ status: "cancelled", deletedAt: null }),
        Order.countDocuments({ status: "failed", deletedAt: null }),
      ]);
      const revenueAgg = await Order.aggregate([
        {
          $match: {
            status: { $nin: ["cancelled", "failed"] },
            deletedAt: null,
          },
        },
        { $group: { _id: null, total: { $sum: "$total" } } },
      ]);
      res.json({
        orders,
        total,
        pages: Math.ceil(total / parseInt(limit)),
        stats: {
          all: total,
          pending,
          accepted,
          rejected,
          confirmed,
          processing,
          shipped,
          delivered,
          returned,
          cancelled,
          failed,
          revenue: revenueAgg[0]?.total || 0,
        },
      });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// GET /api/admin/warranty — flattened per-item warranty & invoice lookup panel
router.get(
  "/warranty",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const { q = "", status = "all", page = 1, limit = 30 } = req.query;
      const filter = { deletedAt: null };
      const trimmed = String(q || "").trim().replace(/^#/, "");
      if (trimmed) {
        const orClauses = [
          { "billingDetails.name": { $regex: trimmed, $options: "i" } },
          { "billingDetails.phone": { $regex: trimmed, $options: "i" } },
          { "items.title": { $regex: trimmed, $options: "i" } },
          { invoiceNo: { $regex: trimmed, $options: "i" } },
        ];
        const invMatch = trimmed.match(/^inv-(?:pk)?0*(\d+)$/i);
        if (invMatch) {
          orClauses.push({ invoiceNo: `INV-${invMatch[1]}` });
          orClauses.push({ orderNo: Number(invMatch[1]) });
        }
        const pkMatch = trimmed.match(/^pk0*(\d+)$/i);
        if (pkMatch) {
          orClauses.push({ orderNo: Number(pkMatch[1]) });
        }
        filter.$or = orClauses;
      }

      const orders = await Order.find(filter)
        .sort({ createdAt: -1 })
        .limit(300)
        .lean();

      const now = new Date();
      const rows = [];
      for (const order of orders) {
        const invoiceNo = formatInvoiceNumber(order);
        const orderNumber = formatOrderNumber(order);
        const items = Array.isArray(order.items) ? order.items : [];
        items.forEach((item, itemIndex) => {
          const warranty = getItemWarrantyStatus(item, now);
          if (status && status !== "all" && warranty.status !== status) return;
          rows.push({
            orderId: String(order._id),
            orderNo: order.orderNo ?? null,
            orderNumber,
            invoiceNo,
            orderStatus: order.status,
            createdAt: order.createdAt,
            customerName: order.billingDetails?.name || "—",
            phone: order.billingDetails?.phone || "",
            payment: {
              method: order.paymentMethod || "cash-on-delivery",
              status: order.paymentStatus || "cod",
              subtotal: Number(order.subtotal) || 0,
              shipping: Number(order.shipping) || 0,
              discount: Number(order.discount) || 0,
              total: Number(order.total) || 0,
            },
            itemIndex,
            productId: item.productId || null,
            title: item.title || "—",
            quantity: Number(item.quantity) || 1,
            price: Number(item.price) || 0,
            warrantyDays: Number(item.warrantyDays) || 0,
            warrantyLabel: item.warrantyLabel || "",
            warranty,
          });
        });
      }

      const p = Math.max(1, parseInt(page) || 1);
      const l = Math.min(100, Math.max(1, parseInt(limit) || 30));
      const total = rows.length;
      const paginated = rows.slice((p - 1) * l, p * l);

      res.json({
        ok: true,
        total,
        page: p,
        limit: l,
        rows: paginated,
      });
    } catch (err) {
      res.status(500).json({ error: err.message || "Could not load warranty list." });
    }
  },
);

// PATCH /api/admin/orders/:id/warranty — manual start/edit/void warranty controls
router.patch(
  "/orders/:id/warranty",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const order = await Order.findById(req.params.id);
      if (!order) return res.status(404).json({ error: "Order not found" });

      const { action, deliveredAt, reason, itemIndex } = req.body || {};
      if (action === "start") {
        const startDate = deliveredAt ? new Date(deliveredAt) : new Date();
        stampOrderWarranty(order, startDate, { force: true });
      } else if (action === "void") {
        voidOrderWarranty(
          order,
          reason || "Manually voided by admin",
          itemIndex != null ? Number(itemIndex) : null,
        );
      } else {
        return res.status(400).json({ error: "Invalid action. Use 'start' or 'void'." });
      }

      if (!order.invoiceNo && order.orderNo != null) {
        order.invoiceNo = formatInvoiceNumber(order);
      }
      await order.save();

      res.json({
        ok: true,
        invoiceNo: formatInvoiceNumber(order),
        items: (order.items || []).map((item) => ({
          ...(typeof item.toObject === "function" ? item.toObject() : item),
          warranty: getItemWarrantyStatus(item),
        })),
      });
    } catch (err) {
      res.status(500).json({ error: err.message || "Could not update warranty." });
    }
  },
);

// GET /api/admin/orders/timeline — recent status-change events across all orders
router.get(
  "/orders/timeline",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const limit = Math.min(parseInt(req.query.limit) || 50, 100);
      const orders = await Order.find(
        { "statusHistory.0": { $exists: true } },
        {
          _id: 1,
          "billingDetails.name": 1,
          "billingDetails.phone": 1,
          status: 1,
          total: 1,
          statusHistory: 1,
          createdAt: 1,
        },
      )
        .sort({ updatedAt: -1 })
        .limit(limit)
        .lean();

      const events = [];
      for (const order of orders) {
        for (const ev of order.statusHistory || []) {
          events.push({
            orderId: order._id,
            orderIdShort: formatOrderNumber(order),
            customerName: order.billingDetails?.name || "—",
            customerPhone: order.billingDetails?.phone || "",
            orderTotal: order.total,
            newStatus: ev.newStatus,
            previousStatus: ev.previousStatus,
            changedBy: ev.changedBy,
            reason: ev.reason,
            at: ev.at,
          });
        }
      }
      events.sort((a, b) => new Date(b.at) - new Date(a.at));
      // Resolve any ObjectId-shaped changedBy values into admin names for display
      await resolveChangedByNames(events);
      // hide the owner's own status changes from the timeline entirely
      const timelineOwnerSet = await getOwnerIdentitySet();
      const sliced = events
        .filter((ev) => !isOwnerActor(timelineOwnerSet, ev?.changedBy))
        .slice(0, limit);
      res.json({ events: sliced });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// GET /api/admin/warranty — flattened per-item warranty & invoice lookup panel
router.get(
  "/warranty",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const { q = "", status = "all", page = 1, limit = 30 } = req.query;
      const filter = { deletedAt: null };
      const trimmed = String(q || "").trim().replace(/^#/, "");
      if (trimmed) {
        const orClauses = [
          { "billingDetails.name": { $regex: trimmed, $options: "i" } },
          { "billingDetails.phone": { $regex: trimmed, $options: "i" } },
          { "items.title": { $regex: trimmed, $options: "i" } },
          { invoiceNo: { $regex: trimmed, $options: "i" } },
        ];
        const invMatch = trimmed.match(/^inv-(?:pk)?0*(\d+)$/i);
        if (invMatch) {
          orClauses.push({ invoiceNo: `INV-${invMatch[1]}` });
          orClauses.push({ orderNo: Number(invMatch[1]) });
        }
        const pkMatch = trimmed.match(/^pk0*(\d+)$/i);
        if (pkMatch) {
          orClauses.push({ orderNo: Number(pkMatch[1]) });
        }
        filter.$or = orClauses;
      }

      const orders = await Order.find(filter)
        .sort({ createdAt: -1 })
        .limit(300)
        .lean();

      const now = new Date();
      const rows = [];
      for (const order of orders) {
        const invoiceNo = formatInvoiceNumber(order);
        const orderNumber = formatOrderNumber(order);
        const items = Array.isArray(order.items) ? order.items : [];
        items.forEach((item, itemIndex) => {
          const warranty = getItemWarrantyStatus(item, now);
          if (status && status !== "all" && warranty.status !== status) return;
          rows.push({
            orderId: String(order._id),
            orderNo: order.orderNo ?? null,
            orderNumber,
            invoiceNo,
            orderStatus: order.status,
            createdAt: order.createdAt,
            customerName: order.billingDetails?.name || "—",
            phone: order.billingDetails?.phone || "",
            payment: {
              method: order.paymentMethod || "cash-on-delivery",
              status: order.paymentStatus || "cod",
              subtotal: Number(order.subtotal) || 0,
              shipping: Number(order.shipping) || 0,
              discount: Number(order.discount) || 0,
              total: Number(order.total) || 0,
            },
            itemIndex,
            productId: item.productId || null,
            title: item.title || "—",
            quantity: Number(item.quantity) || 1,
            price: Number(item.price) || 0,
            warrantyDays: Number(item.warrantyDays) || 0,
            warrantyLabel: item.warrantyLabel || "",
            warranty,
          });
        });
      }

      const p = Math.max(1, parseInt(page) || 1);
      const l = Math.min(100, Math.max(1, parseInt(limit) || 30));
      const total = rows.length;
      const paginated = rows.slice((p - 1) * l, p * l);

      res.json({
        ok: true,
        total,
        page: p,
        limit: l,
        rows: paginated,
      });
    } catch (err) {
      res.status(500).json({ error: err.message || "Could not load warranty list." });
    }
  },
);

// PATCH /api/admin/orders/:id/warranty — manual start/edit/void warranty controls
router.patch(
  "/orders/:id/warranty",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const order = await Order.findById(req.params.id);
      if (!order) return res.status(404).json({ error: "Order not found" });

      const { action, deliveredAt, reason, itemIndex } = req.body || {};
      if (action === "start") {
        const startDate = deliveredAt ? new Date(deliveredAt) : new Date();
        stampOrderWarranty(order, startDate, { force: true });
      } else if (action === "void") {
        voidOrderWarranty(
          order,
          reason || "Manually voided by admin",
          itemIndex != null ? Number(itemIndex) : null,
        );
      } else {
        return res.status(400).json({ error: "Invalid action. Use 'start' or 'void'." });
      }

      if (!order.invoiceNo && order.orderNo != null) {
        order.invoiceNo = formatInvoiceNumber(order);
      }
      await order.save();

      res.json({
        ok: true,
        invoiceNo: formatInvoiceNumber(order),
        items: (order.items || []).map((item) => ({
          ...(typeof item.toObject === "function" ? item.toObject() : item),
          warranty: getItemWarrantyStatus(item),
        })),
      });
    } catch (err) {
      res.status(500).json({ error: err.message || "Could not update warranty." });
    }
  },
);

// GET /api/admin/orders/returns — list orders with status "returned"
router.get(
  "/orders/returns",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const { page = 1, limit = 20, status, q } = req.query;

      // Base: all orders whose delivery status is "returned" (exclude trashed)
      const filter = { status: "returned", deletedAt: null };

      // Sub-filter by returnRequest processing status
      if (status && status !== "all") {
        if (status === "pending") {
          // pending = no returnRequest yet, OR returnRequest.status is pending
          filter.$or = [
            { returnRequest: null },
            { returnRequest: { $exists: false } },
            { "returnRequest.status": "pending" },
          ];
        } else {
          filter["returnRequest.status"] = status;
        }
      }

      if (q) {
        const qFilter = [
          { _id: q.match(/^[a-f\d]{24}$/i) ? q : null },
          { "billingDetails.name": { $regex: q, $options: "i" } },
          { "billingDetails.phone": { $regex: q, $options: "i" } },
        ].filter((c) => Object.values(c)[0] !== null);
        if (filter.$or) {
          filter.$and = [{ $or: filter.$or }, { $or: qFilter }];
          delete filter.$or;
        } else {
          filter.$or = qFilter;
        }
      }

      const skip = (parseInt(page) - 1) * parseInt(limit);
      const [ordersRaw, total] = await Promise.all([
        Order.find(filter)
          .sort({ updatedAt: -1 })
          .skip(skip)
          .limit(parseInt(limit))
          .lean(),
        Order.countDocuments(filter),
      ]);

      // Resolve any ObjectId-shaped changedBy values into admin names for display
      await resolveChangedByNames(
        ordersRaw.flatMap((o) => o.statusHistory || []),
      );
      // hide the owner's own status changes from the "by …" attribution
      const ordersOwnerSet = await getOwnerIdentitySet();
      for (const o of ordersRaw) {
        if (Array.isArray(o.statusHistory)) {
          o.statusHistory = o.statusHistory.filter(
            (ev) => !isOwnerActor(ordersOwnerSet, ev?.changedBy),
          );
        }
      }
      const orders = await Promise.all(
        ordersRaw.map(async (order) => ({
          ...order,
          orderId: formatOrderIdSuffix(order._id),
          orderNumber: formatOrderNumber(order),
          customerUserId: await resolveCustomerUserId(order),
        })),
      );

      const [approved, rejected] = await Promise.all([
        Order.countDocuments({
          status: "returned",
          "returnRequest.status": "approved",
        }),
        Order.countDocuments({
          status: "returned",
          "returnRequest.status": "rejected",
        }),
      ]);
      const pendingCount = await Order.countDocuments({
        status: "returned",
        $or: [
          { returnRequest: null },
          { returnRequest: { $exists: false } },
          { "returnRequest.status": "pending" },
        ],
      });
      const refundAgg = await Order.aggregate([
        { $match: { status: "returned", "returnRequest.status": "approved" } },
        {
          $group: { _id: null, total: { $sum: "$returnRequest.refundAmount" } },
        },
      ]);

      res.json({
        orders,
        total,
        pages: Math.ceil(total / parseInt(limit)),
        stats: {
          pending: pendingCount,
          approved,
          rejected,
          totalRefund: refundAgg[0]?.total || 0,
        },
      });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// POST /api/admin/orders/:id/return — create a return request
router.post(
  "/orders/:id/return",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const { reason } = req.body;
      if (!reason?.trim())
        return res.status(400).json({ error: "Reason is required" });

      const order = await Order.findById(req.params.id);
      if (!order) return res.status(404).json({ error: "Order not found" });
      if (order.returnRequest)
        return res
          .status(409)
          .json({ error: "A return request already exists for this order" });

      order.returnRequest = {
        reason: reason.trim(),
        requestedAt: new Date(),
        status: "pending",
        refundAmount: 0,
        adminNote: "",
        resolvedAt: null,
        resolvedBy: "",
      };
      await order.save();
      res.json(order);
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// PUT /api/admin/orders/:id/return — approve or reject a return request
router.put(
  "/orders/:id/return",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const { status, refundAmount, adminNote } = req.body;
      if (!["pending", "approved", "rejected"].includes(status)) {
        return res.status(400).json({ error: "Invalid status" });
      }

      const order = await Order.findById(req.params.id);
      if (!order) return res.status(404).json({ error: "Order not found" });

      // Auto-create returnRequest if order is "returned" but has no request yet
      if (!order.returnRequest) {
        if (order.status !== "returned")
          return res
            .status(404)
            .json({ error: "No return request found for this order" });
        order.returnRequest = {
          reason: "",
          requestedAt: new Date(),
          status: "pending",
          refundAmount: 0,
          adminNote: "",
        };
      }

      const prevStatus = order.returnRequest.status;
      order.returnRequest.status = status;
      if (adminNote !== undefined)
        order.returnRequest.adminNote = adminNote.trim();
      if (refundAmount !== undefined)
        order.returnRequest.refundAmount = Math.max(
          0,
          Number(refundAmount) || 0,
        );
      if (status !== "pending") {
        order.returnRequest.resolvedAt = new Date();
        order.returnRequest.resolvedBy =
          req.admin?.name || req.admin?.email || "admin";
      }

      if (prevStatus !== status) {
        const changedBy = req.admin?.name || req.admin?.email || "admin";
        const note = adminNote?.trim() || "";
        appendStatusHistory(order, {
          previousStatus: `return-${prevStatus}`,
          newStatus: `return-${status}`,
          reason: note,
          changedBy,
        });
      }

      await order.save();
      res.json(order);
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// DELETE /api/admin/orders/:id/return — remove a return request
router.delete(
  "/orders/:id/return",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const order = await Order.findById(req.params.id);
      if (!order) return res.status(404).json({ error: "Order not found" });

      order.returnRequest = null;
      await order.save();
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// GET /api/admin/warranty — flattened per-item warranty & invoice lookup panel
router.get(
  "/warranty",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const { q = "", status = "all", page = 1, limit = 30 } = req.query;
      const filter = { deletedAt: null };
      const trimmed = String(q || "").trim().replace(/^#/, "");
      if (trimmed) {
        const orClauses = [
          { "billingDetails.name": { $regex: trimmed, $options: "i" } },
          { "billingDetails.phone": { $regex: trimmed, $options: "i" } },
          { "items.title": { $regex: trimmed, $options: "i" } },
          { invoiceNo: { $regex: trimmed, $options: "i" } },
        ];
        const invMatch = trimmed.match(/^inv-(?:pk)?0*(\d+)$/i);
        if (invMatch) {
          orClauses.push({ invoiceNo: `INV-${invMatch[1]}` });
          orClauses.push({ orderNo: Number(invMatch[1]) });
        }
        const pkMatch = trimmed.match(/^pk0*(\d+)$/i);
        if (pkMatch) {
          orClauses.push({ orderNo: Number(pkMatch[1]) });
        }
        filter.$or = orClauses;
      }

      const orders = await Order.find(filter)
        .sort({ createdAt: -1 })
        .limit(300)
        .lean();

      const now = new Date();
      const rows = [];
      for (const order of orders) {
        const invoiceNo = formatInvoiceNumber(order);
        const orderNumber = formatOrderNumber(order);
        const items = Array.isArray(order.items) ? order.items : [];
        items.forEach((item, itemIndex) => {
          const warranty = getItemWarrantyStatus(item, now);
          if (status && status !== "all" && warranty.status !== status) return;
          rows.push({
            orderId: String(order._id),
            orderNo: order.orderNo ?? null,
            orderNumber,
            invoiceNo,
            orderStatus: order.status,
            createdAt: order.createdAt,
            customerName: order.billingDetails?.name || "—",
            phone: order.billingDetails?.phone || "",
            payment: {
              method: order.paymentMethod || "cash-on-delivery",
              status: order.paymentStatus || "cod",
              subtotal: Number(order.subtotal) || 0,
              shipping: Number(order.shipping) || 0,
              discount: Number(order.discount) || 0,
              total: Number(order.total) || 0,
            },
            itemIndex,
            productId: item.productId || null,
            title: item.title || "—",
            quantity: Number(item.quantity) || 1,
            price: Number(item.price) || 0,
            warrantyDays: Number(item.warrantyDays) || 0,
            warrantyLabel: item.warrantyLabel || "",
            warranty,
          });
        });
      }

      const p = Math.max(1, parseInt(page) || 1);
      const l = Math.min(100, Math.max(1, parseInt(limit) || 30));
      const total = rows.length;
      const paginated = rows.slice((p - 1) * l, p * l);

      res.json({
        ok: true,
        total,
        page: p,
        limit: l,
        rows: paginated,
      });
    } catch (err) {
      res.status(500).json({ error: err.message || "Could not load warranty list." });
    }
  },
);

// PATCH /api/admin/orders/:id/warranty — manual start/edit/void warranty controls
router.patch(
  "/orders/:id/warranty",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const order = await Order.findById(req.params.id);
      if (!order) return res.status(404).json({ error: "Order not found" });

      const { action, deliveredAt, reason, itemIndex } = req.body || {};
      if (action === "start") {
        const startDate = deliveredAt ? new Date(deliveredAt) : new Date();
        stampOrderWarranty(order, startDate, { force: true });
      } else if (action === "void") {
        voidOrderWarranty(
          order,
          reason || "Manually voided by admin",
          itemIndex != null ? Number(itemIndex) : null,
        );
      } else {
        return res.status(400).json({ error: "Invalid action. Use 'start' or 'void'." });
      }

      if (!order.invoiceNo && order.orderNo != null) {
        order.invoiceNo = formatInvoiceNumber(order);
      }
      await order.save();

      res.json({
        ok: true,
        invoiceNo: formatInvoiceNumber(order),
        items: (order.items || []).map((item) => ({
          ...(typeof item.toObject === "function" ? item.toObject() : item),
          warranty: getItemWarrantyStatus(item),
        })),
      });
    } catch (err) {
      res.status(500).json({ error: err.message || "Could not update warranty." });
    }
  },
);

// GET /api/admin/orders/:id
router.get(
  "/orders/:id",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      let order = await Order.findById(req.params.id);
      if (!order) return res.status(404).json({ error: "Order not found" });

      if (order.shipment?.trackingId || order.shipment?.trackingUrl) {
        try {
          const syncResult = await syncOrderShipment(order, { force: false });
          if (syncResult.ok && syncResult.order) order = syncResult.order;
        } catch {
          // sync skipped
        }
      }

      const orderObj = order.toObject();

      // Enrich order items with product barcode code for print slip
      if (orderObj.items?.length) {
        const pids = [
          ...new Set(orderObj.items.map((i) => i.productId).filter(Boolean)),
        ];
        if (pids.length) {
          const bpArr = await Product.find({ _id: { $in: pids } })
            .select("_id barcode")
            .lean();
          const bpMap = {};
          bpArr.forEach((p) => {
            if (p.barcode) bpMap[p._id.toString()] = p.barcode;
          });
          orderObj.items = orderObj.items.map((item) => ({
            ...item,
            barcode: bpMap[item.productId] || null,
          }));
        }
      }

      let customerTags = [];
      if (orderObj.userId) {
        const user = await User.findById(orderObj.userId)
          .populate("tags")
          .lean();
        customerTags = user?.tags || [];
      } else if (orderObj.billingDetails?.email || orderObj.userEmail) {
        const email = orderObj.billingDetails?.email || orderObj.userEmail;
        const user = await User.findOne({ email }).populate("tags").lean();
        customerTags = user?.tags || [];
      }

      await ensureDefaultCouriers();
      const courierDoc = orderObj.shipment?.courier
        ? await Courier.findOne({ slug: orderObj.shipment.courier }).lean()
        : null;

      const customerUserId = await resolveCustomerUserId(orderObj);

      // Resolve any ObjectId-shaped changedBy values into admin names for display
      await resolveChangedByNames(orderObj.statusHistory || []);

      res.json({
        ...orderObj,
        orderId: formatOrderIdSuffix(orderObj._id),
        orderNumber: formatOrderNumber(orderObj),
        customerTags,
        customerUserId,
        courierName: courierDoc?.name || orderObj.shipment?.courier || null,
      });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// PUT /api/admin/orders/:id/status
router.put(
  "/orders/:id/status",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const VALID = [
        "pending",
        "accepted",
        "picked",
        "approved",
        "rejected",
        "confirmed",
        "processing",
        "shipped",
        "delivered",
        "returned",
        "failed",
        "cancelled",
      ];
      const { status, reason } = req.body;
      if (!VALID.includes(status))
        return res.status(400).json({ error: "Invalid status" });
      // reason is optional — a status change may be recorded without one
      const order = await Order.findById(req.params.id);
      if (!order) return res.status(404).json({ error: "Order not found" });
      const previousStatus = order.status;
      applyOrderStatusChange(order, status, {
        reason: String(reason || "").trim(),
        changedBy:
          req.admin?.name ||
          req.admin?.email ||
          String(req.admin?._id || "admin"),
      });
      if (status === "delivered") {
        await creditOrderRewardPoints(order);
      } else if (
        ["cancelled", "failed"].includes(status) &&
        order.userId &&
        order.rewardPointsRedeemed > 0 &&
        !order.rewardPointsRefunded
      ) {
        await refundOrderRewardPoints(order);
      }
      await order.save();
      if (["cancelled", "failed"].includes(status) && !["cancelled", "failed"].includes(previousStatus)) {
        await releaseOrderStock(order);
      }
      if (status === "cancelled") {
        await sendOrderCancelledEmail(order, {
          reason: String(reason || "").trim(),
          cancelledBy: "admin",
        }).catch(() => {});
      } else if (status === "confirmed") {
        await sendOrderConfirmedEmail(order).catch(() => {});
      }
      res.json(order);
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// PUT /api/admin/orders/:id/payment-status
router.put(
  "/orders/:id/payment-status",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const VALID = ["unpaid", "cod", "paid", "failed", "cancelled"];
      const { paymentStatus, paidAmount } = req.body;
      if (!VALID.includes(paymentStatus))
        return res.status(400).json({ error: "Invalid payment status" });
      const order = await Order.findById(req.params.id);
      if (!order) return res.status(404).json({ error: "Order not found" });
      order.paymentStatus = paymentStatus;
      if (typeof paidAmount !== "undefined") {
        order.paidAmount = Number(paidAmount) || 0;
      } else if (paymentStatus === "paid") {
        order.paidAmount = order.total || 0;
      }
      order.updatedAt = new Date();
      await order.save();
      const customerUserId = await resolveCustomerUserId(order);
      res.json({ ...order.toObject(), customerUserId });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// PUT /api/admin/orders/:id/line-items — update items, shipping, discount; recalc totals
router.put(
  "/orders/:id/line-items",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const order = await Order.findById(req.params.id);
      if (!order) return res.status(404).json({ error: "Order not found" });

      const { items, shipping, discount, subtotal } = req.body || {};

      if (Array.isArray(items)) {
        if (items.length === 0) {
          return res
            .status(400)
            .json({ error: "Order must have at least one item." });
        }
        order.items = items.map((item) => ({
          productId: item.productId || null,
          title: String(item.title || "").trim() || "Item",
          price: Math.max(0, Number(item.price) || 0),
          quantity: Math.max(1, Number(item.quantity) || 1),
          image: item.image || null,
          color: item.color || null,
          size: item.size || null,
          attrGroup: item.attrGroup || null,
          attrValue: item.attrValue || null,
          attributes:
            item.attributes && typeof item.attributes === "object"
              ? item.attributes
              : null,
          rewardPoints: Number(item.rewardPoints) || 0,
        }));
        order.subtotal = order.items.reduce(
          (sum, item) => sum + item.price * item.quantity,
          0,
        );
      }

      // Explicit subtotal override (admin editing the "Original Order" amount
      // directly). Wins over the value computed from items above.
      if (typeof subtotal !== "undefined") {
        order.subtotal = Math.max(0, Number(subtotal) || 0);
      }

      if (typeof shipping !== "undefined") {
        order.shipping = Math.max(0, Number(shipping) || 0);
      }
      if (typeof discount !== "undefined") {
        order.discount = Math.max(0, Number(discount) || 0);
      }

      order.total = Math.max(
        0,
        (order.subtotal || 0) + (order.shipping || 0) - (order.discount || 0),
      );
      order.updatedAt = new Date();
      await order.save();
      const customerUserId = await resolveCustomerUserId(order);
      res.json({ ...order.toObject(), customerUserId });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// GET /api/admin/couriers/sync-config — which couriers support API sync (for admin UI)
router.get("/couriers/sync-config", requireAdmin, async (req, res) => {
  res.json(await getCourierSyncConfig());
});

// GET /api/admin/couriers/booking-options — couriers ready for API parcel booking
router.get("/couriers/booking-options", requireAdmin, async (req, res) => {
  try {
    const items = await listBookableCouriers();
    res.json({ items });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// GET /api/admin/rewards — all users & orders with reward activity
router.get(
  "/rewards",
  requireAdmin,
  requirePermission("products.rewards"),
  async (req, res) => {
    try {
      const settings = await getRewardSettings();
      const users = await User.find({ rewardPointsBalance: { $gt: 0 } })
        .select("name email rewardPointsBalance createdAt")
        .sort({ rewardPointsBalance: -1 })
        .limit(200)
        .lean();

      const orders = await Order.find({
        $or: [
          { rewardPointsEarned: { $gt: 0 } },
          { rewardPointsRedeemed: { $gt: 0 } },
        ],
      })
        .sort({ createdAt: -1 })
        .limit(300)
        .lean();

      const orderRows = [];
      for (const order of orders) {
        const items = await enrichOrderItemsWithRewardPoints(order.items);
        orderRows.push({
          _id: order._id,
          orderId: formatOrderIdSuffix(order._id),
          orderNumber: formatOrderNumber(order),
          userId: order.userId,
          customerName: order.billingDetails?.name,
          status: order.status,
          createdAt: order.createdAt,
          rewardPointsEarned:
            order.rewardPointsEarned ?? calcItemsRewardPoints(items),
          rewardPointsRedeemed: order.rewardPointsRedeemed || 0,
          rewardPointsDiscount: order.rewardPointsDiscount || 0,
          credited: Boolean(order.rewardPointsCredited),
          items,
        });
      }

      const totalBalance = users.reduce(
        (s, u) => s + (u.rewardPointsBalance || 0),
        0,
      );
      const totalRedeemed = orderRows.reduce(
        (s, o) => s + (o.rewardPointsRedeemed || 0),
        0,
      );
      const totalEarned = orderRows.reduce(
        (s, o) => s + (o.rewardPointsEarned || 0),
        0,
      );

      res.json({
        settings,
        pointsPerTk: settings.pointsPerTk || POINTS_PER_TK,
        stats: {
          usersWithBalance: users.length,
          totalBalance,
          totalBalanceTk: pointsToTk(totalBalance, settings.pointsPerTk),
          totalEarned,
          totalRedeemed,
          ordersWithRewards: orderRows.length,
        },
        users,
        orders: orderRows,
      });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.put(
  "/rewards/settings",
  requireAdmin,
  requirePermission("products.rewards"),
  async (req, res) => {
    try {
      const input = req.body || {};
      const booleanFields = [
        "enabled",
        "registrationPointsEnabled",
        "expiryEnabled",
      ];
      const numericRules = {
        registrationPoints: { min: 0 },
        purchaseRewardPercentage: { min: 0 },
        minPointsForRedemption: { min: 1 },
        pointsPerTk: { min: 1 },
        maxDiscountPerOrder: { min: 0 },
        validityDays: { min: 1 },
      };

      for (const field of booleanFields) {
        if (typeof input[field] !== "boolean") {
          return res.status(400).json({ error: `Invalid ${field} setting.` });
        }
      }

      const settings = { key: "default" };
      for (const [field, { min }] of Object.entries(numericRules)) {
        const value = Number(input[field]);
        if (!Number.isFinite(value) || value < min) {
          return res.status(400).json({ error: `Invalid ${field} setting.` });
        }
        settings[field] = value;
      }
      Object.assign(settings, Object.fromEntries(
        booleanFields.map((field) => [field, input[field]]),
      ));

      const saved = await RewardSettings.findOneAndUpdate(
        { key: "default" },
        { $set: settings },
        { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true },
      ).lean();
      res.json({ ok: true, settings: saved });
    } catch (error) {
      console.error("Failed to save reward settings:", error);
      res.status(500).json({ error: "Could not save reward settings." });
    }
  },
);

const PICKED_STATUSES = ["accepted", "picked", "approved"];

// PUT /api/admin/orders/:id/pick — pick toggle assigns picker + status accepted
router.put(
  "/orders/:id/pick",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const { pick } = req.body || {};
      const order = await Order.findById(req.params.id);
      if (!order) return res.status(404).json({ error: "Order not found" });

      const adminName = req.admin?.name || "admin";
      if (pick) {
        // Picking only claims the order (assigns a picker). It must NOT change
        // the order status — the order stays "pending" until an authorized
        // person manually confirms it (or a courier sync updates the status).
        if (order.pickedBy?.adminId) {
          if (order.pickedBy.adminId.toString() !== req.admin._id.toString()) {
            return res
              .status(400)
              .json({ error: `Already picked by ${order.pickedBy.name}` });
          }
          // Already picked by the same person — nothing to do.
        } else {
          order.pickedBy = {
            adminId: req.admin._id,
            name: adminName,
            pickedAt: new Date(),
          };
        }
      } else {
        if (
          order.pickedBy?.adminId &&
          order.pickedBy.adminId.toString() !== req.admin._id.toString() &&
          req.admin.role !== "admin"
        ) {
          return res
            .status(403)
            .json({ error: "Only the picker or an admin can unpick" });
        }
        // Unpicking only clears the picker; status is left untouched.
        order.pickedBy = null;
      }

      order.updatedAt = new Date();
      await order.save();
      res.json({
        ...order.toObject(),
        orderId: formatOrderIdSuffix(order._id),
        orderNumber: formatOrderNumber(order),
      });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// GET /api/admin/admins/:id/pick-profile — orders picked by this authorized person
router.get("/admins/:id/pick-profile", requireAdmin, async (req, res) => {
  try {
    if (req.admin.role !== "admin")
      return res.status(403).json({ error: "Admin access required" });
    const person = await Admin.findById(req.params.id).select(
      "-hashedPassword",
    );
    if (!person || isHiddenAdminEmail(person.email))
      return res.status(404).json({ error: "Not found" });

    const ordersRaw = await Order.find({ "pickedBy.adminId": person._id })
      .sort({ "pickedBy.pickedAt": -1, createdAt: -1 })
      .limit(200)
      .lean();

    const orders = ordersRaw.map((o) => ({
      ...o,
      orderId: formatOrderIdSuffix(o._id),
      orderNumber: formatOrderNumber(o),
    }));

    res.json({
      person,
      orders,
      stats: { total: orders.length },
    });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// PUT /api/admin/orders/:id/customer — update order customer info and sync user profile/address
router.put(
  "/orders/:id/customer",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const order = await Order.findById(req.params.id);
      if (!order) return res.status(404).json({ error: "Order not found" });

      const patch = req.body || {};
      const current =
        order.billingDetails?.toObject?.() || order.billingDetails || {};
      const nextBilling = {
        ...current,
        name:
          typeof patch.name !== "undefined"
            ? String(patch.name || "").trim()
            : current.name,
        phone:
          typeof patch.phone !== "undefined"
            ? String(patch.phone || "").trim()
            : current.phone,
        email:
          typeof patch.email !== "undefined"
            ? String(patch.email || "")
                .trim()
                .toLowerCase()
            : current.email,
        city:
          typeof patch.city !== "undefined"
            ? String(patch.city || "").trim()
            : current.city,
        zone:
          typeof patch.zone !== "undefined"
            ? String(patch.zone || "").trim()
            : current.zone,
        area:
          typeof patch.area !== "undefined"
            ? String(patch.area || "").trim()
            : current.area,
        address:
          typeof patch.address !== "undefined"
            ? String(patch.address || "").trim()
            : current.address,
        note:
          typeof patch.note !== "undefined"
            ? String(patch.note || "").trim()
            : current.note,
      };

      if (!nextBilling.name || !nextBilling.phone) {
        return res.status(400).json({ error: "Name and phone are required." });
      }

      order.billingDetails = nextBilling;
      order.userEmail = nextBilling.email || order.userEmail || null;
      order.updatedAt = new Date();
      await order.save();

      const shouldSyncUser = patch.syncUser !== false;
      if (shouldSyncUser) {
        let user = null;
        if (order.userId) user = await User.findById(order.userId);
        if (!user && nextBilling.email) {
          user = await User.findOne({ email: nextBilling.email });
        }
        if (!user && nextBilling.phone) {
          user = await User.findOne({ mobile: nextBilling.phone });
        }

        if (user) {
          if (nextBilling.email && nextBilling.email !== user.email) {
            const duplicate = await User.findOne({ email: nextBilling.email })
              .select("_id")
              .lean();
            if (duplicate && String(duplicate._id) !== String(user._id)) {
              return res.status(400).json({
                error: "Cannot sync email: another user already uses it.",
              });
            }
            user.email = nextBilling.email;
          }
          user.name = nextBilling.name;
          user.mobile = nextBilling.phone;

          const addressLine = [nextBilling.address, nextBilling.area]
            .filter(Boolean)
            .join(", ")
            .trim();
          if (user.addresses?.length) {
            const addr = user.addresses[0];
            addr.fullName = nextBilling.name;
            addr.email = nextBilling.email || user.email || "";
            addr.phone = nextBilling.phone;
            addr.city = nextBilling.city || "";
            addr.zone = nextBilling.zone || "";
            addr.address = addressLine || nextBilling.address || "";
          } else {
            user.addresses = [
              {
                fullName: nextBilling.name,
                email: nextBilling.email || user.email || "",
                phone: nextBilling.phone,
                city: nextBilling.city || "",
                zone: nextBilling.zone || "",
                address: addressLine || nextBilling.address || "",
                type: "Home",
              },
            ];
          }

          await user.save();
          if (!order.userId) {
            order.userId = String(user._id);
            await order.save();
          }
        }
      }

      const customerUserId = await resolveCustomerUserId(order);
      res.json({ ...order.toObject(), customerUserId });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// --- Courier management -------------------------------------------------------
router.get("/couriers", requireAdmin, async (req, res) => {
  try {
    await ensureDefaultCouriers();
    const items = await Courier.find({}).sort({ sortOrder: 1, name: 1 });
    res.json({ items });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.post("/couriers", requireAdmin, async (req, res) => {
  try {
    const { name, slug, trackingUrlTemplate, sortOrder } = req.body || {};
    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: "Courier name is required" });
    }
    const resolvedSlug =
      (slug && String(slug).trim().toLowerCase()) ||
      String(name).trim().toLowerCase().replace(/\s+/g, "_");
    const courier = await Courier.create({
      name: String(name).trim(),
      slug: resolvedSlug,
      trackingUrlTemplate: trackingUrlTemplate || "",
      sortOrder: Number.isFinite(Number(sortOrder)) ? Number(sortOrder) : 50,
      isSystem: false,
    });
    res.status(201).json({ courier });
  } catch (err) {
    res.status(500).json({
      error:
        err.code === 11000 ? "Courier slug already exists" : "Server error",
    });
  }
});

router.put("/couriers/:id", requireAdmin, async (req, res) => {
  try {
    const { name, slug, trackingUrlTemplate, sortOrder } = req.body || {};
    const courier = await Courier.findById(req.params.id);
    if (!courier) return res.status(404).json({ error: "Not found" });
    if (typeof name !== "undefined") courier.name = String(name).trim();
    if (typeof slug !== "undefined" && !courier.isSystem) {
      courier.slug = String(slug).trim().toLowerCase();
    }
    if (typeof trackingUrlTemplate !== "undefined") {
      courier.trackingUrlTemplate = trackingUrlTemplate || "";
    }
    if (typeof sortOrder !== "undefined")
      courier.sortOrder = Number(sortOrder) || 0;
    await courier.save();
    res.json({ ok: true, courier });
  } catch (err) {
    res.status(500).json({
      error:
        err.code === 11000 ? "Courier slug already exists" : "Server error",
    });
  }
});

router.delete("/couriers/:id", requireAdmin, async (req, res) => {
  try {
    const courier = await Courier.findById(req.params.id);
    if (!courier) return res.status(404).json({ error: "Not found" });
    await Courier.deleteOne({ _id: courier._id });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// GET /api/admin/couriers/:id/integration — masked courier API credentials
router.get("/couriers/:id/integration", requireAdmin, async (req, res) => {
  try {
    const courier = await Courier.findById(req.params.id).lean();
    if (!courier) return res.status(404).json({ error: "Not found" });

    const integration = await getCourierIntegration(courier.slug);
    res.json({
      courier: {
        _id: courier._id,
        name: courier.name,
        slug: courier.slug,
        apiEnabled: courier.apiEnabled,
        storeConfig: courier.storeConfig || {},
        capabilities: courier.capabilities || {},
        integrationStatus: courier.integrationStatus || null,
      },
      configured: integration.configured,
      credentialSource: integration.source,
      credentials: isIntegrationSlug(courier.slug)
        ? maskCredentialsForSlug(courier.slug, integration.creds || {})
        : {},
    });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// PUT /api/admin/couriers/:id/integration — save encrypted credentials
router.put("/couriers/:id/integration", requireAdmin, async (req, res) => {
  try {
    if (req.admin.role !== "admin") {
      return res.status(403).json({ error: "Admin access required" });
    }
    const { apiEnabled, credentials, storeConfig, capabilities } =
      req.body || {};
    const courier = await saveCourierCredentials(req.params.id, {
      apiEnabled,
      credentials,
      storeConfig,
      capabilities,
    });
    if (!courier) return res.status(404).json({ error: "Not found" });

    const integration = await getCourierIntegration(courier.slug);
    res.json({
      ok: true,
      configured: integration.configured,
      courier: {
        _id: courier._id,
        slug: courier.slug,
        apiEnabled: courier.apiEnabled,
        storeConfig: courier.storeConfig,
        capabilities: courier.capabilities,
      },
      credentials: maskCredentialsForSlug(
        courier.slug,
        integration.creds || {},
      ),
    });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// POST /api/admin/couriers/:id/test-connection
router.post("/couriers/:id/test-connection", requireAdmin, async (req, res) => {
  try {
    const courier = await Courier.findById(req.params.id);
    if (!courier) return res.status(404).json({ error: "Not found" });
    if (!isIntegrationSlug(courier.slug)) {
      return res
        .status(400)
        .json({ error: "This courier does not support API integration" });
    }

    const integration = await getCourierIntegration(courier.slug);
    if (!integration.creds) {
      return res.status(400).json({ error: "Credentials not configured" });
    }

    const result = await testCourierConnection(
      courier.slug,
      integration.creds,
      integration.storeConfig,
    );

    courier.integrationStatus = {
      lastTestedAt: new Date(),
      lastTestOk: true,
      lastTestMessage: result.message || "Connected",
    };
    await courier.save();

    res.json({ ok: true, ...result });
  } catch (err) {
    try {
      const courier = await Courier.findById(req.params.id);
      if (courier) {
        courier.integrationStatus = {
          lastTestedAt: new Date(),
          lastTestOk: false,
          lastTestMessage: err.message || "Connection failed",
        };
        await courier.save();
      }
    } catch {
      /* ignore */
    }
    res.status(502).json({ error: err.message || "Connection test failed" });
  }
});

// GET /api/admin/couriers/:id/redx-areas — helper for RedX delivery area setup
router.get("/couriers/:id/redx-areas", requireAdmin, async (req, res) => {
  try {
    const courier = await Courier.findById(req.params.id).lean();
    if (!courier || courier.slug !== "redx") {
      return res.status(400).json({ error: "RedX courier required" });
    }
    const integration = await getCourierIntegration("redx");
    if (!integration.creds) {
      return res.status(400).json({ error: "RedX credentials not configured" });
    }
    const areas = await fetchRedxAreas(
      integration.creds,
      integration.storeConfig,
      {
        districtName: req.query.district || req.query.district_name,
      },
    );
    res.json({ items: areas });
  } catch (err) {
    res.status(502).json({ error: err.message || "Failed to load areas" });
  }
});

// GET /api/admin/shipment-config — shop pickup + defaults
router.get("/shipment-config", requireAdmin, async (req, res) => {
  try {
    const Setting = (await import("../models/Setting.js")).default;
    let settings = await Setting.findOne().lean();
    if (!settings) settings = {};
    res.json({ shipmentConfig: settings.shipmentConfig || {} });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// PUT /api/admin/shipment-config
router.put("/shipment-config", requireAdmin, async (req, res) => {
  try {
    if (req.admin.role !== "admin") {
      return res.status(403).json({ error: "Admin access required" });
    }
    const { shipmentConfig } = req.body || {};
    const Setting = (await import("../models/Setting.js")).default;
    const settings = await Setting.findOneAndUpdate(
      {},
      { $set: { shipmentConfig: shipmentConfig || {} } },
      { upsert: true, returnDocument: 'after' },
    );
    res.json({ ok: true, shipmentConfig: settings.shipmentConfig });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// --- Timeline preset management -----------------------------------------------
router.get("/timeline-presets", requireAdmin, async (req, res) => {
  try {
    const items = await TimelinePreset.find({}).sort({
      sortOrder: 1,
      label: 1,
    });
    res.json({ items });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.post("/timeline-presets", requireAdmin, async (req, res) => {
  try {
    const { label, statusKey, sortOrder } = req.body || {};
    if (!label || !String(label).trim()) {
      return res.status(400).json({ error: "Preset label is required" });
    }
    const resolvedKey =
      (statusKey && String(statusKey).trim().toLowerCase()) ||
      String(label).trim().toLowerCase().replace(/\s+/g, "_");
    const preset = await TimelinePreset.create({
      label: String(label).trim(),
      statusKey: resolvedKey,
      sortOrder: Number.isFinite(Number(sortOrder)) ? Number(sortOrder) : 50,
    });
    res.status(201).json({ preset });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.put("/timeline-presets/:id", requireAdmin, async (req, res) => {
  try {
    const { label, statusKey, sortOrder } = req.body || {};
    const preset = await TimelinePreset.findById(req.params.id);
    if (!preset) return res.status(404).json({ error: "Not found" });
    if (typeof label !== "undefined") preset.label = String(label).trim();
    if (typeof statusKey !== "undefined")
      preset.statusKey = String(statusKey).trim().toLowerCase();
    if (typeof sortOrder !== "undefined")
      preset.sortOrder = Number(sortOrder) || 0;
    await preset.save();
    res.json({ ok: true, preset });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.delete("/timeline-presets/:id", requireAdmin, async (req, res) => {
  try {
    const preset = await TimelinePreset.findById(req.params.id);
    if (!preset) return res.status(404).json({ error: "Not found" });
    await TimelinePreset.deleteOne({ _id: preset._id });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

function markOrderShippedAfterCourierAssignment(order) {
  if (
    ["delivered", "returned", "rejected", "failed", "cancelled"].includes(
      order.status,
    )
  ) {
    return;
  }

  applyOrderStatusChange(order, "shipped", {
    reason: "Automatically marked shipped after successful courier assignment.",
    changedBy: "Auto",
  });
}

// PUT /api/admin/orders/:id/shipment — assign courier + tracking, mark handed over
router.put(
  "/orders/:id/shipment",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const {
        courier,
        trackingId,
        trackingUrl,
        markHandedOver = true,
      } = req.body || {};
      const order = await Order.findById(req.params.id);
      if (!order) return res.status(404).json({ error: "Order not found" });

      if (courier && !(await isValidCourierSlug(courier))) {
        return res.status(400).json({ error: "Invalid courier" });
      }

      if (!order.shipment) order.shipment = { trackingEvents: [] };

      if (courier !== undefined) order.shipment.courier = courier || null;
      if (trackingId !== undefined)
        order.shipment.trackingId = trackingId
          ? String(trackingId).trim()
          : null;

      if (trackingUrl !== undefined) {
        order.shipment.trackingUrl = trackingUrl
          ? String(trackingUrl).trim()
          : null;
      } else if (trackingId && order.shipment.courier) {
        await ensureDefaultCouriers();
        const courierDoc = await Courier.findOne({
          slug: order.shipment.courier,
        }).lean();
        order.shipment.trackingUrl =
          buildTrackingUrl(
            courierDoc?.trackingUrlTemplate,
            order.shipment.trackingId,
            order.billingDetails?.phone,
          ) ||
          defaultTrackingUrl(
            order.shipment.courier,
            order.shipment.trackingId,
            order.billingDetails?.phone,
          ) ||
          order.shipment.trackingUrl;
      }

      const hasCourierRef = Boolean(
        order.shipment.courier && order.shipment.trackingId,
      );
      const hasTrackingLink = Boolean(order.shipment.trackingUrl);
      const shouldHandOver =
        markHandedOver &&
        !order.shipment.handedToCourierAt &&
        (hasCourierRef || hasTrackingLink);

      if (shouldHandOver) {
        order.shipment.handedToCourierAt = new Date();
      }

      if (
        markHandedOver &&
        order.shipment.courier &&
        (hasCourierRef || hasTrackingLink)
      ) {
        markOrderShippedAfterCourierAssignment(order);
      }

      order.updatedAt = new Date();
      await order.save();

      try {
        const syncResult = await syncOrderShipment(order, { force: true });
        if (syncResult.ok && syncResult.order) {
          return res.json(syncResult.order);
        }
      } catch {
        // sync failed; return saved order
      }

      res.json(order);
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// POST /api/admin/orders/:id/shipment/events — manual tracking line (no courier API)
router.post(
  "/orders/:id/shipment/events",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const { status, message } = req.body || {};
      const label = message || status;
      if (!label || !String(label).trim()) {
        return res
          .status(400)
          .json({ error: "Event message or status is required." });
      }
      const order = await Order.findById(req.params.id);
      if (!order) return res.status(404).json({ error: "Order not found" });
      const normalizedStatus = status
        ? String(status).trim().toLowerCase()
        : "";

      // A tracking event never changes order.status. Order status only changes
      // when an authorized person explicitly updates it via "Update status".
      appendManualTrackingEvent(order, {
        status: normalizedStatus || "update",
        message: String(label).trim(),
      });
      order.updatedAt = new Date();
      await order.save();
      res.json(order);
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// PUT /api/admin/orders/:id/shipment/events/:index — edit manual tracking event
router.put(
  "/orders/:id/shipment/events/:index",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const index = parseInt(req.params.index, 10);
      const { status, message } = req.body || {};
      const order = await Order.findById(req.params.id);
      if (!order) return res.status(404).json({ error: "Order not found" });
      const events = order.shipment?.trackingEvents || [];
      if (index < 0 || index >= events.length) {
        return res.status(404).json({ error: "Tracking event not found" });
      }
      if (status) events[index].status = String(status).trim();
      if (message) events[index].message = String(message).trim();
      order.shipment.trackingEvents = events;
      order.updatedAt = new Date();
      await order.save();
      res.json(order);
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// DELETE /api/admin/orders/:id/shipment/events/:index — remove tracking event
router.delete(
  "/orders/:id/shipment/events/:index",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const index = parseInt(req.params.index, 10);
      const order = await Order.findById(req.params.id);
      if (!order) return res.status(404).json({ error: "Order not found" });
      const events = order.shipment?.trackingEvents || [];
      if (index < 0 || index >= events.length) {
        return res.status(404).json({ error: "Tracking event not found" });
      }
      events.splice(index, 1);
      order.shipment.trackingEvents = events;
      order.updatedAt = new Date();
      await order.save();
      res.json(order);
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// POST /api/admin/orders/:id/book-courier — create parcel via courier API
router.post(
  "/orders/:id/book-courier",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const {
        courier,
        weight,
        codAmount,
        note,
        deliveryAreaId,
        deliveryAreaName,
        itemQuantity,
        itemDescription,
      } = req.body || {};
      if (!courier) {
        return res.status(400).json({ error: "Courier is required" });
      }

      const order = await Order.findById(req.params.id);
      if (!order) return res.status(404).json({ error: "Order not found" });

      const result = await bookParcelWithCourier(order, courier, {
        weight,
        codAmount,
        note,
        deliveryAreaId,
        deliveryAreaName,
        itemQuantity,
        itemDescription,
      });

      if (!result.ok) {
        return res.status(400).json({
          error: result.error,
          code: result.code || "book_failed",
        });
      }

      if (!order.shipment) order.shipment = { trackingEvents: [] };
      order.shipment.courier = result.courier;
      order.shipment.trackingId = result.consignmentId;
      order.shipment.trackingUrl = result.trackingUrl;
      order.shipment.itemDescription = itemDescription ?? null;
      order.shipment.bookedAt = new Date();
      order.shipment.bookingSource = "api";
      order.shipment.handedToCourierAt =
        order.shipment.handedToCourierAt || new Date();
      order.shipment.courierStatus = "Booked";

      markOrderShippedAfterCourierAssignment(order);

      order.updatedAt = new Date();
      await order.save();

      try {
        const syncResult = await syncOrderShipment(order, { force: true });
        if (syncResult.ok && syncResult.order) {
          return res.json(syncResult.order);
        }
      } catch {
        // sync failed; return saved order
      }

      res.json(order);
    } catch (err) {
      res.status(400).json({
        error: err.message || "Courier booking failed",
        code: "courier_api_error",
      });
    }
  },
);

// POST /api/admin/orders/:id/shipment/sync — pull latest status from courier API
router.post(
  "/orders/:id/shipment/sync",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const order = await Order.findById(req.params.id);
      if (!order) return res.status(404).json({ error: "Order not found" });
      if (!order.shipment?.courier || !order.shipment?.trackingId) {
        return res
          .status(400)
          .json({ error: "Courier and tracking ID are required." });
      }

      if (!(await isCourierSyncConfigured(order.shipment.courier))) {
        return res.status(400).json({
          error:
            "Courier API sync is not configured. Update order status manually or add a tracking link for the customer.",
          code: "courier_api_not_configured",
        });
      }

      const result = await syncOrderShipment(order, { force: true });
      if (!result.ok) {
        const message =
          result.reason === "courier_api_not_configured"
            ? "Courier API sync is not configured. Update order status manually or add a tracking link for the customer."
            : result.reason || "Could not sync shipment.";
        return res.status(400).json({ error: message, code: result.reason });
      }
      res.json(result.order);
    } catch (err) {
      res.status(502).json({ error: err.message || "Courier sync failed." });
    }
  },
);

// DELETE /api/admin/orders/:id — move to trash (recoverable); ?force=true purges
router.delete(
  "/orders/:id",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const force = req.query.force === "true" || req.query.force === "1";
      if (force) {
        const order = await Order.findByIdAndDelete(req.params.id);
        if (!order) return res.status(404).json({ error: "Order not found" });
        return res.json({ ok: true });
      }
      const order = await Order.findByIdAndUpdate(
        req.params.id,
        { deletedAt: new Date(), deletedBy: req.admin._id },
        { returnDocument: 'after' },
      );
      if (!order) return res.status(404).json({ error: "Order not found" });
      res.json({ ok: true, order });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// --- Orders recycle bin (bulk) --------------------------------------------
// Validate a `{ ids: [...] }` body into a clean array of ObjectId strings.
const parseOrderIds = (body) => {
  const raw = Array.isArray(body?.ids) ? body.ids : [];
  return raw
    .map((id) => String(id || "").trim())
    .filter((id) => mongoose.Types.ObjectId.isValid(id));
};

// POST /api/admin/orders/trash — bulk move orders to trash
router.post(
  "/orders/trash",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const ids = parseOrderIds(req.body);
      if (ids.length === 0)
        return res.status(400).json({ error: "No valid order ids provided" });
      const result = await Order.updateMany(
        { _id: { $in: ids }, deletedAt: null },
        { $set: { deletedAt: new Date(), deletedBy: req.admin._id } },
      );
      res.json({ ok: true, trashed: result.modifiedCount });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// POST /api/admin/orders/restore — bulk restore orders from trash
router.post(
  "/orders/restore",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const ids = parseOrderIds(req.body);
      if (ids.length === 0)
        return res.status(400).json({ error: "No valid order ids provided" });
      const result = await Order.updateMany(
        { _id: { $in: ids }, deletedAt: { $ne: null } },
        { $set: { deletedAt: null }, $unset: { deletedBy: "" } },
      );
      res.json({ ok: true, restored: result.modifiedCount });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// POST /api/admin/orders/permanent-delete — bulk permanent delete (trash only)
router.post(
  "/orders/permanent-delete",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const ids = parseOrderIds(req.body);
      if (ids.length === 0)
        return res.status(400).json({ error: "No valid order ids provided" });
      const result = await Order.deleteMany({
        _id: { $in: ids },
        deletedAt: { $ne: null },
      });
      res.json({ ok: true, deleted: result.deletedCount });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// ── Abandoned Carts ──────────────────────────────────────────────────────────

// GET /api/admin/abandoned-carts — users with non-empty saved cart (5+ min old)
router.get(
  "/abandoned-carts",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const { page = 1, limit = 20, q } = req.query;
      const pg = Math.max(1, parseInt(page));
      const lim = Math.min(100, Math.max(1, parseInt(limit)));
      const lowerBound = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000); // last 30 days
      const filter = {
        "savedCart.items.0": { $exists: true },
        "savedCart.updatedAt": { $gte: lowerBound },
      };
      if (q) {
        filter.$or = [
          { name: { $regex: q, $options: "i" } },
          { email: { $regex: q, $options: "i" } },
          { mobile: { $regex: q, $options: "i" } },
        ];
      }

      // Customers who already placed an order in this window have effectively
      // completed their cart — don't surface them as "abandoned".
      const placedUserIds = (
        await Order.find({
          createdAt: { $gte: lowerBound },
          deletedAt: null,
          userId: { $ne: null },
        }).distinct("userId")
      )
        // Order.userId is stored as a string; User._id is an ObjectId — convert
        // so the $nin exclusion actually matches.
        .filter((id) => mongoose.Types.ObjectId.isValid(id))
        .map((id) => new mongoose.Types.ObjectId(id));
      if (placedUserIds.length) {
        filter._id = { $nin: placedUserIds };
      }
      const skip = (pg - 1) * lim;
      const [users, total] = await Promise.all([
        User.find(filter)
          .select("name email mobile savedCart addresses")
          .sort({ "savedCart.updatedAt": -1 })
          .skip(skip)
          .limit(lim)
          .lean(),
        User.countDocuments(filter),
      ]);
      res.json({ users, total, pages: Math.ceil(total / lim) });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// DELETE /api/admin/abandoned-carts/:userId/clear — clear a user's saved cart
router.delete(
  "/abandoned-carts/:userId/clear",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      await User.findByIdAndUpdate(req.params.userId, { savedCart: null });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// ── Abandoned Checkouts ──────────────────────────────────────────────────────

// GET /api/admin/abandoned-checkouts — incomplete checkout sessions from the last 30 days
router.get(
  "/abandoned-checkouts",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const { page = 1, limit = 20, q } = req.query;
      const pg = Math.max(1, parseInt(page));
      const lim = Math.min(100, Math.max(1, parseInt(limit)));
      const lowerBound = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000); // last 30 days
      const filter = { status: "incomplete", createdAt: { $gte: lowerBound } };
      if (q) {
        filter.$or = [
          { userName: { $regex: q, $options: "i" } },
          { userEmail: { $regex: q, $options: "i" } },
          { userPhone: { $regex: q, $options: "i" } },
        ];
      }

      // A customer who has actually placed an order should never be listed as an
      // "abandoned checkout" — they completed a purchase. Build a lookup of every
      // customer (by userId / phone / email) that has a real order in this window,
      // then filter those sessions out. This also cleans up historical sessions
      // that were never marked "completed" (e.g. guest orders with no userId).
      const norm = (p) =>
        toEnglishDigits(p)
          .replace(/\D/g, "")
          .slice(-10);
      // 1. Fetch placed orders and lightweight session index in parallel!
      // Using .select() avoids downloading thousands of full documents and large items arrays.
      const [placedOrders, lightweightSessions] = await Promise.all([
        Order.find({
          createdAt: { $gte: lowerBound },
          deletedAt: null,
        })
          .select("billingDetails.phone billingDetails.email userId")
          .lean(),
        CheckoutSession.find(filter)
          .select("_id userId userPhone userEmail userName createdAt")
          .sort({ createdAt: -1 })
          .lean(),
      ]);

      const orderedPhones = new Set();
      const orderedEmails = new Set();
      const orderedUserIds = new Set();
      for (const o of placedOrders) {
        if (o.billingDetails?.phone)
          orderedPhones.add(norm(o.billingDetails.phone));
        if (o.billingDetails?.email)
          orderedEmails.add(String(o.billingDetails.email).toLowerCase());
        if (o.userId) orderedUserIds.add(String(o.userId));
      }

      // Filter out customers who already ordered
      const activeIds = [];
      for (const s of lightweightSessions) {
        if (s.userId && orderedUserIds.has(String(s.userId))) continue;
        if (s.userPhone && orderedPhones.has(norm(s.userPhone))) continue;
        if (s.userEmail && orderedEmails.has(String(s.userEmail).toLowerCase()))
          continue;
        activeIds.push(s._id);
      }

      const total = activeIds.length;
      const skip = (pg - 1) * lim;
      const pageIds = activeIds.slice(skip, skip + lim);

      if (!pageIds.length) {
        return res.json({ sessions: [], total, pages: Math.ceil(total / lim) || 1 });
      }

      // Fetch ONLY the ~20 full documents for the current page
      const rawPageSessions = await CheckoutSession.find({
        _id: { $in: pageIds },
      }).lean();

      // Preserve exact sort order of pageIds
      const orderMap = new Map(pageIds.map((id, idx) => [String(id), idx]));
      rawPageSessions.sort(
        (a, b) => (orderMap.get(String(a._id)) ?? 0) - (orderMap.get(String(b._id)) ?? 0),
      );

      // Enrich only these ~20 sessions
      const userIds = [
        ...new Set(rawPageSessions.map((s) => s.userId).filter(Boolean)),
      ];
      let userMap = {};
      if (userIds.length) {
        const users = await User.find({ _id: { $in: userIds } })
          .select("name email mobile addresses")
          .lean();
        for (const u of users) userMap[String(u._id)] = u;
      }

      const sessions = rawPageSessions.map((s) => {
        const u = s.userId ? userMap[String(s.userId)] : null;
        const addr = u?.addresses?.[0] || {};
        return {
          ...s,
          userName: s.userName || u?.name || null,
          userEmail: s.userEmail || u?.email || null,
          userPhone: s.userPhone || u?.mobile || null,
          userCity: s.userCity || addr.city || null,
          userZone: s.userZone || addr.zone || null,
          userArea: s.userArea || null,
          userAddress: s.userAddress || addr.address || null,
          userNote: s.userNote || null,
        };
      });

      res.json({ sessions, total, pages: Math.ceil(total / lim) || 1 });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// DELETE /api/admin/abandoned-checkouts/:id — remove a checkout session record
router.delete(
  "/abandoned-checkouts/:id",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      await CheckoutSession.findByIdAndDelete(req.params.id);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// POST /api/admin/orders/manual — admin/moderator places an order on the
// customer's behalf. Used from the Abandoned Cart / Abandoned Checkout tabs:
// after talking to the customer and getting a verbal confirmation, staff fills
// in the delivery address and creates a confirmed cash-on-delivery order. The
// order then shows up in the normal orders dashboard (dashboard/orders).
//
// Body: {
//   items: [{ productId, quantity, color?, size?, attrGroup?, attrValue? }],
//   customer: { name, phone, email?, city, zone?, area?, address, note? },
//   sessionId?: CheckoutSession _id to mark completed after success,
//   cartUserId?: User _id whose savedCart to clear after success,
// }
router.post(
  "/orders/manual",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const { items, customer, sessionId, cartUserId, shipping } =
        req.body || {};
      const placedBy =
        req.admin?.name || req.admin?.email || "admin";
      const shippingOverride =
        shipping === undefined || shipping === null || shipping === ""
          ? null
          : Number(shipping);

      if (customer?.phone) {
        customer.phone = String(customer.phone).trim();
      }

      // Link the order to the customer's account (by email, else phone) so it
      // behaves exactly like a self-placed order: it appears in their order
      // history and its reward points land in "My Rewards". If no account
      // matches, the order still links by billingDetails.email for history once
      // they register/log in with that email.
      let linkedUserId = cartUserId || null;
      if (!linkedUserId) {
        const email = customer?.email
          ? String(customer.email).trim().toLowerCase()
          : "";
        const enDigits = customer?.phone
          ? toEnglishDigits(customer.phone).replace(/\D/g, "").replace(/^88/, "")
          : "";
        const or = [];
        if (email) or.push({ email });
        if (customer?.phone) or.push({ mobile: customer.phone });
        if (enDigits) or.push({ mobile: { $regex: `${enDigits}$` } });
        if (or.length) {
          const acct = await User.findOne({ $or: or }).select("_id").lean();
          if (acct) linkedUserId = String(acct._id);
        }
      }

      const result = await placeChatbotOrder({
        items,
        customer,
        source: "manual",
        changedBy: placedBy,
        statusReason: `Manually placed by ${placedBy} (customer confirmed by phone)`,
        defaultNote: "Manually placed order",
        userId: linkedUserId,
        requireAddress: false,
        shippingOverride,
        meta: {
          clientIp: req.ip || "",
          userAgent: "admin-manual",
        },
      });

      if (!result.ok) {
        return res.status(400).json({ error: result.error });
      }

      // Order placed — get the customer out of the abandoned lists so staff
      // don't try to place it twice. Best-effort; never fail the request on it.
      if (sessionId) {
        CheckoutSession.findByIdAndUpdate(sessionId, {
          status: "completed",
          completedAt: new Date(),
        }).catch(() => {});
      }
      if (cartUserId) {
        User.findByIdAndUpdate(cartUserId, { savedCart: null }).catch(() => {});
      }

      res.json(result);
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// ── All Wishlists ────────────────────────────────────────────────────────────

// GET /api/admin/wishlists — products ranked by wishlist count
router.get(
  "/wishlists",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const { page = 1, limit = 20 } = req.query;
      const pg = Math.max(1, parseInt(page));
      const lim = Math.min(100, Math.max(1, parseInt(limit)));

      // Aggregate all wishlist entries across users
      const allItems = await User.aggregate([
        { $match: { "wishlist.0": { $exists: true } } },
        { $unwind: "$wishlist" },
        {
          $group: {
            _id: "$wishlist",
            count: { $sum: 1 },
            customers: {
              $push: {
                id: "$_id",
                name: "$name",
                email: "$email",
                mobile: "$mobile",
              },
            },
          },
        },
        { $sort: { count: -1 } },
      ]);

      const total = allItems.length;
      const pageItems = allItems.slice((pg - 1) * lim, pg * lim);

      // Enrich with product details
      const rawIds = pageItems.map((a) => a._id).filter(Boolean);
      const objectIds = rawIds
        .map((id) => {
          try {
            return new mongoose.Types.ObjectId(id);
          } catch {
            return null;
          }
        })
        .filter(Boolean);

      const products = objectIds.length
        ? await Product.find({ _id: { $in: objectIds } })
            .select("title images price status")
            .lean()
        : [];
      const productMap = {};
      for (const p of products) productMap[String(p._id)] = p;

      const items = pageItems.map((a) => ({
        productId: a._id,
        product: productMap[String(a._id)] || null,
        count: a.count,
        customers: a.customers.slice(0, 10),
      }));

      res.json({ items, total, pages: Math.ceil(total / lim) });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// DELETE /api/admin/wishlists/:productId — remove product from ALL users' wishlists
router.delete(
  "/wishlists/:productId",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const { productId } = req.params;
      await User.updateMany(
        { wishlist: productId },
        { $pull: { wishlist: productId } },
      );
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// DELETE /api/admin/wishlists/:productId/users/:userId — remove one user's wishlist entry
router.delete(
  "/wishlists/:productId/users/:userId",
  requireAdmin,
  requirePermission("orders"),
  async (req, res) => {
    try {
      const { productId, userId } = req.params;
      await User.findByIdAndUpdate(userId, { $pull: { wishlist: productId } });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// ─── Migrate Cloudinary folder + all DB image references ─────────────────────
// POST /api/admin/migrate-cloudinary-folder
// Body: { from?: "SmartBuyBD", to?: "Pickob" }
// Renames every Cloudinary asset under `from/` to `to/` (keeping sub-paths),
// then updates every image URL / public_id in all MongoDB collections.
router.post("/migrate-cloudinary-folder", requireAdmin, async (req, res) => {
  const { from = "SmartBuyBD", to = "Pickob" } = req.body || {};
  if (!from || !to || from === to) {
    return res
      .status(400)
      .json({ error: "Provide different from/to folder names" });
  }

  const log = { cloudinary: { renamed: 0, skipped: 0, errors: [] }, db: {} };

  // Recursively replace every occurrence of `from` with `to` in any JS value
  const rep = (v) => {
    if (typeof v === "string") return v.replaceAll(from, to);
    if (Array.isArray(v)) return v.map(rep);
    if (v && typeof v === "object") {
      const o = {};
      for (const [k, iv] of Object.entries(v)) o[k] = rep(iv);
      return o;
    }
    return v;
  };

  try {
    // ── Phase 1: rename Cloudinary assets ──────────────────────────────────
    const fetchAll = async (resource_type) => {
      const items = [];
      let cursor;
      do {
        const r = await cloudinary.api.resources({
          type: "upload",
          resource_type,
          prefix: `${from}/`,
          max_results: 500,
          ...(cursor ? { next_cursor: cursor } : {}),
        });
        items.push(...(r.resources || []));
        cursor = r.next_cursor;
      } while (cursor);
      return items.map((a) => ({ ...a, resource_type }));
    };

    const allAssets = [
      ...(await fetchAll("image")),
      ...(await fetchAll("video")),
    ];

    // Rename in batches of 5 to stay within Cloudinary rate limits
    for (let i = 0; i < allAssets.length; i += 5) {
      await Promise.all(
        allAssets.slice(i, i + 5).map(async (a) => {
          const newId = to + a.public_id.slice(from.length);
          try {
            await cloudinary.uploader.rename(a.public_id, newId, {
              resource_type: a.resource_type,
              overwrite: false,
            });
            log.cloudinary.renamed++;
          } catch (e) {
            if (/already exists/i.test(e.message || "")) {
              log.cloudinary.skipped++;
            } else {
              log.cloudinary.errors.push(`${a.public_id}: ${e.message}`);
            }
          }
        }),
      );
    }

    // ── Phase 2: update MongoDB (simple fetch-modify-save, no pipeline) ──────

    // User — image URL + imagePublicId
    const userDocs = await User.find({
      $or: [{ image: { $regex: from } }, { imagePublicId: { $regex: from } }],
    }).lean();
    let userCount = 0;
    for (const d of userDocs) {
      const upd = {};
      if (d.image?.includes(from)) upd.image = d.image.replaceAll(from, to);
      if (d.imagePublicId?.includes(from))
        upd.imagePublicId = d.imagePublicId.replaceAll(from, to);
      if (Object.keys(upd).length) {
        await User.updateOne({ _id: d._id }, { $set: upd });
        userCount++;
      }
    }
    log.db.users = userCount;

    // Category — images[] objects
    const CategoryModel = (await import("../models/Category.js")).default;
    const catDocs = await CategoryModel.find({
      "images.url": { $regex: from },
    }).lean();
    let catCount = 0;
    for (const d of catDocs) {
      await CategoryModel.updateOne(
        { _id: d._id },
        { $set: { images: rep(d.images) } },
      );
      catCount++;
    }
    log.db.categories = catCount;

    // Product — images[] + detailedDescription (Mixed)
    const prodDocs = await Product.find({
      $or: [
        { "images.url": { $regex: from } },
        { "images.public_id": { $regex: from } },
      ],
    }).lean();
    let prodCount = 0;
    for (const d of prodDocs) {
      const upd = {};
      if (d.images?.length) upd.images = rep(d.images);
      if (d.detailedDescription)
        upd.detailedDescription = rep(d.detailedDescription);
      if (Object.keys(upd).length) {
        await Product.updateOne({ _id: d._id }, { $set: upd });
        prodCount++;
      }
    }
    log.db.products = prodCount;

    // Review — images[] of URL strings
    const ReviewModel = (await import("../models/Review.js")).default;
    const reviewDocs = await ReviewModel.find({
      images: { $elemMatch: { $regex: from } },
    }).lean();
    let reviewCount = 0;
    for (const d of reviewDocs) {
      const newImages = d.images.map((u) =>
        u?.includes(from) ? u.replaceAll(from, to) : u,
      );
      await ReviewModel.updateOne(
        { _id: d._id },
        { $set: { images: newImages } },
      );
      reviewCount++;
    }
    log.db.reviews = reviewCount;

    // BlogPost — featuredImage + additionalImages + videos + dynamicSections
    const blogDocs = await BlogPost.find({
      $or: [
        { "featuredImage.url": { $regex: from } },
        { "featuredImage.public_id": { $regex: from } },
        { "additionalImages.url": { $regex: from } },
        { "videos.url": { $regex: from } },
      ],
    }).lean();
    let blogCount = 0;
    for (const d of blogDocs) {
      const upd = {};
      if (d.featuredImage) upd.featuredImage = rep(d.featuredImage);
      if (d.additionalImages?.length)
        upd.additionalImages = rep(d.additionalImages);
      if (d.videos?.length) upd.videos = rep(d.videos);
      if (d.dynamicSections?.length)
        upd.dynamicSections = rep(d.dynamicSections);
      if (Object.keys(upd).length) {
        await BlogPost.updateOne({ _id: d._id }, { $set: upd });
        blogCount++;
      }
    }
    log.db.blogposts = blogCount;

    // Setting — websiteLogo + cloudinaryFolder
    const SettingModel = (await import("../models/Setting.js")).default;
    const settingDocs = await SettingModel.find({
      $or: [
        { "websiteLogo.url": { $regex: from } },
        { cloudinaryFolder: { $regex: from } },
      ],
    }).lean();
    let settingCount = 0;
    for (const d of settingDocs) {
      const upd = {};
      if (d.websiteLogo?.url?.includes(from))
        upd.websiteLogo = rep(d.websiteLogo);
      if (d.cloudinaryFolder?.includes(from))
        upd.cloudinaryFolder = d.cloudinaryFolder.replaceAll(from, to);
      if (Object.keys(upd).length) {
        await SettingModel.updateOne({ _id: d._id }, { $set: upd });
        settingCount++;
      }
    }
    log.db.settings = settingCount;

    // Banner / PromoPanel / Popup / PromoStripItem — image.url + image.public_id
    const patchImageModel = async (modelPath, key) => {
      const M = (await import(modelPath)).default;
      const docs = await M.find({
        $or: [
          { "image.url": { $regex: from } },
          { "image.public_id": { $regex: from } },
        ],
      }).lean();
      let count = 0;
      for (const d of docs) {
        const upd = {};
        if (d.image?.url?.includes(from))
          upd["image.url"] = d.image.url.replaceAll(from, to);
        if (d.image?.public_id?.includes(from))
          upd["image.public_id"] = d.image.public_id.replaceAll(from, to);
        if (Object.keys(upd).length) {
          await M.updateOne({ _id: d._id }, { $set: upd });
          count++;
        }
      }
      log.db[key] = count;
    };
    await patchImageModel("../models/Banner.js", "banners");
    await patchImageModel("../models/PromoPanel.js", "promopanels");
    await patchImageModel("../models/Popup.js", "popups");
    await patchImageModel("../models/PromoStripItem.js", "promostripitems");

    // OccasionSection — cards[].image
    const OccModel = (await import("../models/OccasionSection.js")).default;
    const occDocs = await OccModel.find({
      "cards.image.url": { $regex: from },
    }).lean();
    let occCount = 0;
    for (const d of occDocs) {
      await OccModel.updateOne(
        { _id: d._id },
        { $set: { cards: rep(d.cards) } },
      );
      occCount++;
    }
    log.db.occasionsections = occCount;

    res.json({ ok: true, log });
  } catch (err) {
    res.status(500).json({ error: err.message, log });
  }
});

export default router;
