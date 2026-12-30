import express from "express";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import { uploadLimiter, reviewLimiter } from "../lib/rateLimiters.js";
import Product from "../models/Product.js";
import Barcode from "../models/Barcode.js";
import multer from "multer";
import { redisClient, clearProductsCache } from "../lib/redis.js";
import { getCatMemCache, setCatMemCache } from "../lib/catCache.js";
import { processAndSaveImage } from "../lib/localUpload.js";
import { resolveIndex } from "../lib/barcodeIndex.js";
import {
  applyOfferPricingToProduct,
  applyOfferPricingToProducts,
} from "../lib/offerPricing.js";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});
const normalizeBarcodeCode = (value) =>
  String(value || "")
    .trim()
    .replace(/\s+/g, "");

const router = express.Router();

// buyingPrice is internal cost data — never expose it on public endpoints.
// Variants are embedded documents, so the field must be removed per-variant too.
const stripBuyingPrice = (product) => {
  if (!product) return product;
  const p = { ...product };
  delete p.buyingPrice;
  if (Array.isArray(p.variants)) {
    p.variants = p.variants.map(({ buyingPrice, ...rest }) => rest);
  }
  return p;
};

// Fields sufficient for product cards on listing/search/homepage — strips
// reviews[], faqs[], ingredients[], specifications[] and other heavy arrays
// only needed on the single-product detail page.  Cuts response size 60-80%.
const CARD_SELECT = [
  "_id title slug price compareAtPrice images",
  "availability inventory badges averageRating reviewCount",
  "freeShipping flashSale flashSalePrice flashSaleEndsAt",
  "variants categoryId department status updatedAt monthlySold",
  "coupon featured clearance tags rewardPoints",
  "skinTypes spf fragranceFree parabenFree crueltyFree vegan",
].join(" ");

// Same field set as CARD_SELECT, expressed as an aggregation $project object
// (used by the rating-priority sort path, which needs an aggregation pipeline).
const CARD_PROJECTION = CARD_SELECT.split(/\s+/).reduce((acc, field) => {
  acc[field] = 1;
  return acc;
}, {});

//get products with optional filters: ?q=search&categoryId=123&badge=best-seller&flag=featured&page=1&limit=20&status=published&sort=position&minPrice=10&maxPrice=100&brand=BrandA&minRating=4
// Public product listing with pagination, search, category filter
router.get("/", async (req, res) => {
  try {
    const {
      q,
      searchMode,
      categoryId,
      badge,
      flag,
      tag,
      page = 1,
      limit = 20,
      status = "published",
      sort = "position",
      minPrice,
      maxPrice,
      brand,
      minRating,
      // Skincare filters
      skinType,
      concern,
      formulation,
      minSpf,
      fragranceFree,
      parabenFree,
      crueltyFree,
      vegan,
    } = req.query;
    const skip = (Math.max(1, page) - 1) * limit;
    const filter = { deletedAt: null }; // never surface trashed products
    if (status) filter.status = status;
    if (categoryId) {
      // allow comma-separated list of ids
      const ids = String(categoryId)
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
      if (ids.length === 1) filter.categoryId = ids[0];
      else if (ids.length > 1) filter.categoryId = { $in: ids };
    }
    if (badge) filter.badges = badge;
    if (tag) {
      const tagVal = String(tag)
        .trim()
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filter.tags = { $regex: tagVal, $options: "i" };
    }
    // boolean flag fields — whitelist to prevent injection
    const FLAG_MAP = {
      featured: "featured",
      coupon: "coupon",
      "flash-sale": "flashSale",
      clearance: "clearance",
      "free-shipping": "freeShipping",
    };
    if (flag && FLAG_MAP[flag]) filter[FLAG_MAP[flag]] = true;
    if (q) {
      const query = String(q).slice(0, 200).trim();
      if (searchMode === "allWords") {
        // Admin order-entry search: every word must occur in the product title.
        // Escape regex syntax so user input is treated literally.
        const words = query.split(/\s+/).filter(Boolean);
        if (words.length) {
          filter.$and = words.map((word) => ({
            title: { $regex: word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" },
          }));
        }
      } else {
        // Use the pre-built text index (title + description + ingredients.inciName)
        // for O(log n) lookup — regex does a full O(n) collection scan.
        filter.$text = { $search: query };
      }
    }

    if (minPrice !== undefined || maxPrice !== undefined) {
      filter.price = {};
      if (minPrice !== undefined && minPrice !== "")
        filter.price.$gte = Number(minPrice);
      if (maxPrice !== undefined && maxPrice !== "")
        filter.price.$lte = Number(maxPrice);
      if (Object.keys(filter.price).length === 0) delete filter.price;
    }

    if (brand) {
      const brands = String(brand)
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean);
      if (brands.length === 1) filter.department = brands[0];
      else if (brands.length > 1) filter.department = { $in: brands };
    }

    if (minRating !== undefined && minRating !== "") {
      filter.averageRating = { $gte: Number(minRating) };
    }

    // Skincare filters — field names must match the Product schema exactly.
    // skinTypes is [String], suitableConcerns is [String], fragranceFree/parabenFree are Boolean.
    if (skinType) {
      const types = String(skinType)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      filter.skinTypes = types.length === 1 ? types[0] : { $in: types };
    }
    if (concern) {
      const concerns = String(concern)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      filter.suitableConcerns =
        concerns.length === 1 ? concerns[0] : { $in: concerns };
    }
    if (formulation) filter.formulation = String(formulation).trim();
    if (minSpf !== undefined && minSpf !== "")
      filter.spf = { $gte: Number(minSpf) };
    if (fragranceFree === "true") filter.fragranceFree = true;
    if (parabenFree === "true") filter.parabenFree = true;
    if (crueltyFree === "true") filter.crueltyFree = true;
    if (vegan === "true") filter.vegan = true;

    const sortMap = {
      position: { updatedAt: -1 },
      newest: { createdAt: -1 },
      oldest: { createdAt: 1 },
      nameAsc: { title: 1 },
      nameDesc: { title: -1 },
      priceHigh: { price: -1 },
      priceLow: { price: 1 },
    };
    let sortBy = sortMap[sort] || sortMap.position;
    // When text search is active and no explicit sort was requested, rank by
    // relevance score rather than recency so the best matches surface first.
    if (q && searchMode !== "allWords" && sort === "position") sortBy = { score: { $meta: "textScore" } };

    // Try cache
    const cacheKey = `products:${Buffer.from(JSON.stringify(req.query || {})).toString("base64")}`;
    if (redisClient?.isReady) {
      try {
        const cached = await redisClient.get(cacheKey);
        if (cached) {
          const parsed = JSON.parse(cached);
          if (Array.isArray(parsed.items)) {
            parsed.items = await applyOfferPricingToProducts(parsed.items);
          }
          res.setHeader(
            "Cache-Control",
            "public, max-age=30, stale-while-revalidate=120",
          );
          return res.json(parsed);
        }
      } catch {
        // ignore cache errors
      }
    }

    // Rating-priority ordering: the storefront rating widget sends ?ratingSort=N
    // (1-5). Products whose rounded star rating equals N float to the very top,
    // and every other product follows in descending rating order. Example for
    // N=4 → 4★, 5★, 3★, 2★, 1★. Nothing is filtered out. Only applies to the
    // default ("position") sort and non-search listings so explicit sort/search
    // choices still win.
    const ratingSortN = Number(req.query.ratingSort);
    const useRatingBucket =
      ratingSortN >= 1 &&
      ratingSortN <= 5 &&
      (sort === "position" || sort === undefined) &&
      !q;

    let items, total;
    if (useRatingBucket) {
      // Aggregation $match does NOT auto-cast strings to ObjectId the way
      // Mongoose's find() does, so cast categoryId (the only ObjectId field in
      // the filter) explicitly or category filtering would silently match none.
      const toOid = (v) =>
        mongoose.Types.ObjectId.isValid(v) ? new mongoose.Types.ObjectId(v) : v;
      const matchFilter = { ...filter };
      if (matchFilter.categoryId) {
        if (matchFilter.categoryId.$in) {
          matchFilter.categoryId = {
            $in: matchFilter.categoryId.$in.map(toOid),
          };
        } else {
          matchFilter.categoryId = toOid(matchFilter.categoryId);
        }
      }
      const pipeline = [
        { $match: matchFilter },
        {
          $addFields: {
            _rrank: {
              $let: {
                vars: { r: { $round: [{ $ifNull: ["$averageRating", 0] }, 0] } },
                in: {
                  $cond: [{ $eq: ["$$r", ratingSortN] }, 100, "$$r"],
                },
              },
            },
          },
        },
        { $sort: { _rrank: -1, averageRating: -1, updatedAt: -1 } },
        { $skip: Number(skip) },
        { $limit: Number(limit) },
        { $project: CARD_PROJECTION },
      ];
      [items, total] = await Promise.all([
        Product.aggregate(pipeline),
        Product.countDocuments(filter),
      ]);
    } else {
      [items, total] = await Promise.all([
        Product.find(filter)
          .select(CARD_SELECT)
          .sort(sortBy)
          .skip(Number(skip))
          .limit(Number(limit))
          .lean(),
        Product.countDocuments(filter),
      ]);
    }

    const payload = {
      items: items.map(stripBuyingPrice),
      total,
      page: Number(page),
      limit: Number(limit),
    };
    // store in cache (short TTL)
    if (redisClient?.isReady) {
      redisClient
        .setEx(
          cacheKey,
          Number(process.env.PRODUCTS_CACHE_TTL || 60),
          JSON.stringify(payload),
        )
        .catch(() => {});
    }

    const liveItems = Array.isArray(payload.items)
      ? await applyOfferPricingToProducts(payload.items)
      : payload.items;
    res.setHeader(
      "Cache-Control",
      "public, max-age=30, stale-while-revalidate=120",
    );
    res.json({ ...payload, items: liveItems });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// Public categories listing (tree-friendly)
router.get("/categories", async (req, res) => {
  try {
    const CAT_CACHE_KEY = "products:categories:v2";

    // 1. in-memory cache (fastest — no network)
    const memHit = getCatMemCache();
    if (memHit) return res.json(memHit);

    // 2. Redis cache
    if (redisClient?.isReady) {
      try {
        const cached = await redisClient.get(CAT_CACHE_KEY);
        if (cached) {
          const parsed = JSON.parse(cached);
          setCatMemCache(parsed);
          res.setHeader(
            "Cache-Control",
            "public, max-age=30, stale-while-revalidate=120",
          );
          return res.json(parsed);
        }
      } catch {}
    }

    // 3. DB query
    const Category = (await import("../models/Category.js")).default;
    const cats = await Category.find({ isActive: true }).lean().sort({
      level: 1,
      order: 1,
      name: 1,
    });
    // build tree — include slug, order and images for client display
    const map = new Map();
    cats.forEach((c) =>
      map.set(String(c._id), {
        _id: c._id,
        name: c.name,
        slug: c.slug,
        description: c.description || "",
        parent: c.parent ? String(c.parent) : null,
        level: c.level,
        order: c.order,
        images: c.images || [],
        children: [],
      }),
    );
    const roots = [];
    for (const node of map.values()) {
      if (node.parent && map.has(node.parent))
        map.get(node.parent).children.push(node);
      else roots.push(node);
    }

    const payload = { categories: roots };
    setCatMemCache(payload);
    if (redisClient?.isReady) {
      redisClient
        .setEx(CAT_CACHE_KEY, 600, JSON.stringify(payload))
        .catch(() => {});
    }
    const liveItems = Array.isArray(payload.items)
      ? await applyOfferPricingToProducts(payload.items)
      : payload.items;
    res.setHeader(
      "Cache-Control",
      "public, max-age=30, stale-while-revalidate=120",
    );
    res.json({ ...payload, items: liveItems });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// Admin: get ALL questions across all products (dashboard)
router.get("/admin-questions", requireAdmin, async (req, res) => {
  try {
    const products = await Product.find(
      { "faqs.0": { $exists: true } },
      "title faqs categoryId",
    ).lean();
    const rows = [];
    products.forEach((p) => {
      (p.faqs || []).forEach((f, idx) => {
        rows.push({
          productId: p._id,
          productTitle: p.title,
          categoryId: p.categoryId,
          index: idx,
          ...f,
        });
      });
    });
    rows.sort(
      (a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0),
    );
    res.json({ ok: true, rows });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// Admin: get ALL reviews across all products (dashboard)
router.get("/admin-reviews", requireAdmin, async (req, res) => {
  try {
    const products = await Product.find(
      { "reviews.0": { $exists: true } },
      "title reviews categoryId",
    ).lean();
    const rows = [];
    products.forEach((p) => {
      (p.reviews || []).forEach((r, idx) => {
        rows.push({
          productId: p._id,
          productTitle: p.title,
          categoryId: p.categoryId,
          index: idx,
          ...r,
        });
      });
    });
    rows.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json({ ok: true, rows });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// Logged-in customer: get all reviews they've personally written
router.get("/my-reviews", requireUser, async (req, res) => {
  try {
    const products = await Product.find(
      { "reviews.user": req.user._id },
      "title slug images reviews",
    ).lean();

    const myReviews = [];
    products.forEach((p) => {
      (p.reviews || []).forEach((r, idx) => {
        if (String(r.user) === String(req.user._id)) {
          myReviews.push({
            productId: p._id,
            productTitle: p.title,
            productSlug: p.slug,
            productImage: p.images?.[0]?.url || null,
            reviewIndex: idx,
            rating: r.rating,
            title: r.title,
            body: r.body,
            images: r.images,
            helpful: r.helpful,
            createdAt: r.createdAt,
          });
        }
      });
    });
    myReviews.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json({ reviews: myReviews });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.get("/barcode/:code", async (req, res) => {
  try {
    const code = normalizeBarcodeCode(req.params.code);
    if (!code)
      return res.status(400).json({ error: "Barcode code is required" });

    const barcodeRecord = await Barcode.findOne({ code, isActive: true })
      .populate(
        "product",
        "title price compareAtPrice images slug availability barcode sku status",
      )
      .lean();
    if (
      barcodeRecord?.product &&
      normalizeBarcodeCode(barcodeRecord.product.barcode) === code
    ) {
      return res.json({
        product: barcodeRecord.product,
        barcode: barcodeRecord,
      });
    }

    const product = await Product.findOne({ barcode: code })
      .populate(
        "frequentlyBoughtTogether",
        "title price compareAtPrice images slug availability _id",
      )
      .lean();
    if (product) {
      return res.json({
        product: stripBuyingPrice(product),
        barcode: barcodeRecord || null,
      });
    }

    return res.status(404).json({ error: "Barcode not found" });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.get("/:id", async (req, res) => {
  try {
    const prodCacheKey = `product:${req.params.id}`;
    if (redisClient?.isReady) {
      try {
        const cached = await redisClient.get(prodCacheKey);
        if (cached) {
          const live = await applyOfferPricingToProduct(JSON.parse(cached));
          return res.json({ product: live });
        }
      } catch {
        // ignore cache errors
      }
    }

    const prod = await Product.findOne({
      _id: req.params.id,
      deletedAt: null,
    })
      .populate(
        "frequentlyBoughtTogether",
        "title price compareAtPrice images slug availability _id",
      )
      .lean();
    if (!prod) return res.status(404).json({ error: "Not found" });
    const safeProd = stripBuyingPrice(prod);
    // cache product detail for a bit longer
    if (redisClient?.isReady) {
      redisClient
        .setEx(
          prodCacheKey,
          Number(process.env.PRODUCT_CACHE_TTL || 300),
          JSON.stringify(safeProd),
        )
        .catch(() => {});
    }
    res.json({ product: await applyOfferPricingToProduct(safeProd) });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// Middleware: logged-in user (regular user JWT)
async function requireUser(req, res, next) {
  try {
    const token = req.cookies?.token;
    if (!token)
      return res
        .status(401)
        .json({ error: "Please login first to submit a review." });
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    if (payload.type === "admin")
      return res
        .status(403)
        .json({ error: "Use a customer account to submit reviews." });
    const User = (await import("../models/User.js")).default;
    const user = await User.findById(payload.id).select("name email role");
    if (!user) return res.status(401).json({ error: "User not found." });
    req.user = user;
    next();
  } catch (err) {
    return res
      .status(401)
      .json({ error: "Invalid session. Please login again." });
  }
}

// Middleware: admin/moderator only
async function requireAdmin(req, res, next) {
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
    const Admin = (await import("../models/Admin.js")).default;
    const admin = await Admin.findById(payload.id);
    if (!admin || !admin.isActive)
      return res.status(403).json({ error: "Admin not found or disabled" });
    req.admin = admin;
    next();
  } catch (err) {
    return res.status(401).json({ error: "Invalid token" });
  }
}

// Upload review images — authenticated users only, max 4 images, 10MB each.
// (Kept as a fallback path; the frontend now uploads review images via
// POST /api/user/upload — see lib/uploadImage.js.)
const reviewImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 4 },
  fileFilter: (_, file, cb) => {
    if (!file.mimetype.startsWith("image/")) {
      return cb(new Error("Only image files are allowed"), false);
    }
    cb(null, true);
  },
});

router.post(
  "/review-images/upload",
  requireUser,
  reviewImageUpload.array("images", 4),
  async (req, res) => {
    try {
      if (!req.files || req.files.length === 0) {
        return res.status(400).json({ error: "No files uploaded" });
      }
      const urls = await Promise.all(
        req.files.map(async (file) => {
          const { url } = await processAndSaveImage(
            file.buffer,
            file.mimetype,
            `${process.env.CLOUDINARY_FOLDER || "Pickob"}/reviews`,
          );
          return url;
        }),
      );
      res.json({ ok: true, urls });
    } catch (err) {
      res.status(500).json({ error: "Upload failed" });
    }
  },
);

// Submit a review (must be logged-in user)
router.post("/:id/reviews", requireUser, reviewLimiter, async (req, res) => {
  try {
    const { authorName, rating, body, images } = req.body;
    if (!rating || rating < 1 || rating > 5)
      return res.status(400).json({ error: "Rating (1-5) is required" });
    if (!body?.trim())
      return res.status(400).json({ error: "Review comment is required" });
    const prod = await Product.findById(req.params.id);
    if (!prod) return res.status(404).json({ error: "Product not found" });
    const displayName =
      authorName?.trim() || req.user.name || req.user.email.split("@")[0];
    // validate images: max 4 URLs, must be strings
    const reviewImages = Array.isArray(images)
      ? images
          .filter((u) => typeof u === "string" && u.startsWith("http"))
          .slice(0, 4)
      : [];
    prod.reviews.push({
      user: req.user._id,
      authorName: displayName,
      rating: Number(rating),
      body: body.trim(),
      images: reviewImages,
      createdAt: new Date(),
    });
    await prod.save();
    res.json({
      ok: true,
      reviews: prod.reviews,
      averageRating: prod.averageRating,
      reviewCount: prod.reviewCount,
    });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// Edit a review (must be the review's owner)
router.put("/:id/reviews/:index", requireUser, async (req, res) => {
  try {
    const { authorName, rating, body, images } = req.body;
    if (!rating || rating < 1 || rating > 5)
      return res.status(400).json({ error: "Rating (1-5) is required" });
    if (!body?.trim())
      return res.status(400).json({ error: "Review comment is required" });
    const prod = await Product.findById(req.params.id);
    if (!prod) return res.status(404).json({ error: "Product not found" });
    const idx = Number(req.params.index);
    if (idx < 0 || idx >= prod.reviews.length)
      return res.status(404).json({ error: "Review not found" });
    const review = prod.reviews[idx];
    if (review.user?.toString() !== req.user._id.toString())
      return res
        .status(403)
        .json({ error: "You can only edit your own reviews." });
    const EDIT_WINDOW_MS = 10 * 60 * 1000;
    if (Date.now() - new Date(review.createdAt).getTime() > EDIT_WINDOW_MS)
      return res
        .status(403)
        .json({
          error:
            "Edit window expired. Reviews can only be edited within 10 minutes of posting.",
        });
    review.authorName =
      authorName?.trim() || req.user.name || req.user.email.split("@")[0];
    review.rating = Number(rating);
    review.body = body.trim();
    if (Array.isArray(images)) {
      review.images = images
        .filter((u) => typeof u === "string" && u.startsWith("http"))
        .slice(0, 4);
    }
    await prod.save();
    res.json({
      ok: true,
      reviews: prod.reviews,
      averageRating: prod.averageRating,
      reviewCount: prod.reviewCount,
    });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// Delete a review (admin/moderator only)
router.delete("/:id/reviews/:index", requireAdmin, async (req, res) => {
  try {
    const prod = await Product.findById(req.params.id);
    if (!prod) return res.status(404).json({ error: "Product not found" });
    const idx = Number(req.params.index);
    if (idx < 0 || idx >= prod.reviews.length)
      return res.status(404).json({ error: "Review not found" });
    prod.reviews.splice(idx, 1);
    await prod.save();
    res.json({
      ok: true,
      reviews: prod.reviews,
      averageRating: prod.averageRating,
      reviewCount: prod.reviewCount,
    });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// Admin: edit any review (no ownership check)
router.put(
  "/admin-reviews/:productId/:index",
  requireAdmin,
  async (req, res) => {
    try {
      const { rating, body } = req.body;
      const prod = await Product.findById(req.params.productId);
      if (!prod) return res.status(404).json({ error: "Product not found" });
      const idx = Number(req.params.index);
      if (idx < 0 || idx >= prod.reviews.length)
        return res.status(404).json({ error: "Review not found" });
      if (rating !== undefined) prod.reviews[idx].rating = Number(rating);
      if (body !== undefined) prod.reviews[idx].body = body;
      await prod.save();
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// Submit a question (must be logged-in user)
router.post("/:id/questions", requireUser, async (req, res) => {
  try {
    const { question, askerName } = req.body;
    if (!question?.trim())
      return res.status(400).json({ error: "Question is required" });
    const prod = await Product.findById(req.params.id);
    if (!prod) return res.status(404).json({ error: "Product not found" });
    const displayName =
      askerName?.trim() || req.user.name || req.user.email.split("@")[0];
    prod.faqs.push({
      question: question.trim(),
      answers: [],
      user: req.user._id,
      askerName: displayName,
      createdAt: new Date(),
    });
    await prod.save();
    res.json({ ok: true, faqs: prod.faqs });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// Edit own question (owner only, unanswered)
router.put("/:id/questions/:index", requireUser, async (req, res) => {
  try {
    const { question } = req.body;
    if (!question?.trim())
      return res.status(400).json({ error: "Question is required" });
    const prod = await Product.findById(req.params.id);
    if (!prod) return res.status(404).json({ error: "Product not found" });
    const idx = Number(req.params.index);
    if (idx < 0 || idx >= prod.faqs.length)
      return res.status(404).json({ error: "Question not found" });
    const faq = prod.faqs[idx];
    if (faq.user?.toString() !== req.user._id.toString())
      return res
        .status(403)
        .json({ error: "You can only edit your own questions." });
    faq.question = question.trim();
    await prod.save();
    res.json({ ok: true, faqs: prod.faqs });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// Submit a community answer to a question (any logged-in user)
router.post("/:id/questions/:qIdx/answers", requireUser, async (req, res) => {
  try {
    const { body, authorName } = req.body;
    if (!body?.trim())
      return res.status(400).json({ error: "Answer body is required" });
    const prod = await Product.findById(req.params.id);
    if (!prod) return res.status(404).json({ error: "Product not found" });
    const qIdx = Number(req.params.qIdx);
    if (qIdx < 0 || qIdx >= prod.faqs.length)
      return res.status(404).json({ error: "Question not found" });
    const displayName =
      authorName?.trim() || req.user.name || req.user.email.split("@")[0];
    prod.faqs[qIdx].answers = prod.faqs[qIdx].answers || [];
    prod.faqs[qIdx].answers.push({
      user: req.user._id,
      authorName: displayName,
      body: body.trim(),
      isOfficial: false,
      helpful: 0,
      helpfulBy: [],
      createdAt: new Date(),
    });
    prod.markModified("faqs");
    await prod.save();
    if (redisClient?.isReady) {
      redisClient.del(`product:${req.params.id}`).catch(() => {});
    }
    res.json({ ok: true, faqs: prod.faqs });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// Edit own community answer
router.put(
  "/:id/questions/:qIdx/answers/:aIdx",
  requireUser,
  async (req, res) => {
    try {
      const { body } = req.body;
      if (!body?.trim())
        return res.status(400).json({ error: "Answer body is required" });
      const prod = await Product.findById(req.params.id);
      if (!prod) return res.status(404).json({ error: "Product not found" });
      const qIdx = Number(req.params.qIdx);
      const aIdx = Number(req.params.aIdx);
      if (qIdx < 0 || qIdx >= prod.faqs.length)
        return res.status(404).json({ error: "Question not found" });
      const answers = prod.faqs[qIdx].answers || [];
      if (aIdx < 0 || aIdx >= answers.length)
        return res.status(404).json({ error: "Answer not found" });
      const ans = answers[aIdx];
      if (ans.isOfficial)
        return res
          .status(403)
          .json({ error: "Cannot edit the official seller answer." });
      if (ans.user?.toString() !== req.user._id.toString())
        return res
          .status(403)
          .json({ error: "You can only edit your own answers." });
      ans.body = body.trim();
      prod.markModified("faqs");
      await prod.save();
      if (redisClient?.isReady) {
        redisClient.del(`product:${req.params.id}`).catch(() => {});
      }
      res.json({ ok: true, faqs: prod.faqs });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// Toggle helpful vote on a specific answer
router.post(
  "/:id/questions/:qIdx/answers/:aIdx/helpful",
  requireUser,
  async (req, res) => {
    try {
      const prod = await Product.findById(req.params.id);
      if (!prod) return res.status(404).json({ error: "Product not found" });
      const qIdx = Number(req.params.qIdx);
      const aIdx = Number(req.params.aIdx);
      if (qIdx < 0 || qIdx >= prod.faqs.length)
        return res.status(404).json({ error: "Question not found" });
      const answers = prod.faqs[qIdx].answers || [];
      if (aIdx < 0 || aIdx >= answers.length)
        return res.status(404).json({ error: "Answer not found" });
      const ans = answers[aIdx];
      const uid = req.user._id.toString();
      const already = (ans.helpfulBy || []).map(String).includes(uid);
      if (already) {
        ans.helpfulBy = (ans.helpfulBy || []).filter(
          (id) => id.toString() !== uid,
        );
        ans.helpful = Math.max(0, (ans.helpful || 1) - 1);
      } else {
        ans.helpfulBy = [...(ans.helpfulBy || []), req.user._id];
        ans.helpful = (ans.helpful || 0) + 1;
      }
      prod.markModified("faqs");
      await prod.save();
      res.json({
        ok: true,
        helpful: ans.helpful,
        voted: !already,
        faqs: prod.faqs,
      });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// Admin: answer or edit any question
router.put(
  "/admin-questions/:productId/:index",
  requireAdmin,
  async (req, res) => {
    try {
      const { question, officialAnswer } = req.body;
      const adminName =
        req.admin.name || req.admin.email?.split("@")[0] || "Admin";
      const prod = await Product.findById(req.params.productId);
      if (!prod) return res.status(404).json({ error: "Product not found" });
      const idx = Number(req.params.index);
      if (idx < 0 || idx >= prod.faqs.length)
        return res.status(404).json({ error: "Question not found" });
      const faq = prod.faqs[idx];
      if (question !== undefined) faq.question = question.trim();
      if (officialAnswer !== undefined) {
        faq.answers = faq.answers || [];
        const existingIdx = faq.answers.findIndex((a) => a.isOfficial);
        if (officialAnswer.trim() === "") {
          if (existingIdx >= 0) faq.answers.splice(existingIdx, 1);
        } else if (existingIdx >= 0) {
          faq.answers[existingIdx].body = officialAnswer.trim();
          faq.answers[existingIdx].authorName = adminName;
          faq.answers[existingIdx].createdAt = new Date();
        } else {
          faq.answers.unshift({
            body: officialAnswer.trim(),
            isOfficial: true,
            authorName: adminName,
            helpful: 0,
            helpfulBy: [],
            createdAt: new Date(),
          });
        }
      }
      prod.markModified("faqs");
      await prod.save();
      if (redisClient?.isReady) {
        redisClient.del(`product:${req.params.productId}`).catch(() => {});
      }
      res.json({ ok: true, faqs: prod.faqs });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// Admin: delete a specific answer
router.delete(
  "/admin-questions/:productId/:qIdx/answers/:aIdx",
  requireAdmin,
  async (req, res) => {
    try {
      const prod = await Product.findById(req.params.productId);
      if (!prod) return res.status(404).json({ error: "Product not found" });
      const qIdx = Number(req.params.qIdx);
      const aIdx = Number(req.params.aIdx);
      if (qIdx < 0 || qIdx >= prod.faqs.length)
        return res.status(404).json({ error: "Question not found" });
      const answers = prod.faqs[qIdx].answers || [];
      if (aIdx < 0 || aIdx >= answers.length)
        return res.status(404).json({ error: "Answer not found" });
      prod.faqs[qIdx].answers.splice(aIdx, 1);
      prod.markModified("faqs");
      await prod.save();
      if (redisClient?.isReady) {
        redisClient.del(`product:${req.params.productId}`).catch(() => {});
      }
      res.json({ ok: true, faqs: prod.faqs });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// Admin: delete a question
router.delete(
  "/admin-questions/:productId/:index",
  requireAdmin,
  async (req, res) => {
    try {
      const prod = await Product.findById(req.params.productId);
      if (!prod) return res.status(404).json({ error: "Product not found" });
      const idx = Number(req.params.index);
      if (idx < 0 || idx >= prod.faqs.length)
        return res.status(404).json({ error: "Question not found" });
      prod.faqs.splice(idx, 1);
      await prod.save();
      res.json({ ok: true, faqs: prod.faqs });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// Upload image (optimized server-side) - saved to this server's local disk
router.post(
  "/upload",
  requireAdmin,
  uploadLimiter,
  upload.single("file"),
  async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: "No file uploaded" });

      let asset;
      try {
        asset = await processAndSaveImage(
          req.file.buffer,
          req.file.mimetype,
          `${process.env.CLOUDINARY_FOLDER || "Pickob"}/products`,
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

// Batch fetch products by IDs — used by cart hydration to refresh prices/stock
// GET /api/products/batch?ids=id1,id2,id3 (max 50)
router.get("/batch", async (req, res) => {
  try {
    const raw = (req.query.ids || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (raw.length === 0) return res.json({ products: [] });
    const ids = raw.slice(0, 50);
    // Only fields needed by CartContext: prices, stock, images, variants for
    // variant-price lookup.  Strip reviews/faqs/ingredients to keep payload small.
    const products = await Product.find({ _id: { $in: ids }, deletedAt: null })
      .select(
        "_id title price compareAtPrice images availability inventory slug variants freeShipping",
      )
      .lean();
    const liveBatch = await applyOfferPricingToProducts(
      products.map(stripBuyingPrice),
    );
    res.json({ products: liveBatch });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

export default router;
