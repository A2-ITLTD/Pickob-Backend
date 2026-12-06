import mongoose from "mongoose";
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import User from '../models/User.js';
import RewardSettings from '../models/RewardSettings.js';
import RewardPointLot from '../models/RewardPointLot.js';

export const POINTS_PER_TK = 100;
export const DEFAULT_REWARD_SETTINGS = {
  enabled: true,
  registrationPointsEnabled: true,
  registrationPoints: 50,
  purchaseRewardPercentage: 2,
  minPointsForRedemption: 100,
  pointsPerTk: POINTS_PER_TK,
  maxDiscountPerOrder: 200,
  expiryEnabled: true,
  validityDays: 180,
};

export async function getRewardSettings() {
  const settings = await RewardSettings.findOne({ key: "default" }).lean();
  return { ...DEFAULT_REWARD_SETTINGS, ...(settings || {}) };
}

export function calcPurchaseRewardPoints(subtotal, percentage) {
  const amount = Math.max(0, Number(subtotal) || 0);
  const rate = Math.max(0, Number(percentage) || 0);
  return Math.floor((amount * rate) / 100);
}

async function withRewardTransaction(work) {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await work(session);
    });
    return result;
  } finally {
    await session.endSession();
  }
}

export function pointsToTk(points, pointsPerTk = POINTS_PER_TK) {
  const rate = Math.max(1, Number(pointsPerTk) || POINTS_PER_TK);
  return Math.floor(Math.max(0, Number(points) || 0) / rate);
}

export function calcLineRewardPoints(rewardPoints, quantity) {
  return Math.max(0, Number(rewardPoints) || 0) * Math.max(1, Number(quantity) || 1);
}

export function calcItemsRewardPoints(items) {
  return (items || []).reduce(
    (sum, item) => sum + calcLineRewardPoints(item.rewardPoints, item.quantity),
    0,
  );
}

export function resolveRedeemablePoints(
  requested,
  available,
  maxTkDiscount,
  pointsPerTk = POINTS_PER_TK,
  minPointsForRedemption = 1,
) {
  const req = Math.max(0, Math.floor(Number(requested) || 0));
  const avail = Math.max(0, Math.floor(Number(available) || 0));
  const rate = Math.max(1, Math.floor(Number(pointsPerTk) || POINTS_PER_TK));
  if (avail < Math.max(1, Number(minPointsForRedemption) || 1)) {
    return { pointsRedeemed: 0, pointsDiscount: 0 };
  }
  const capped = Math.min(req, avail);
  const maxPoints = Math.floor(Math.max(0, Number(maxTkDiscount) || 0) * rate);
  const redeemable = Math.min(capped, maxPoints);
  const pointsRedeemed = Math.floor(redeemable / rate) * rate;
  return {
    pointsRedeemed,
    pointsDiscount: pointsToTk(pointsRedeemed, rate),
  };
}

function expirationDate(settings) {
  if (!settings.expiryEnabled) return null;
  return new Date(Date.now() + Math.max(1, Number(settings.validityDays) || 180) * 86400000);
}

export async function grantRewardPoints(userId, points, source, sourceKey) {
  const amount = Math.max(0, Math.floor(Number(points) || 0));
  if (!userId || amount <= 0) return false;
  const settings = await getRewardSettings();
  try {
    return await withRewardTransaction(async (session) => {
      await RewardPointLot.create(
        [
          {
            userId,
            source,
            sourceKey,
            pointsGranted: amount,
            pointsRemaining: amount,
            expiresAt: expirationDate(settings),
          },
        ],
        { session },
      );
      const result = await User.updateOne(
        { _id: userId },
        { $inc: { rewardPointsBalance: amount } },
        { session },
      );
      if (!result.matchedCount) {
        throw new Error("Cannot credit reward points to a missing customer.");
      }
      return true;
    });
  } catch (error) {
    if (error?.code === 11000) return false;
    throw error;
  }
}

export async function expireRewardPointsForUser(userId, now = new Date()) {
  const hasExpiredPoints = await RewardPointLot.exists({
    userId,
    expiresAt: { $ne: null, $lte: now },
    pointsRemaining: { $gt: 0 },
  });
  if (!hasExpiredPoints) return 0;

  return withRewardTransaction(async (session) => {
    const expiredLots = await RewardPointLot.find({
      userId,
      expiresAt: { $ne: null, $lte: now },
      pointsRemaining: { $gt: 0 },
    })
      .session(session)
      .lean();
    let expired = 0;

    for (const lot of expiredLots) {
      const result = await RewardPointLot.updateOne(
        { _id: lot._id, pointsRemaining: lot.pointsRemaining },
        { $set: { pointsRemaining: 0 } },
        { session },
      );
      if (!result.modifiedCount) continue;
      const balanceUpdate = await User.updateOne(
        { _id: userId, rewardPointsBalance: { $gte: lot.pointsRemaining } },
        { $inc: { rewardPointsBalance: -lot.pointsRemaining } },
        { session },
      );
      if (!balanceUpdate.modifiedCount) {
        throw new Error("Reward point balance changed while expiring points.");
      }
      expired += lot.pointsRemaining;
    }
    return expired;
  });
}

export async function expireRewardPointsBatch(limit = 500) {
  const expiredLots = await RewardPointLot.find({
    expiresAt: { $ne: null, $lte: new Date() },
    pointsRemaining: { $gt: 0 },
  })
    .select("userId")
    .limit(limit)
    .lean();
  const userIds = [...new Set(expiredLots.map((lot) => String(lot.userId)))];
  let expired = 0;
  for (const userId of userIds) {
    expired += await expireRewardPointsForUser(userId);
  }
  return { users: userIds.length, points: expired };
}

export async function getAvailableRewardPoints(userId) {
  await expireRewardPointsForUser(userId);
  const user = await User.findById(userId)
    .select("rewardPointsBalance")
    .lean();
  return Math.max(0, Number(user?.rewardPointsBalance) || 0);
}

export async function deductUserRewardPoints(userId, points) {
  const amount = Math.max(0, Math.floor(Number(points) || 0));
  if (!userId || amount <= 0) return [];
  await expireRewardPointsForUser(userId);
  return withRewardTransaction(async (session) => {
    const balanceUpdate = await User.updateOne(
      { _id: userId, rewardPointsBalance: { $gte: amount } },
      { $inc: { rewardPointsBalance: -amount } },
      { session },
    );
    if (!balanceUpdate.modifiedCount) {
      throw new Error("Insufficient reward point balance. Refresh checkout and try again.");
    }

    let remaining = amount;
    const allocations = [];
    const lots = await RewardPointLot.find({
      userId,
      pointsRemaining: { $gt: 0 },
      $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
    })
      .sort({ expiresAt: 1, createdAt: 1 })
      .session(session)
      .lean();
    for (const lot of lots) {
      if (!remaining) break;
      const take = Math.min(remaining, lot.pointsRemaining);
      const result = await RewardPointLot.updateOne(
        { _id: lot._id, pointsRemaining: lot.pointsRemaining },
        { $inc: { pointsRemaining: -take } },
        { session },
      );
      if (!result.modifiedCount) {
        throw new Error("Reward point lots changed during checkout. Please try again.");
      }
      allocations.push({ lotId: lot._id, points: take });
      remaining -= take;
    }
    return allocations;
  });
}

async function applyRewardPointRefund(session, userId, amount, allocations) {
  let refundAmount = Math.max(
    0,
    amount - allocations.reduce((sum, allocation) => sum + allocation.points, 0),
  );
  const now = new Date();
  for (const allocation of allocations) {
    const lot = await RewardPointLot.findOne({
      _id: allocation.lotId,
      userId,
      $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
    }).session(session);
    if (!lot) continue;
    const restored = Math.min(
      allocation.points,
      Math.max(0, lot.pointsGranted - lot.pointsRemaining),
    );
    if (!restored) continue;
    lot.pointsRemaining += restored;
    await lot.save({ session });
    refundAmount += restored;
  }
  if (refundAmount > 0) {
    const result = await User.updateOne(
      { _id: userId },
      { $inc: { rewardPointsBalance: refundAmount } },
      { session },
    );
    if (!result.matchedCount) {
      throw new Error("Cannot refund reward points to a missing customer.");
    }
  }
}

export async function refundUserRewardPoints(userId, points, allocations = []) {
  const amount = Math.max(0, Math.floor(Number(points) || 0));
  if (!userId || amount <= 0) return;
  return withRewardTransaction((session) =>
    applyRewardPointRefund(session, userId, amount, allocations),
  );
}

export async function refundOrderRewardPoints(order) {
  const amount = Math.max(0, Math.floor(Number(order?.rewardPointsRedeemed) || 0));
  if (!order?._id || !order.userId || amount <= 0) return false;

  const refunded = await withRewardTransaction(async (session) => {
    const claim = await Order.updateOne(
      { _id: order._id, rewardPointsRefunded: { $ne: true } },
      { $set: { rewardPointsRefunded: true } },
      { session },
    );
    if (!claim.modifiedCount) return false;
    await applyRewardPointRefund(
      session,
      order.userId,
      amount,
      order.rewardPointsRedemptionAllocations || [],
    );
    return true;
  });
  order.rewardPointsRefunded = true;
  return refunded;
}

export async function creditOrderRewardPoints(order) {
  if (!order?.userId || order.rewardPointsCredited) return false;

  let earned = order.rewardPointsEarned;
  if (earned == null) {
    earned = 0;
    order.rewardPointsEarned = 0;
  }

  if (earned <= 0) {
    order.rewardPointsCredited = true;
    order.rewardPointsCreditedAt = new Date();
    return false;
  }

  await grantRewardPoints(order.userId, earned, "order", String(order._id));
  order.rewardPointsCredited = true;
  order.rewardPointsCreditedAt = new Date();
  return true;
}

export async function enrichOrderItemsWithRewardPoints(items) {
  const productIds = (items || []).map((i) => i.productId).filter(Boolean);
  const products = await Product.find({ _id: { $in: productIds } })
    .select('rewardPoints title')
    .lean();
  const map = Object.fromEntries(products.map((p) => [String(p._id), p]));

  return (items || []).map((item) => {
    const prod = map[String(item.productId)];
    const rewardPoints = Number(item.rewardPoints ?? prod?.rewardPoints ?? 0);
    return {
      ...item,
      rewardPoints,
      lineRewardPoints: calcLineRewardPoints(rewardPoints, item.quantity),
    };
  });
}

export async function buildUserRewardsSummary(userId) {
  const [user, settings] = await Promise.all([
    User.findById(userId).select('rewardPointsBalance name email').lean(),
    getRewardSettings(),
  ]);
  if (!user) return null;
  const balance = await getAvailableRewardPoints(userId);

  const orders = await Order.find({ userId: String(userId) })
    .sort({ createdAt: -1 })
    .lean();

  let totalEarned = 0;
  let totalPending = 0;
  let totalRedeemed = 0;

  const orderSummaries = [];
  for (const order of orders) {
    const items = await enrichOrderItemsWithRewardPoints(order.items);
    const orderPoints =
      order.rewardPointsEarned ?? calcItemsRewardPoints(items);
    const redeemed = order.rewardPointsRedeemed || 0;
    totalRedeemed += redeemed;

    if (order.rewardPointsCredited || order.status === 'delivered') {
      totalEarned += order.rewardPointsEarned ?? orderPoints;
    } else if (!['cancelled', 'failed'].includes(order.status)) {
      totalPending += orderPoints;
    }

    orderSummaries.push({
      _id: order._id,
      status: order.status,
      createdAt: order.createdAt,
      items,
      orderPoints,
      rewardPointsRedeemed: redeemed,
      rewardPointsDiscount: order.rewardPointsDiscount || 0,
      credited: Boolean(order.rewardPointsCredited),
    });
  }

  return {
    balance,
    balanceValueTk: pointsToTk(balance, settings.pointsPerTk),
    pointsPerTk: settings.pointsPerTk,
    totals: {
      earned: totalEarned,
      pending: totalPending,
      redeemed: totalRedeemed,
    },
    orders: orderSummaries,
  };
}
