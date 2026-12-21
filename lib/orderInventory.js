import mongoose from "mongoose";
import Product from "../models/Product.js";
import Order from "../models/Order.js";

const attrsFor = (variant) => {
  const attrs = { ...(variant.attributes || {}) };
  if (variant.color?.name && !Object.keys(attrs).some((k) => /^colou?rs?$/i.test(k))) attrs.Color = variant.color.name;
  if (variant.size && !Object.keys(attrs).some((k) => /^sizes?$/i.test(k))) attrs.Size = variant.size;
  return attrs;
};

export function findOrderVariant(product, item) {
  if (!product?.variants?.length) return null;
  if (item.variantId) return product.variants.find(v => String(v._id) === String(item.variantId)) || null;
  const wanted = { ...(item.color ? { Color: item.color } : {}), ...(item.size ? { Size: item.size } : {}), ...(item.attributes || {}) };
  if (item.attrGroup && item.attrValue) wanted[item.attrGroup] = item.attrValue;
  const entries = Object.entries(wanted).filter(([, value]) => value != null && String(value).trim());
  if (!entries.length) return null;
  return product.variants.find(v => {
    const attrs = attrsFor(v);
    return entries.every(([key, value]) => {
      const actualKey = Object.keys(attrs).find(k => k.toLowerCase() === key.toLowerCase());
      return actualKey && String(attrs[actualKey]).trim().toLowerCase() === String(value).trim().toLowerCase();
    });
  }) || null;
}

const groupedItems = (items) => {
  const groups = new Map();
  for (const item of items || []) {
    if (!mongoose.isValidObjectId(item.productId)) throw new Error(`Invalid product in order: ${item.title || item.productId}`);
    const key = String(item.productId);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return groups;
};

// Conditional updates make competing checkouts contend on the same stock value.
export async function reserveOrderStock(items) {
  const applied = [];
  try {
    for (const [productId, lines] of groupedItems(items)) {
      const product = await Product.findById(productId).lean();
      if (!product) throw new Error("A product in this order no longer exists.");
      // Lean reads don't apply schema defaults for older product documents.
      // Only an explicit false disables stock tracking.
      if (product.trackInventory === false) continue;
      const quantity = lines.reduce((sum, item) => sum + Number(item.quantity || 0), 0);
      if (product.variants?.length) {
        for (const item of lines) {
          const variant = findOrderVariant(product, item);
          if (!variant) throw new Error(`Please select a valid variant for ${product.title}.`);
          item.variantId = String(variant._id);
        }
      }
      applied.push({ productId, quantity, variantDeltas: [] });
      if (product.variants?.length) {
        const deltas = new Map();
        for (const item of lines) deltas.set(item.variantId, (deltas.get(item.variantId) || 0) + Number(item.quantity || 0));
        for (const [variantId, qty] of deltas) {
          const filter = { _id: productId, trackInventory: true, variants: { $elemMatch: { _id: variantId, ...(product.allowOverselling ? {} : { inventory: { $gte: qty } }) } } };
          const variantObjectId = new mongoose.Types.ObjectId(variantId);
          const updated = await Product.updateOne(filter, [{ $set: { variants: { $map: { input: "$variants", as: "variant", in: { $cond: [{ $eq: ["$$variant._id", variantObjectId] }, { $mergeObjects: ["$$variant", { inventory: { $subtract: [{ $ifNull: ["$$variant.inventory", 0] }, qty] } }] }, "$$variant"] } } } } }, { $set: { inventory: { $sum: "$variants.inventory" } } }], { updatePipeline: true });
          if (!updated.modifiedCount) throw new Error(`Insufficient stock for the selected variant of ${product.title}.`);
          applied[applied.length - 1].variantDeltas.push({ variantId, quantity: qty });
        }
      } else {
        const parentFilter = { _id: productId, trackInventory: true, ...(product.allowOverselling ? {} : { inventory: { $gte: quantity } }) };
        const parent = await Product.updateOne(parentFilter, { $inc: { inventory: -quantity } });
        if (!parent.modifiedCount) throw new Error(`Insufficient stock for ${product.title}.`);
      }
    }
    return items;
  } catch (error) {
    await restoreDeltas(applied).catch(() => {});
    throw error;
  }
}

async function restoreDeltas(deltas) {
  for (const row of [...deltas].reverse()) {
    for (const variant of [...row.variantDeltas].reverse()) {
      const variantObjectId = new mongoose.Types.ObjectId(variant.variantId);
      await Product.updateOne({ _id: row.productId, "variants._id": variantObjectId }, [{ $set: { variants: { $map: { input: "$variants", as: "entry", in: { $cond: [{ $eq: ["$$entry._id", variantObjectId] }, { $mergeObjects: ["$$entry", { inventory: { $add: [{ $ifNull: ["$$entry.inventory", 0] }, variant.quantity] } }] }, "$$entry"] } } } } }, { $set: { inventory: { $sum: "$variants.inventory" } } }], { updatePipeline: true });
    }
    if (!row.variantDeltas.length) await Product.updateOne({ _id: row.productId }, { $inc: { inventory: row.quantity } });
  }
}

export async function releaseOrderStock(order) {
  const claimed = await Order.findOneAndUpdate(
    { _id: order._id, stockReserved: true },
    { $set: { stockReserved: false } },
    { new: false },
  );
  if (!claimed) return false;
  const deltas = [];
  for (const [productId, lines] of groupedItems(claimed.items)) {
    const product = await Product.findById(productId).select("trackInventory variants").lean();
    if (!product || product.trackInventory === false) continue;
    const row = { productId, quantity: lines.reduce((sum, item) => sum + Number(item.quantity || 0), 0), variantDeltas: [] };
    if (product.variants?.length) {
      const byVariant = new Map();
      for (const item of lines) if (item.variantId) byVariant.set(item.variantId, (byVariant.get(item.variantId) || 0) + Number(item.quantity || 0));
      for (const [variantId, quantity] of byVariant) row.variantDeltas.push({ variantId, quantity });
    }
    deltas.push(row);
  }
  await restoreDeltas(deltas);
  return true;
}

export async function restoreReservedStock(items) {
  await restoreOrderLines(items);
}

export async function reconcileOrderStock(order, previousItems) {
  if (!order.stockReserved) return;
  // Return old quantities, then reserve the edited lines. If reservation fails,
  // restore the original reservation so the order remains internally consistent.
  await restoreOrderLines(previousItems);
  try {
    await reserveOrderStock(order.items);
    order.stockReserved = true;
  } catch (error) {
    await reserveOrderStock(previousItems);
    throw error;
  }
}

async function restoreOrderLines(items) {
  const deltas = [];
  for (const [productId, lines] of groupedItems(items)) {
    const product = await Product.findById(productId).select("trackInventory variants").lean();
    if (!product || product.trackInventory === false) continue;
    const row = { productId, quantity: lines.reduce((sum, item) => sum + Number(item.quantity || 0), 0), variantDeltas: [] };
    const byVariant = new Map();
    for (const item of lines) if (item.variantId) byVariant.set(item.variantId, (byVariant.get(item.variantId) || 0) + Number(item.quantity || 0));
    for (const [variantId, quantity] of byVariant) row.variantDeltas.push({ variantId, quantity });
    deltas.push(row);
  }
  await restoreDeltas(deltas);
}
