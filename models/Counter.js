import mongoose from "mongoose";

// Atomic named sequence generator. One document per counter (e.g. "orderNo").
// Uses findByIdAndUpdate with $inc, which is atomic in MongoDB, so concurrent
// order placements can never receive the same number.
const CounterSchema = new mongoose.Schema({
  _id: { type: String },
  seq: { type: Number, default: 0 },
});

const Counter =
  mongoose.models.Counter || mongoose.model("Counter", CounterSchema);

// Returns the next sequential order number. Starts at 100000 so the value is
// always at least 6 digits (rendered as e.g. "pk100000"). First order → 100000.
export async function getNextOrderNo() {
  const doc = await Counter.findByIdAndUpdate(
    "orderNo",
    { $inc: { seq: 1 } },
    { returnDocument: 'after', upsert: true },
  );
  return 99999 + doc.seq; // seq 1 → 100000, seq 2 → 100001, …
}

// Safely catch the counter up to the highest existing orderNo in `orders`.
// Uses $max so seq can only move forward, never backward.
export async function syncOrderNoCounter(Order) {
  const latest = await Order.findOne({ orderNo: { $ne: null } })
    .sort({ orderNo: -1 })
    .select("orderNo")
    .lean();

  if (latest?.orderNo && latest.orderNo >= 100000) {
    await Counter.updateOne(
      { _id: "orderNo" },
      { $max: { seq: latest.orderNo - 99999 } },
      { upsert: true },
    );
  }
}

export default Counter;
