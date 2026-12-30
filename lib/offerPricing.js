import SpecialPage from "../models/SpecialPage.js";

const CACHE_TTL_MS = 20_000;
let _cache = null;
let _cacheAt = 0;

export function invalidateOfferPricingCache() {
  _cache = null;
  _cacheAt = 0;
}

export function getSpecialPageStatus(page, now = new Date()) {
  if (!page || !page.hasTimer || !page.offerEndAt) return "none";
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const startMs = page.offerStartAt ? new Date(page.offerStartAt).getTime() : null;
  const endMs = new Date(page.offerEndAt).getTime();
  if (Number.isNaN(endMs) || endMs <= nowMs) return "ended";
  if (startMs != null && !Number.isNaN(startMs) && startMs > nowMs) return "upcoming";
  return "live";
}

async function loadLiveOfferMap(now = new Date()) {
  const nowMs = now.getTime();
  if (_cache && nowMs - _cacheAt < CACHE_TTL_MS) {
    return _cache;
  }

  const pages = await SpecialPage.find({
    isActive: true,
    hasTimer: true,
    offerEndAt: { $gt: now },
    $or: [{ offerStartAt: null }, { offerStartAt: { $lte: now } }],
  })
    .select("_id name slug offerStartAt offerEndAt showOfferBadge offerItems")
    .lean();

  // Map<productIdString, Array<{ specialPageId, name, slug, offerPrice, offerEndAt, showOfferBadge }>>
  const map = new Map();
  for (const page of pages) {
    if (!Array.isArray(page.offerItems)) continue;
    for (const item of page.offerItems) {
      if (!item?.productId) continue;
      const offerPrice = Number(item.offerPrice);
      if (!Number.isFinite(offerPrice) || offerPrice < 0) continue;
      const pid = String(item.productId);
      const list = map.get(pid) || [];
      list.push({
        specialPageId: String(page._id),
        name: page.name,
        slug: page.slug,
        offerPrice,
        offerStartAt: page.offerStartAt || null,
        offerEndAt: page.offerEndAt,
        showOfferBadge: page.showOfferBadge !== false,
      });
      map.set(pid, list);
    }
  }

  _cache = map;
  _cacheAt = nowMs;
  return map;
}

function applyBestOfferToProduct(product, offerMap) {
  if (!product || !product._id) return product;
  const pid = String(product._id);
  const candidates = offerMap.get(pid);
  if (!candidates || candidates.length === 0) return product;

  const originalPrice = Number(product.price);
  if (!Number.isFinite(originalPrice) || originalPrice <= 0) return product;

  // Pick lowest offerPrice strictly less than originalPrice
  let best = null;
  for (const c of candidates) {
    if (c.offerPrice >= originalPrice) continue;
    if (!best || c.offerPrice < best.offerPrice) {
      best = c;
    }
  }
  if (!best) return product;

  const plain =
    typeof product.toObject === "function" ? product.toObject() : { ...product };
  const compareAt =
    plain.compareAtPrice && Number(plain.compareAtPrice) > originalPrice
      ? Number(plain.compareAtPrice)
      : originalPrice;

  return {
    ...plain,
    originalPrice,
    price: best.offerPrice,
    compareAtPrice: compareAt,
    activeOffer: {
      specialPageId: best.specialPageId,
      name: best.name,
      slug: best.slug,
      offerPrice: best.offerPrice,
      originalPrice,
      offerStartAt: best.offerStartAt,
      offerEndAt: best.offerEndAt,
      showOfferBadge: best.showOfferBadge,
    },
  };
}

export async function applyOfferPricingToProduct(product) {
  if (!product) return product;
  const offerMap = await loadLiveOfferMap(new Date());
  return applyBestOfferToProduct(product, offerMap);
}

export async function applyOfferPricingToProducts(products) {
  if (!Array.isArray(products) || products.length === 0) return products;
  const offerMap = await loadLiveOfferMap(new Date());
  if (offerMap.size === 0) return products;
  return products.map((p) => applyBestOfferToProduct(p, offerMap));
}
