// Parse human-readable warranty period strings (e.g. "6 months", "1 year", "7 days")
// into a numeric day count. Returns 0 if no valid duration is found.
export function parseWarrantyDays(period) {
  const raw = String(period || "").trim().toLowerCase();
  if (!raw || raw === "none" || raw === "no warranty") return 0;

  const match = raw.match(/(\d+(?:\.\d+)?)\s*(day|days|d|week|weeks|w|month|months|mo|year|years|yr|yrs|y)/i);
  if (!match) {
    // Plain number assumes days
    const num = Number(raw);
    return Number.isFinite(num) && num > 0 ? Math.round(num) : 0;
  }

  const value = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (!Number.isFinite(value) || value <= 0) return 0;

  if (unit.startsWith("y")) return Math.round(value * 365);
  if (unit.startsWith("mo")) return Math.round(value * 30);
  if (unit.startsWith("w")) return Math.round(value * 7);
  return Math.round(value);
}

export function formatInvoiceNumber(order) {
  if (order?.invoiceNo) return order.invoiceNo;
  if (order?.orderNo != null && order.orderNo !== "") {
    return `INV-${order.orderNo}`;
  }
  const suffix = String(order?._id || "").slice(-8).toUpperCase();
  return suffix ? `INV-${suffix}` : "";
}

// Compute live warranty status for a single order item without any cron job.
export function getItemWarrantyStatus(item, now = new Date()) {
  const days = Number(item?.warrantyDays) || 0;
  if (item?.warrantyVoidedAt) {
    return {
      status: "voided",
      label: item.warrantyLabel || `${days} days`,
      reason: item.warrantyVoidReason || "Order returned/refunded",
      voidedAt: item.warrantyVoidedAt,
      daysRemaining: 0,
      startsAt: item.warrantyStartsAt || null,
      endsAt: item.warrantyEndsAt || null,
    };
  }
  if (days <= 0) {
    return {
      status: "none",
      label: "",
      daysRemaining: 0,
      startsAt: null,
      endsAt: null,
    };
  }
  if (!item?.warrantyStartsAt || !item?.warrantyEndsAt) {
    return {
      status: "pending",
      label: item.warrantyLabel || `${days} days`,
      daysRemaining: days,
      startsAt: null,
      endsAt: null,
    };
  }

  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const endMs = new Date(item.warrantyEndsAt).getTime();
  const diffDays = Math.ceil((endMs - nowMs) / 86_400_000);

  if (diffDays <= 0) {
    return {
      status: "expired",
      label: item.warrantyLabel || `${days} days`,
      daysRemaining: diffDays,
      startsAt: item.warrantyStartsAt,
      endsAt: item.warrantyEndsAt,
    };
  }
  if (diffDays <= 15) {
    return {
      status: "expiring_soon",
      label: item.warrantyLabel || `${days} days`,
      daysRemaining: diffDays,
      startsAt: item.warrantyStartsAt,
      endsAt: item.warrantyEndsAt,
    };
  }
  return {
    status: "active",
    label: item.warrantyLabel || `${days} days`,
    daysRemaining: diffDays,
    startsAt: item.warrantyStartsAt,
    endsAt: item.warrantyEndsAt,
  };
}

// Idempotently stamp warranty start/end dates on an order's items upon delivery.
// Returns true if any item was updated.
export function stampOrderWarranty(order, deliveredAt = new Date(), { force = false } = {}) {
  if (!order || !Array.isArray(order.items)) return false;
  const startDate = deliveredAt ? new Date(deliveredAt) : new Date();
  if (Number.isNaN(startDate.getTime())) return false;

  let changed = false;
  for (const item of order.items) {
    const days = Number(item.warrantyDays) || 0;
    if (days <= 0) continue;
    if (item.warrantyVoidedAt && !force) continue;
    if (item.warrantyStartsAt && !force) continue;

    item.warrantyStartsAt = startDate;
    item.warrantyEndsAt = new Date(startDate.getTime() + days * 86_400_000);
    if (force) {
      item.warrantyVoidedAt = null;
      item.warrantyVoidReason = "";
    }
    changed = true;
  }
  return changed;
}

// Void warranty on all items (or a single item index) when returned/refunded.
// Returns true if any item was updated.
export function voidOrderWarranty(
  order,
  reason = "Order returned",
  itemIndex = null,
) {
  if (!order || !Array.isArray(order.items)) return false;
  const now = new Date();
  let changed = false;

  order.items.forEach((item, idx) => {
    if (itemIndex != null && idx !== Number(itemIndex)) return;
    if ((Number(item.warrantyDays) || 0) <= 0) return;
    if (item.warrantyVoidedAt) return;
    item.warrantyVoidedAt = now;
    item.warrantyVoidReason = String(reason || "Voided");
    changed = true;
  });

  return changed;
}
