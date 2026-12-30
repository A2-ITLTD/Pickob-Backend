import express from "express";
import mongoose from "mongoose";
import SpecialPage, { slugifySpecialPageName } from "../models/SpecialPage.js";
import Product from "../models/Product.js";
import { requireAdmin } from "../middleware/requireAdmin.js";
import { requirePermission } from "../lib/permissions.js";
import {
  applyOfferPricingToProducts,
  getSpecialPageStatus,
  invalidateOfferPricingCache,
} from "../lib/offerPricing.js";

const router = express.Router();

// ── Public endpoints ──────────────────────────────────────────────────────────

// GET /api/special-pages — list active pages shown on /offers (hides ended timed offers)
router.get("/", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const now = new Date();
    const pages = await SpecialPage.find({
      isActive: true,
      showOnOffersPage: true,
    })
      .sort({ sortOrder: 1, createdAt: -1 })
      .lean();

    const visible = [];
    for (const page of pages) {
      const status = getSpecialPageStatus(page, now);
      if (page.hasTimer && status === "ended") continue;
      visible.push({
        _id: page._id,
        name: page.name,
        slug: page.slug,
        description: page.description,
        banner: page.banner,
        cardImage: page.cardImage?.url ? page.cardImage : page.banner,
        hasTimer: Boolean(page.hasTimer),
        offerStartAt: page.offerStartAt,
        offerEndAt: page.offerEndAt,
        showOfferBadge: page.showOfferBadge !== false,
        sortOrder: page.sortOrder || 0,
        status,
        productCount: Array.isArray(page.offerItems) ? page.offerItems.length : 0,
      });
    }

    res.json({ serverTime: now.toISOString(), items: visible });
  } catch (err) {
    res.status(500).json({ error: "Could not load special pages." });
  }
});

// GET /api/special-pages/admin/all — list all special pages for admin manager
router.get(
  "/admin/all",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const now = new Date();
      const pages = await SpecialPage.find()
        .sort({ sortOrder: 1, createdAt: -1 })
        .populate({
          path: "offerItems.productId",
          select: "title price compareAtPrice images sku status",
        })
        .lean();

      const items = pages.map((page) => ({
        ...page,
        status: getSpecialPageStatus(page, now),
      }));
      res.json({ serverTime: now.toISOString(), items });
    } catch (err) {
      res.status(500).json({ error: "Could not load special pages." });
    }
  },
);

// GET /api/special-pages/:slug — public page detail + live-priced products
router.get("/:slug", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const slug = String(req.params.slug || "").trim().toLowerCase();
    const now = new Date();
    const page = await SpecialPage.findOne({ slug, isActive: true }).lean();
    if (!page) return res.status(404).json({ error: "Special page not found" });

    const status = getSpecialPageStatus(page, now);
    const offerProductIds = (page.offerItems || [])
      .map((i) => i.productId)
      .filter(Boolean);

    const rawProducts = await Product.find({
      status: "published",
      $or: [
        { specialPageIds: page._id },
        ...(offerProductIds.length ? [{ _id: { $in: offerProductIds } }] : []),
      ],
    }).lean();

    const products = await applyOfferPricingToProducts(rawProducts);

    res.json({
      serverTime: now.toISOString(),
      page: {
        _id: page._id,
        name: page.name,
        slug: page.slug,
        description: page.description,
        banner: page.banner,
        cardImage: page.cardImage?.url ? page.cardImage : page.banner,
        hasTimer: Boolean(page.hasTimer),
        offerStartAt: page.offerStartAt,
        offerEndAt: page.offerEndAt,
        showOnOffersPage: Boolean(page.showOnOffersPage),
        showOfferBadge: page.showOfferBadge !== false,
        status,
      },
      products,
    });
  } catch (err) {
    res.status(500).json({ error: "Could not load special page." });
  }
});

// ── Admin CRUD endpoints ──────────────────────────────────────────────────────

async function ensureUniqueSlug(desiredSlug, excludeId = null) {
  let base = slugifySpecialPageName(desiredSlug) || "special-offer";
  let slug = base;
  let n = 1;
  while (true) {
    const existing = await SpecialPage.findOne({
      slug,
      ...(excludeId ? { _id: { $ne: excludeId } } : {}),
    })
      .select("_id")
      .lean();
    if (!existing) return slug;
    n += 1;
    slug = `${base}-${n}`;
  }
}

function sanitizeOfferItems(items) {
  if (!Array.isArray(items)) return [];
  const seen = new Set();
  const out = [];
  for (const row of items) {
    const pid = row?.productId && typeof row.productId === "object"
      ? row.productId._id || row.productId.id
      : row?.productId;
    if (!pid || !mongoose.Types.ObjectId.isValid(String(pid))) continue;
    const key = String(pid);
    if (seen.has(key)) continue;
    seen.add(key);
    const offerPrice = Math.max(0, Number(row.offerPrice) || 0);
    out.push({ productId: new mongoose.Types.ObjectId(key), offerPrice });
  }
  return out;
}

// POST /api/special-pages/admin — create a special page
router.post(
  "/admin",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const body = req.body || {};
      const name = String(body.name || "").trim();
      if (!name) return res.status(400).json({ error: "Name is required." });

      const hasTimer = Boolean(body.hasTimer);
      const offerStartAt = body.offerStartAt ? new Date(body.offerStartAt) : null;
      const offerEndAt = body.offerEndAt ? new Date(body.offerEndAt) : null;
      if (hasTimer && (!offerEndAt || Number.isNaN(offerEndAt.getTime()))) {
        return res
          .status(400)
          .json({ error: "offerEndAt is required when countdown timer is enabled." });
      }

      const slug = await ensureUniqueSlug(body.slug || name);
      const offerItems = sanitizeOfferItems(body.offerItems);

      const page = await SpecialPage.create({
        name,
        slug,
        description: String(body.description || ""),
        banner: body.banner || {},
        cardImage: body.cardImage || {},
        isActive: body.isActive !== false,
        hasTimer,
        offerStartAt: offerStartAt && !Number.isNaN(offerStartAt.getTime()) ? offerStartAt : null,
        offerEndAt: offerEndAt && !Number.isNaN(offerEndAt.getTime()) ? offerEndAt : null,
        showOnOffersPage: body.showOnOffersPage !== false,
        showOfferBadge: body.showOfferBadge !== false,
        sortOrder: Number(body.sortOrder) || 0,
        offerItems,
      });

      if (offerItems.length > 0) {
        await Product.updateMany(
          { _id: { $in: offerItems.map((i) => i.productId) } },
          { $addToSet: { specialPageIds: page._id } },
        );
      }

      invalidateOfferPricingCache();
      res.status(201).json({ ok: true, page });
    } catch (err) {
      res.status(500).json({ error: err.message || "Could not create special page." });
    }
  },
);

// PUT /api/special-pages/admin/sync-product/:productId — sync a single product's
// special page memberships & offer prices from Product Create/Edit form.
router.put(
  "/admin/sync-product/:productId",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const { productId } = req.params;
      if (!mongoose.Types.ObjectId.isValid(productId)) {
        return res.status(400).json({ error: "Invalid productId" });
      }
      const productObjId = new mongoose.Types.ObjectId(productId);
      const assignments = Array.isArray(req.body?.assignments)
        ? req.body.assignments
        : [];

      const validMap = new Map(); // specialPageId -> offerPrice
      for (const a of assignments) {
        const spId = String(a?.specialPageId || "").trim();
        if (!mongoose.Types.ObjectId.isValid(spId)) continue;
        validMap.set(spId, Math.max(0, Number(a?.offerPrice) || 0));
      }

      const selectedIds = Array.from(validMap.keys()).map(
        (id) => new mongoose.Types.ObjectId(id),
      );

      // Update Product.specialPageIds
      await Product.findByIdAndUpdate(productObjId, {
        $set: { specialPageIds: selectedIds },
      });

      // Remove product from any unchecked SpecialPage
      await SpecialPage.updateMany(
        {
          _id: { $nin: selectedIds },
          "offerItems.productId": productObjId,
        },
        { $pull: { offerItems: { productId: productObjId } } },
      );

      // Upsert product offerItem into each checked SpecialPage
      for (const [spId, offerPrice] of validMap.entries()) {
        await SpecialPage.updateOne(
          { _id: spId },
          { $pull: { offerItems: { productId: productObjId } } },
        );
        await SpecialPage.updateOne(
          { _id: spId },
          { $push: { offerItems: { productId: productObjId, offerPrice } } },
        );
      }

      invalidateOfferPricingCache();
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message || "Could not sync special pages." });
    }
  },
);

// PUT /api/special-pages/admin/:id — update a special page
router.put(
  "/admin/:id",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const id = req.params.id;
      if (!mongoose.Types.ObjectId.isValid(id)) {
        return res.status(400).json({ error: "Invalid ID" });
      }
      const existing = await SpecialPage.findById(id);
      if (!existing) return res.status(404).json({ error: "Special page not found" });

      const body = req.body || {};
      const name = body.name != null ? String(body.name).trim() : existing.name;
      if (!name) return res.status(400).json({ error: "Name is required." });

      const hasTimer = body.hasTimer != null ? Boolean(body.hasTimer) : existing.hasTimer;
      const offerStartAt =
        body.offerStartAt !== undefined
          ? body.offerStartAt
            ? new Date(body.offerStartAt)
            : null
          : existing.offerStartAt;
      const offerEndAt =
        body.offerEndAt !== undefined
          ? body.offerEndAt
            ? new Date(body.offerEndAt)
            : null
          : existing.offerEndAt;

      if (hasTimer && (!offerEndAt || Number.isNaN(offerEndAt.getTime()))) {
        return res
          .status(400)
          .json({ error: "offerEndAt is required when countdown timer is enabled." });
      }

      const prevIds = (existing.offerItems || []).map((i) => String(i.productId));
      const offerItems =
        body.offerItems !== undefined
          ? sanitizeOfferItems(body.offerItems)
          : existing.offerItems;
      const nextIds = offerItems.map((i) => String(i.productId));

      existing.name = name;
      if (body.slug != null && String(body.slug).trim() !== existing.slug) {
        existing.slug = await ensureUniqueSlug(body.slug, existing._id);
      }
      if (body.description !== undefined) existing.description = String(body.description || "");
      if (body.banner !== undefined) existing.banner = body.banner || {};
      if (body.cardImage !== undefined) existing.cardImage = body.cardImage || {};
      if (body.isActive !== undefined) existing.isActive = Boolean(body.isActive);
      existing.hasTimer = hasTimer;
      existing.offerStartAt = offerStartAt;
      existing.offerEndAt = offerEndAt;
      if (body.showOnOffersPage !== undefined) {
        existing.showOnOffersPage = Boolean(body.showOnOffersPage);
      }
      if (body.showOfferBadge !== undefined) {
        existing.showOfferBadge = Boolean(body.showOfferBadge);
      }
      if (body.sortOrder !== undefined) existing.sortOrder = Number(body.sortOrder) || 0;
      existing.offerItems = offerItems;

      await existing.save();

      // Sync Product.specialPageIds
      const removedIds = prevIds.filter((pid) => !nextIds.includes(pid));
      if (removedIds.length > 0) {
        await Product.updateMany(
          { _id: { $in: removedIds } },
          { $pull: { specialPageIds: existing._id } },
        );
      }
      if (nextIds.length > 0) {
        await Product.updateMany(
          { _id: { $in: nextIds } },
          { $addToSet: { specialPageIds: existing._id } },
        );
      }

      invalidateOfferPricingCache();
      res.json({ ok: true, page: existing });
    } catch (err) {
      res.status(500).json({ error: err.message || "Could not update special page." });
    }
  },
);

// DELETE /api/special-pages/admin/:id — delete a special page
router.delete(
  "/admin/:id",
  requireAdmin,
  requirePermission("catalog"),
  async (req, res) => {
    try {
      const id = req.params.id;
      if (!mongoose.Types.ObjectId.isValid(id)) {
        return res.status(400).json({ error: "Invalid ID" });
      }
      const deleted = await SpecialPage.findByIdAndDelete(id);
      if (!deleted) return res.status(404).json({ error: "Special page not found" });

      await Product.updateMany(
        { specialPageIds: deleted._id },
        { $pull: { specialPageIds: deleted._id } },
      );

      invalidateOfferPricingCache();
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: "Could not delete special page." });
    }
  },
);

export default router;
