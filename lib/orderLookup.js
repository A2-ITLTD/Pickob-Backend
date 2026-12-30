import mongoose from 'mongoose';
import Order from '../models/Order.js';
import { extractTrackingIdFromUrl } from './couriers/trackingUtils.js';
import { formatInvoiceNumber, getItemWarrantyStatus } from './warranty.js';

export function formatOrderIdSuffix(id) {
  return String(id || '').slice(-8).toUpperCase();
}

// Human-facing order number. New orders carry a numeric `orderNo` → "pk100000".
// Older orders have none → legacy "#<_id suffix>". Accepts an order document.
export function formatOrderNumber(order) {
  if (order && order.orderNo != null && order.orderNo !== '') {
    return `pk${order.orderNo}`;
  }
  return `#${formatOrderIdSuffix(order?._id)}`;
}

// Parse a "pk123456" reference back to its numeric orderNo (else null).
export function parsePkOrderNo(value) {
  const m = String(value || '').trim().match(/^#?pk0*(\d+)$/i);
  return m ? Number(m[1]) : null;
}

const BN_TO_EN = {
  "০": "0", "১": "1", "২": "2", "৩": "3", "৪": "4",
  "৫": "5", "৬": "6", "৭": "7", "৮": "8", "৯": "9",
};

export function normalizePhone(phone) {
  const converted = String(phone || '').replace(/[০-৯]/g, (d) => BN_TO_EN[d] || d);
  return converted.replace(/\D/g, '');
}

function isFullObjectId(value) {
  return /^[a-f\d]{24}$/i.test(String(value || '').trim());
}

export async function findOrderByIdOrSuffix(rawId) {
  const clean = String(rawId || '').trim().replace(/^#/, '');
  if (!clean) return null;

  // New-style "INV-100000" or "INV-pk100000" invoice reference → look up by invoiceNo or orderNo.
  const invMatch = clean.match(/^inv-(?:pk)?0*(\d+)$/i);
  if (invMatch) {
    const num = invMatch[1];
    return Order.findOne({
      $or: [
        { invoiceNo: `INV-${num}` },
        { invoiceNo: { $regex: new RegExp(`^inv-(?:pk)?0*${num}$`, 'i') } },
        { orderNo: Number(num) },
      ],
    });
  }

  // New-style "pk100000" reference → look up by numeric orderNo.
  const pkNo = parsePkOrderNo(clean);
  if (pkNo != null) {
    return Order.findOne({ orderNo: pkNo });
  }

  if (isFullObjectId(clean)) {
    return Order.findById(clean);
  }

  const suffix = clean.toUpperCase().slice(-8);
  const matches = await Order.aggregate([
    {
      $addFields: {
        idSuffix: {
          $toUpper: { $substr: [{ $toString: '$_id' }, 16, 8] },
        },
      },
    },
    { $match: { idSuffix: suffix } },
    { $sort: { createdAt: -1 } },
    { $limit: 1 },
  ]);

  if (!matches.length) return null;
  return Order.findById(matches[0]._id);
}

export async function findOrderByTrackingId(rawTrackingId) {
  const clean = String(rawTrackingId || '').trim();
  if (!clean) return null;

  const order = await Order.findOne({ 'shipment.trackingId': clean }).sort({
    createdAt: -1,
  });
  if (order) return order;

  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return Order.findOne({
    'shipment.trackingId': { $regex: new RegExp(`${escaped}$`, 'i') },
  }).sort({ createdAt: -1 });
}

export async function findOrderByTrackingUrl(rawUrl) {
  const clean = String(rawUrl || '').trim();
  if (!clean) return null;

  const exact = await Order.findOne({ 'shipment.trackingUrl': clean }).sort({
    createdAt: -1,
  });
  if (exact) return exact;

  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const partial = await Order.findOne({
    'shipment.trackingUrl': { $regex: escaped, $options: 'i' },
  }).sort({ createdAt: -1 });
  if (partial) return partial;

  const extracted = extractTrackingIdFromUrl(null, clean);
  if (extracted) {
    return findOrderByTrackingId(extracted);
  }

  return null;
}

export async function findOrdersByPhone(phone) {
  const raw = String(phone || '').trim();
  const digits = normalizePhone(raw);
  if (!digits && !raw) return [];

  const or = [];
  if (digits) {
    const tailEn = digits.length >= 10 ? digits.slice(-10) : digits;
    const EN_TO_BN = { "0": "০", "1": "১", "2": "২", "3": "৩", "4": "৪", "5": "৫", "6": "৬", "7": "৭", "8": "৮", "9": "৯" };
    const tailBn = tailEn.replace(/[0-9]/g, (d) => EN_TO_BN[d] || d);
    or.push({ 'billingDetails.phone': new RegExp(`${tailEn}$`) });
    or.push({ 'billingDetails.phone': new RegExp(`${tailBn}$`) });
  }
  if (raw) {
    or.push({ 'billingDetails.phone': raw });
  }

  return Order.find({ $or: or })
    .sort({ createdAt: -1 })
    .limit(50);
}

export function phoneMatchesOrder(order, phone) {
  const orderPhone = normalizePhone(order?.billingDetails?.phone);
  const queryPhone = normalizePhone(phone);
  if (!orderPhone || !queryPhone) return false;
  return (
    orderPhone === queryPhone ||
    orderPhone.endsWith(queryPhone) ||
    queryPhone.endsWith(orderPhone)
  );
}

export function toPublicTrackOrder(order) {
  return {
    _id: order._id,
    orderId: formatOrderIdSuffix(order._id),
    orderNo: order.orderNo ?? null,
    orderNumber: formatOrderNumber(order),
    invoiceNo: formatInvoiceNumber(order),
    status: order.status,
    paymentStatus: order.paymentStatus,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    items: (order.items || []).map((item) => ({
      ...(typeof item.toObject === 'function' ? item.toObject() : item),
      warranty: getItemWarrantyStatus(item),
    })),
    total: order.total,
    billingDetails: {
      name: order.billingDetails?.name,
      phone: order.billingDetails?.phone,
      city: order.billingDetails?.city,
    },
    shipment: order.shipment,
    assignedAgent: order.assignedAgent || null,
  };
}
