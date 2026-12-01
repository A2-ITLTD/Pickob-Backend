// FREE rule-based support chatbot — no paid LLM / API.
//
// Handles Bangla / English / Banglish by keyword matching. It can:
//   - answer trained Q&A (keyword overlap against the ChatbotQA knowledge base)
//   - search the live product DB (e.g. "6 antenna router")
//   - take an order via a step-by-step guided flow, validate BD phone + address,
//     place a confirmed COD order and email the customer.
//
// Conversation state is a small state-machine object stored on
// ChatConversation.botState (Mixed).

import Product from "../models/Product.js";
import ChatbotQA from "../models/ChatbotQA.js";
import Setting from "../models/Setting.js";
import ShippingSettings from "../models/ShippingSettings.js";
import { resolveAndQuote } from "../routes/orders.js";
import { placeChatbotOrder } from "./chatbotOrder.js";
import {
  isValidBdPhone,
  normalizeBdPhone,
  matchDistrict,
  findDistrictInText,
} from "./bdValidation.js";

const money = (n) => `${Math.round(Number(n) || 0)}৳`;
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Pick a random item — used to vary canned replies so the bot doesn't repeat
// the exact same wording every time and feels less robotic / more human.
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

// Shorten a marketing-heavy product title to its core name — drop everything
// after the first "|" separator (the "| Pop-Up Camera | Bluetooth Calling"
// tail) and cap the length — so chat product lists stay clean instead of each
// item wrapping across three or four lines.
function cleanTitle(t) {
  let s = String(t || "").split("|")[0].replace(/\s+/g, " ").trim();
  if (s.length > 46) s = s.slice(0, 45).trim() + "…";
  return s;
}

// Render a numbered product list — one product over two tidy lines (name, then
// an indented price) with a blank line between items, so it reads cleanly in a
// chat bubble. `items` is an array of { title, price }. `start` continues the
// numbering across "show more" pages (page 2 begins at 9, 10, …).
function listLines(items, start = 0) {
  return items
    .map((it, i) => `${start + i + 1}. ${cleanTitle(it.title)}\n    💵 ${money(it.price)}`)
    .join("\n\n");
}

// Small conversational openers we can sprinkle before a substantive reply, so
// two identical questions don't get two byte-identical answers.
const ACK = ["", "", "জি 🙂 ", "আচ্ছা, ", "অবশ্যই 🙂 ", "ঠিক আছে, "];

// Human-like phrasing pools. pick() one each time it's used.
const SAY = {
  greeting: [
    "আসসালামু আলাইকুম! 👋 কীভাবে সাহায্য করতে পারি? পণ্যের নাম লিখলে দাম ও অর্ডারের তথ্য জানিয়ে দিচ্ছি 🙂",
    "হ্যালো! 👋 স্বাগতম 🙂 কী খুঁজছেন? পণ্যের নাম লিখলেই দাম আর ডিটেইলস দিয়ে দিচ্ছি।",
    "আসসালামু আলাইকুম 🌸 বলুন কীভাবে হেল্প করতে পারি — যেকোনো পণ্যের নাম লিখুন, বাকিটা আমি দেখছি 🙂",
    "হাই! 👋 আমি আছি আপনার পাশে 🙂 কোন পণ্যটা নিয়ে জানতে চান?",
  ],
  thanks: [
    "আপনাকেও অসংখ্য ধন্যবাদ 🙏 আরও কিছু দরকার হলে নির্দ্বিধায় বলুন 🙂",
    "স্বাগতম 🙂 আরও কিছু লাগলে আমি তো আছিই 🙏",
    "খুশি হলাম সাহায্য করতে পেরে 🥰 আরও কিছু জানতে চাইলে বলুন।",
    "ধন্যবাদ আপনাকেও 🙏 যেকোনো দরকারে আবার নক করবেন 🙂",
  ],
  cancel: [
    "ঠিক আছে, বাতিল করে দিলাম ❌। অন্য কিছু দরকার হলে বলুন 🙂",
    "আচ্ছা, বাদ দিলাম 🙂 আবার যখন লাগবে, বলবেন।",
    "কোনো সমস্যা নেই — বাতিল করলাম ✅ অন্য কিছু খুঁজলে সাহায্য করছি 🙂",
  ],
  notUnderstood: [
    "ঠিক বুঝতে পারিনি 🙈",
    "একটু বুঝতে পারলাম না 🙈",
    "দুঃখিত, ঠিক ধরতে পারলাম না 🙈",
  ],
  agent: [
    "ঠিক আছে 🙂 আমাদের একজন টিম মেম্বারকে জানিয়ে দিচ্ছি — একটু পরেই এখানে রিপ্লাই পাবেন।",
    "অবশ্যই 🙂 আমি আমাদের একজনকে বলে দিচ্ছি, একটু অপেক্ষা করুন — শীঘ্রই এখানে উত্তর পাবেন।",
    "জি, ধরিয়ে দিচ্ছি 🙂 আমাদের টিমের একজন একটু পরেই আপনাকে এখানে রিপ্লাই দেবেন।",
  ],
  handoff: [
    "ধন্যবাদ! 🙏 আপনার প্রশ্নটা আমাদের একজন টিম মেম্বারকে দিয়ে দিচ্ছি — শীঘ্রই এখানে রিপ্লাই পাবেন।",
    "এই ব্যাপারটা আমাদের টিমের একজন ভালো বলতে পারবেন 🙂 জানিয়ে দিচ্ছি, একটু পরেই রিপ্লাই পাবেন।",
    "একটু দাঁড়ান 🙂 আপনার প্রশ্নটা আমাদের একজনকে দিয়ে দিলাম — শীঘ্রই এখানে উত্তর আসছে।",
  ],
  // Asked when a customer says "I want to see products" WITHOUT naming one —
  // we ask which product they want instead of dumping the whole catalog.
  askProduct: [
    "অবশ্যই 🙂 কোন পণ্যটি দেখতে চান? পণ্যের নাম লিখুন — যেমন ঘড়ি, ইয়ারফোন, রাউটার…",
    "জি 🙂 কোন পণ্যটা খুঁজছেন? নামটা লিখুন, সাথে সাথে দেখিয়ে দিচ্ছি 🙂",
    "আচ্ছা 🙂 কী ধরনের পণ্য দেখতে চান? পণ্যের নাম বা ধরনটা লিখুন (যেমন: হেডফোন, চার্জার, স্মার্ট ওয়াচ…)।",
    "নিশ্চয়ই 🙂 বলুন তো কোন পণ্যটা দেখতে চান — নামটা লিখলেই লিস্ট দিয়ে দিচ্ছি।",
  ],
};

// Canonical (post-stem) tokens that make up a bare "show me products" phrase.
// When a browse message contains ONLY these, we ask which product; a real
// product word beyond them (e.g. "router") skips the question and searches.
const BROWSE_WORDS = new Set([
  "product", "products", "item", "items", "list", "catalog", "browse",
  "sob", "all", "kichu", "available", "stock", "gula", "gulo", "guli",
  "dekhte", "dekhbo", "dekhabo", "dekhi", "dekhben", "dekhao", "dekhan", "dekha",
  "koto", "paoa", "jay",
  // Bangla-script equivalents (post-stem forms of the browse phrases)
  "দেখব", "দেখবো", "দেখতে", "দেখাও", "দেখান", "দেখি", "সব", "তালিকা",
  "গুলো", "গুলি", "গুলা", "কিছু",
]);

// Convert Bangla numerals (০-৯) to ASCII so "৩ টা" parses like "3 ta".
const BN_DIGITS = { "০": "0", "১": "1", "২": "2", "৩": "3", "৪": "4", "৫": "5", "৬": "6", "৭": "7", "৮": "8", "৯": "9" };
const toAsciiDigits = (t) => String(t || "").replace(/[০-৯]/g, (d) => BN_DIGITS[d]);

// ── text helpers ─────────────────────────────────────────────────────────────
function normalize(t) {
  return String(t || "")
    .toLowerCase()
    // keep letters, numbers, AND combining marks (\p{M}) — Bangla vowel signs
    // (matras) are marks; stripping them shatters words like "ডেলিভারি".
    .replace(/[^\p{L}\p{N}\p{M}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const STOP = new Set([
  "ami","amar","amader","tumi","apni","apnar","eta","ota","ei","oi","ki","ke",
  "kon","kore","korbo","hobe","hoy","ache","chai","jonno","diye","theke","ar",
  "o","na","ta","gulo","vai","bhai","please","plz","the","a","an","is","are",
  "do","does","how","what","when","where","can","i","my","me","you","your","to",
  "of","for","and","or","koto","dam",
  // filler/verb words that carry no product-matching signal (Banglish)
  "lagbe","lagbe","laagbe","dorkar","darkar","nibo","nibe","proyojon","lage","chaii",
  // common Bangla filler/verb words that carry no matching signal
  "আছে","করা","যাবে","যায়","পারব","পারবো","দেন","চাই","হবে","কি","কী","করতে",
  "কোন","একটা","আমার","আমি","এটা","কত","কতো","হয়","পাব","পাবো","নিব","নিবো",
]);

// Bangla → canonical Banglish, so a query in any script maps to the same
// tokens (e.g. "ডেলিভারি"/"delivery" both become "delivery"). This is what lets
// pure-Bangla, Banglish, and English questions all match the same trained Q&A.
const SYN = {
  "ডেলিভারি": "delivery", "ডেলিভারী": "delivery",
  "চার্জ": "charge", "খরচ": "charge",
  "টাকা": "taka", "মূল্য": "price", "দাম": "price",
  "দিন": "din", "সময়": "time", "কবে": "kobe", "কতদিন": "din",
  "ওয়ারেন্টি": "warranty", "গ্যারান্টি": "warranty",
  "অর্ডার": "order", "কিনব": "kinbo", "কিনতে": "kinte", "কিনবো": "kinbo",
  "রিটার্ন": "return", "ফেরত": "return", "রিফান্ড": "refund",
  "এক্সচেঞ্জ": "exchange", "পরিবর্তন": "exchange", "বদল": "exchange",
  "ক্যান্সেল": "cancel", "বাতিল": "cancel",
  "পেমেন্ট": "payment", "অগ্রিম": "advance", "আগাম": "advance",
  "নাম্বার": "number", "নম্বর": "number", "ফোন": "phone", "যোগাযোগ": "contact",
  "স্টক": "stock", "ডিসকাউন্ট": "discount", "কুপন": "coupon", "অফার": "offer",
  "অরিজিনাল": "original", "আসল": "original", "নকল": "fake",
  "নষ্ট": "nosto", "ভাঙা": "damaged", "ড্যামেজ": "damaged",
  "পাইকারি": "wholesale", "বাল্ক": "bulk",
  "খোলা": "open", "বন্ধ": "bondho",
  "এলাকা": "area", "জেলা": "district", "থানা": "thana", "ঠিকানা": "address",
  "বাংলাদেশ": "bangladesh", "কিভাবে": "kivabe", "কীভাবে": "kivabe",
  "পণ্য": "product", "প্রোডাক্ট": "product", "ট্র্যাক": "track",
  "কত": "koto",
  // service / support vocabulary customers commonly type in Bangla
  "বিকাশ": "bkash", "নগদ": "nagad", "রকেট": "rocket",
  "কিস্তি": "installment", "ইএমআই": "emi",
  "দোকান": "shop", "শপ": "shop", "লোকেশন": "location",
  "রিভিউ": "review", "কোয়ালিটি": "quality", "মান": "quality",
  "সাইজ": "size", "কালার": "color", "রঙ": "color", "মডেল": "model",
  "ছবি": "image", "স্পেসিফিকেশন": "specification", "ফিচার": "feature",
  "ফ্রি": "free", "গিফট": "gift", "উপহার": "gift",
  "কনফার্ম": "confirm", "কমাবেন": "komano", "কমানো": "komano",
  // common product terms → English, so Bangla product searches hit the
  // (mostly English) product titles.
  "ঘড়ি": "watch", "হেডফোন": "headphone", "ইয়ারফোন": "earphone",
  "ইয়ারবাড": "earbud", "চার্জার": "charger", "স্পিকার": "speaker",
  "ফ্যান": "fan", "ব্যাটারি": "battery", "রাউটার": "router", "মাউস": "mouse",
  "কিবোর্ড": "keyboard", "নেকব্যান্ড": "neckband", "পাওয়ার": "power",
  "মোবাইল": "mobile", "ল্যাপটপ": "laptop", "টিভি": "tv", "কভার": "cover",
  "কেবল": "cable", "ক্যাবল": "cable", "ট্রিমার": "trimmer", "লাইট": "light",
  "গ্যাজেট": "gadget", "স্মার্ট": "smart",

  // ── Banglish spelling variants & common misspellings → canonical token ──
  // Customers type the same word a dozen ways in Latin script ("delivary",
  // "delibhari", "charj", "warenty"). Folding them here means QA-matching and
  // product search treat them all the same as the clean English token — this is
  // what makes the bot forgiving of real-world Banglish typing.
  "delivary": "delivery", "delibhari": "delivery", "delibary": "delivery",
  "delibery": "delivery", "dilivary": "delivery", "dilibhari": "delivery",
  "deliveri": "delivery", "delevery": "delivery",
  "charj": "charge", "charz": "charge", "khoroch": "charge", "khorch": "charge",
  "warenty": "warranty", "warrenty": "warranty", "warent": "warranty",
  "warenti": "warranty", "garanti": "warranty", "gyaranti": "warranty",
  "gyarantee": "warranty", "warrentee": "warranty", "waranty": "warranty",
  "daam": "price", "dam": "price", "mullo": "price", "mulyo": "price",
  "damkoto": "price", "rate": "price",
  "ordar": "order", "ordr": "order", "oder": "order", "ordear": "order",
  "ferot": "return", "ferat": "return", "fert": "return",
  "rifund": "refund", "refnd": "refund",
  "exchenge": "exchange", "exchang": "exchange", "ekschenj": "exchange",
  "poyment": "payment", "peyment": "payment", "payemnt": "payment",
  "bikash": "bkash", "bekash": "bkash", "bkas": "bkash",
  "nagod": "nagad", "nogod": "nagad",
  "roket": "rocket",
  "nombor": "number", "nombr": "number", "nmbr": "number",
  "stok": "stock", "stoke": "stock",
  "discount": "discount", "discunt": "discount", "chhar": "discount",
  "chhaar": "discount", "kome": "komano", "komabe": "komano", "komben": "komano",
  "asol": "original", "oiginal": "original", "originl": "original",
  "kualiti": "quality", "koaliti": "quality",
  "kalar": "color", "colour": "color", "rong": "color",
  "chobi": "image", "picture": "image", "pic": "image",
  "spec": "specification", "specs": "specification", "specification": "specification",
  "fitcher": "feature", "features": "feature",
  "gift": "gift", "upohar": "gift", "free": "free", "fri": "free",
  "kobe": "kobe", "koydin": "din", "kotodin": "din", "kotdin": "din",
  "installment": "installment", "kisti": "installment", "emi": "emi",
  "sthan": "location", "location": "location", "thikana": "address",
  "review": "review", "rivew": "review", "man": "quality",
  // product-name Banglish variants → English product-title words
  "ghori": "watch", "watch": "watch",
  "hedphone": "headphone", "headfone": "headphone", "hedfone": "headphone",
  "iarfon": "earphone", "earfone": "earphone",
  "iarbud": "earbud", "earbuds": "earbud",
  "charjar": "charger", "charzar": "charger",
  "spiker": "speaker", "fan": "fan", "faan": "fan",
  "batteri": "battery", "betari": "battery",
  "rauter": "router", "wifi": "router", "wai-fi": "router",
  "maus": "mouse", "kiboard": "keyboard", "keybord": "keyboard",
  "nekband": "neckband", "nekbband": "neckband", "neckbend": "neckband",
  "mobail": "mobile", "phone": "phone", "fon": "phone",
  "laptp": "laptop", "kebol": "cable", "keble": "cable",
  "trimar": "trimmer", "trimmar": "trimmer", "traimar": "trimmer",
  "lait": "light", "gejet": "gadget", "gadjet": "gadget",
};

// Bangla attaches case/number suffixes to nouns (বাংলাদেশ+ে, চার্জ+ে). Strip a
// common trailing suffix when it exposes a known synonym, so "বাংলাদেশে" maps
// to the same token as "বাংলাদেশ". Longest suffixes first.
const BN_SUFFIXES = ["গুলো", "গুলি", "টার", "য়ে", "ের", "তে", "এর", "কে", "টা", "টি", "য়", "র", "ে"];
function stem(w) {
  if (SYN[w]) return SYN[w];
  for (const suf of BN_SUFFIXES) {
    if (w.length > suf.length + 1 && w.endsWith(suf)) {
      const base = w.slice(0, -suf.length);
      if (SYN[base]) return SYN[base];
    }
  }
  return w;
}

function keywords(t) {
  return normalize(t)
    .split(/\s+/)
    .map(stem)
    .filter((w) => w.length > 1 && !STOP.has(w));
}

function has(text, list) {
  const n = normalize(text);
  return list.some((k) => n.includes(k));
}

// Like has(), but single-word triggers must match a WHOLE word (multi-word
// phrases still match as a substring). Used for pagination yes/no, where a
// loose substring on short tokens like "ha"/"no" would wrongly fire on product
// names ("charger" contains "ha", "nokia" contains "no").
function saysAny(text, list) {
  const n = normalize(text);
  const words = new Set(n.split(/\s+/));
  return list.some((k) => (k.includes(" ") ? n.includes(k) : words.has(k)));
}

// intent keyword sets (Banglish + Bangla + English)
//
// NOTE: has() matches these against the RAW normalized text (no SYN/stem), so
// every Bangla phrasing a customer might actually type has to be listed here in
// Bangla too — not just its Banglish form. Avoid bare short Bangla tokens that
// occur inside unrelated words (e.g. "থাক" is inside "থাকি"), or they cause
// false positives during the order flow where cancel/yes are checked.
const KW = {
  greeting: [
    "hi","hello","hey","assalam","salam","hallo","nomoskar","kemon achen",
    "how are you","good morning","good evening","good afternoon",
    "আসসালাম","আসসালামু","হ্যালো","হাই","নমস্কার","আদাব","সালাম",
    "কেমন আছেন","কেমন আছো","শুভ সকাল","শুভ দুপুর","শুভ বিকাল","শুভ সন্ধ্যা",
  ],
  thanks: [
    "thanks","thank you","thank u","thanku","thnx","tnx","tqsm","ty",
    "dhonnobad","onek dhonnobad","dhonnobaad","shukriya","thx",
    "ধন্যবাদ","অসংখ্য ধন্যবাদ","শুকরিয়া","থ্যাংকস","থ্যাংক ইউ",
  ],
  agent: [
    "agent","human","real person","real manush","manush er sathe","representative",
    "live agent","support agent","customer care agent","agent er sathe","manusher sathe",
    "real human","talk to human","customer care","customer support","কথা বলবো",
    "কথা বলতে চাই","প্রতিনিধি","এজেন্ট","মানুষের সাথে","একজন মানুষ","লাইভ এজেন্ট",
    "কাস্টমার কেয়ার","কাস্টমার সাপোর্ট","টিম মেম্বার",
  ],
  browse: [
    "products dekhte","product dekhte","products dekhbo","product dekhbo","ki ki product",
    "product list","products list","sob product","all products","all product","catalog",
    "ki ki ache","ki ki paoa jay","product gula","koto product","browse",
    "পণ্য দেখব","পণ্য দেখতে","প্রোডাক্ট দেখব","প্রোডাক্ট দেখতে","কি কি আছে","কী কী আছে",
    "কি কি পণ্য","কি কি পাওয়া যায়","সব পণ্য","সব প্রোডাক্ট","পণ্যের তালিকা","প্রোডাক্ট গুলো",
  ],
  order: [
    "order","kinbo","kinte","kena","kinte chai","nibo","nite chai","buy","purchase","kimbo",
    "কিনব","কিনবো","কিনতে","কিনতে চাই","কেনা","অর্ডার","অর্ডার করব","অর্ডার দিব",
    "অর্ডার করতে চাই","নিব","নিবো","নিতে চাই",
  ],
  cancel: [
    "cancel","batil","na thak","na lagbe","cancel koro","bad dao","stop","lagbe na","dorkar nei",
    "বাতিল","না থাক","লাগবে না","দরকার নেই","দরকার নাই","বাদ দেন","বাদ দাও","বন্ধ করেন",
  ],
  // NOTE: yes/no now live in the shared YES / NO sets (see isYes / isNo).
  track: [
    "track","order koi","order kothay","parcel koi","track order","koi amar order",
    "order kobe","kobe asbe","asche na","order status","order ta kobe","order asche",
    "delivery kobe","kobe pabo order",
    "আসবে না","কবে আসবে","অর্ডার কই","অর্ডার কোথায়","আমার অর্ডার কোথায়","পার্সেল কোথায়",
    "কবে পাবো","কবে পাব","ডেলিভারি কবে","অর্ডার স্ট্যাটাস","অর্ডারটা কবে","ট্র্যাক",
  ],
};

// ── small talk (free, no LLM) ────────────────────────────────────────────────
// Conversational / meta messages that aren't product or order requests
// ("who are you", "how are you", "what can you do", compliments…). Answering
// these instead of dead-ending to a human is what makes the bot feel like it
// "understands anything". Each entry: keyword triggers (Bangla + Banglish +
// English) → one of several friendly replies. {store} is filled with the shop name.
const SMALLTALK = [
  {
    k: ["tumi ke","apni ke","tomar naam","tomar nam","tor naam","who are you","your name","naam ki",
        "তুমি কে","আপনি কে","কে তুমি","কে আপনি","তোমার নাম","আপনার নাম","নাম কি","নাম কী"],
    a: [
      "আমি {store}-এর সাপোর্ট অ্যাসিস্ট্যান্ট 🤖 পণ্য খুঁজে দেওয়া, দাম বলা আর অর্ডার নিতে পারি 🙂 বলুন কী দরকার।",
      "আমি {store}-এর হেল্প অ্যাসিস্ট্যান্ট 🙂 পণ্যের নাম বা যেকোনো প্রশ্ন লিখুন — সাহায্য করছি।",
    ],
  },
  {
    k: ["kemon acho","kemon acho","kemon achen","how are you","ki khobor","ki obostha",
        "কেমন আছো","কেমন আছেন","কি খবর","কী খবর","কি অবস্থা"],
    a: [
      "আলহামদুলিল্লাহ, ভালো আছি 🙂 আপনি কেমন আছেন? বলুন কীভাবে সাহায্য করতে পারি 🌸",
      "ভালো আছি, ধন্যবাদ 🙂 আপনি কেমন আছেন? কোন পণ্য নিয়ে জানতে চান?",
    ],
  },
  {
    k: ["tumi ki bot","are you a bot","bot naki","robot","manush naki","tumi ki manush",
        "তুমি কি বট","বট নাকি","তুমি কি রোবট","মানুষ নাকি","তুমি কি মানুষ"],
    a: [
      "আমি একটা সাপোর্ট বট 🤖 তবে চেষ্টা করি মানুষের মতোই হেল্প করতে 🙂 দরকারে আমাদের টিমের একজনকেও ডেকে দিতে পারি।",
    ],
  },
  {
    k: ["ki korte paro","ki koro","what can you do","tumi ki koro","kivabe help","how can you help",
        "তুমি কি করতে পারো","কি কি করতে পারো","কিভাবে সাহায্য","কীভাবে সাহায্য"],
    a: [
      "আমি পারি 👇\n• পণ্য খুঁজে দাম বলতে\n• অর্ডার নিতে (ক্যাশ অন ডেলিভারি)\n• ডেলিভারি / পেমেন্ট / ওয়ারেন্টি প্রশ্নের উত্তর দিতে\n\nশুধু পণ্যের নাম বা প্রশ্ন লিখুন 🙂",
    ],
  },
  {
    k: ["bhalobasi","valobasi","love you","luv u","tomake valo","cute","sundor","best bot",
        "ভালোবাসি","লাভ ইউ","তোমাকে ভালো","কিউট","সুন্দর"],
    a: [
      "আপনিও অনেক ভালো 🥰 ধন্যবাদ! বলুন কীভাবে সাহায্য করতে পারি 🙂",
    ],
  },
  {
    k: ["joke","koutuk","funny","hasao","হাসাও","কৌতুক","মজা"],
    a: [
      "হাহা 😄 কৌতুকের চেয়ে ভালো ডিল দিতে পারি — কোন পণ্যটা খুঁজছেন বলুন তো 🙂",
    ],
  },
  {
    k: ["sorry","dukkhito","maf koro","স্যরি","সরি","দুঃখিত","মাফ কর"],
    a: [
      "আরে না, ঠিক আছে 🙂 বলুন কীভাবে সাহায্য করতে পারি।",
    ],
  },
  {
    // "how do I order?" — the single most common process question, in all 3 scripts.
    k: ["kivabe order korbo","kmne order korbo","order kmne","how to order","how do i order",
        "order kivabe","order kibhabe dibo","order kbe korbo","kivabe kinbo","kibhabe kinbo",
        "কিভাবে অর্ডার","কীভাবে অর্ডার","কেমনে অর্ডার","কিভাবে কিনব","কীভাবে কিনব","অর্ডার কিভাবে"],
    a: [
      'খুব সহজ 🙂 শুধু পণ্যের নামটা এখানে লিখুন — আমি দাম দেখিয়ে "অর্ডার" নেওয়া শুরু করব। এরপর নাম, নাম্বার আর ঠিকানা দিলেই ক্যাশ অন ডেলিভারিতে অর্ডার কনফার্ম 🥰',
    ],
  },
  {
    // cash-on-delivery availability — asked constantly before ordering.
    k: ["cash on delivery","cod ache","cod hobe","hate peye taka","product hate peye","hate pa oyar por",
        "advance lagbe","agdam lagbe","cash on","ক্যাশ অন ডেলিভারি","হাতে পেয়ে টাকা","পণ্য হাতে পেয়ে",
        "অগ্রিম লাগবে","আগাম লাগবে","টাকা আগে"],
    a: [
      "জি, ক্যাশ অন ডেলিভারি আছে ✅ পণ্য হাতে পেয়ে টাকা দিতে পারবেন 🙂 (কিছু ক্ষেত্রে সামান্য অগ্রিম লাগতে পারে — পণ্যের নাম লিখুন, বিস্তারিত জানিয়ে দিচ্ছি।)",
    ],
  },
  {
    // price haggling / "is the price fixed?" — very common in BD.
    k: ["dam koto komabe","dam komano jabe","kom hobe na","dordam","fixed price","dam fixed","last koto",
        "একটু কমান","দাম কমানো যাবে","দাম কি ফিক্সড","দরদাম","লাস্ট কত","কম হবে না"],
    a: [
      "দামটা প্রায় ফিক্সড রাখি 🙂 তবে অফার/ডিসকাউন্ট চললে সেটা এমনিতেই দামে বসানো থাকে। কোন পণ্যটা নিয়ে বলছেন? — দেখে বেস্ট প্রাইসটা জানিয়ে দিচ্ছি।",
    ],
  },
];

// Try to answer a conversational / meta message. Returns a reply string or null.
async function smallTalk(text) {
  for (const item of SMALLTALK) {
    if (has(text, item.k)) {
      const info = await storeInfo();
      return pick(item.a).replace(/\{store\}/g, info.name);
    }
  }
  return null;
}

// ── product search (DB, free) ────────────────────────────────────────────────
// Relevance is scored in JS rather than trusting Mongo's textScore, because the
// text index also covers `description` with equal weight — so a product that
// merely *mentions* the term (a charging station whose description says "charges
// your earbuds") could outrank a real match. Here a hit in the TITLE or TAGS
// dominates; a description-only mention is treated as a weak fallback and is
// dropped entirely whenever any real title/tag match exists. So "earbud" returns
// earbuds, not accessories that happen to mention earbuds.
async function searchProducts(query, max = 6) {
  const base = { status: "published", deletedAt: null };
  const words = keywords(query).slice(0, 6);

  // Build a broad candidate pool from BOTH the text index and a regex OR, so we
  // don't miss anything; the scoring below decides the final order.
  const pool = new Map(); // _id → product
  try {
    const textHits = await Product.find(
      { ...base, $text: { $search: query } },
      { score: { $meta: "textScore" } },
    )
      .sort({ score: { $meta: "textScore" } })
      .limit(max * 4)
      .lean();
    for (const p of textHits) pool.set(p._id.toString(), p);
  } catch {}

  if (words.length) {
    const rx = words.map((w) => new RegExp(escapeRegex(w), "i"));
    const or = [];
    for (const r of rx)
      or.push({ title: r }, { description: r }, { tags: r }, { department: r }, { category: r });
    const more = await Product.find({ ...base, $or: or }).limit(max * 4).lean();
    for (const p of more) pool.set(p._id.toString(), p);
  }

  const candidates = [...pool.values()];
  if (!words.length || candidates.length <= 1) return candidates.slice(0, max);

  // Per-product relevance: title ≫ tags ≫ department/category ≫ description.
  const scored = candidates.map((p) => {
    const title = normalize(p.title || "");
    const tags = normalize((p.tags || []).join(" "));
    const meta = normalize(`${p.department || ""} ${p.category || ""}`);
    const desc = normalize(p.description || "");
    let strong = 0; // title/tags/meta score — a "real" match
    let weak = 0; // description-only score
    for (const w of words) {
      if (title.includes(w)) strong += 10;
      else if (tags.includes(w)) strong += 6;
      else if (meta.includes(w)) strong += 4;
      else if (desc.includes(w)) weak += 1;
    }
    return { p, strong, weak };
  });

  // Prefer products that match in title/tags/meta; only fall back to
  // description-only mentions when nothing stronger exists.
  const strongHits = scored
    .filter((s) => s.strong > 0)
    .sort((a, b) => b.strong - a.strong || b.weak - a.weak);
  const pickFrom = strongHits.length
    ? strongHits
    : scored.filter((s) => s.weak > 0).sort((a, b) => b.weak - a.weak);

  return pickFrom.slice(0, max).map((s) => s.p);
}

function priceOf(p) {
  return p.flashSale && p.flashSalePrice ? p.flashSalePrice : p.price;
}

// ── product-list pager ("show more") ─────────────────────────────────────────
// We show products a page at a time and ask "want to see more?" instead of
// dumping everything. The choose_product state carries a `page` descriptor so
// "yes" can fetch the next batch.
const PAGE = 8;

// Every "yes" / "no" a customer might type — English + Banglish + Bangla — so
// confirmations and the "show more?" prompt accept them all. Matched with
// saysAny() (whole word for single tokens), so short forms like "ha"/"na"/"ok"
// don't falsely fire inside product names ("charger" contains "ha").
const YES = [
  // English
  "yes","yeah","yep","yup","ya","yah","y","ok","okay","okey","okk","okey","k","kk",
  "sure","fine","alright","ryt","right","correct","confirm","confirmed","done","agree",
  "agreed","accept","proceed","yess","yesss",
  // Banglish
  "haa","ha","hae","hn","hnn","haan","achha","accha","acha","asha","thik","thike","thik ache",
  "thikache","thikase","thk","hmm","hm","hu","hum","obossoi","obosshoi","jani","ji","jee","jii",
  "nibo","nebo","korbo","dibo","hobe","hoi","raji",
  // Bangla
  "হ্যাঁ","হ্যা","হাঁ","হা","হুম","হম","জি","জ্বি","জ্বী","জী","আচ্ছা","ঠিক","ঠিক আছে","ঠিকাছে",
  "অবশ্যই","ওকে","কনফার্ম","করব","করবো","নিব","নিবো","নেব","নেবো","রাজি","হবে",
  // "show more" style affirmatives (used by the pager)
  "aro","aro dekhao","aro dekhabo","aro dekhte chai","more","show more","dekhao","dekhan","next",
  "আরও","আরো","আরও দেখান","আরও দেখতে চাই","আরও দেখাও","দেখাও","দেখান",
];
const NO = [
  // English
  "no","nope","nah","naw","never","dont","not","nvm","nope","noo","nooo",
  // Banglish
  "na","naa","naah","nahh","nai","nei","thak","lagbe na","dorkar nei","dorkar nai","na thak",
  "hobe na","bad dao","baad","byas","bas","enough","ar na","ar lagbe na","ar dorkar nei",
  // Bangla
  "না","নাা","নাহ","নাহহ","নাই","নেই","থাক","লাগবে না","দরকার নেই","দরকার নাই","হবে না",
  "আর না","আর লাগবে না","ব্যাস","যথেষ্ট","বাদ",
];

// Whole-word yes / no detection reused everywhere (confirm steps + pager).
const isYes = (text) => saysAny(text, YES);
const isNo = (text) => saysAny(text, NO);

// Fetch one page of products for a pager descriptor.
//   page = { mode: "search"|"brand"|"browse", query?, brand?, offset? }
// Returns { items, hasMore }. Fetches PAGE+1 to know if a next page exists.
async function fetchPage(page) {
  const base = { status: "published", deletedAt: null };
  const offset = page.offset || 0;
  if (page.mode === "brand") {
    const rows = await Product.find({ ...base, department: page.brand })
      .sort({ createdAt: -1 }).skip(offset).limit(PAGE + 1).lean();
    return { items: rows.slice(0, PAGE), hasMore: rows.length > PAGE };
  }
  if (page.mode === "browse") {
    const rows = await Product.find(base)
      .sort({ createdAt: -1 }).skip(offset).limit(PAGE + 1).lean();
    return { items: rows.slice(0, PAGE), hasMore: rows.length > PAGE };
  }
  // search: re-run the relevance search big enough to cover this page + 1.
  const all = await searchProducts(page.query, offset + PAGE + 1);
  return { items: all.slice(offset, offset + PAGE), hasMore: all.length > offset + PAGE };
}

// Build a choose_product response: renders the freshly-fetched batch (numbered
// continuing from what's already shown), remembers the pager + all candidates
// so far, and — when more exist — asks whether to show more.
function buildListing({ intro = "", prevCandidates = [], newItems, page, hasMore }) {
  const start = prevCandidates.length;
  const batch = newItems.map((p) => ({
    productId: p._id.toString(),
    title: p.title,
    price: priceOf(p),
  }));
  const candidates = [...prevCandidates, ...batch];
  const lines = listLines(batch, start);
  const tail = hasMore
    ? `\n\nআরও পণ্য আছে — আপনি কি আরও দেখতে চান? "হ্যাঁ" / "না" লিখুন 🙂\n(অথবা নাম্বার লিখে পছন্দেরটা নিন, কিংবা অন্য নাম লিখুন)`
    : `\n\nকোনটা নেবেন? নাম্বার লিখুন (1, 2…) অথবা নাম লিখুন।`;
  return {
    reply: `${intro ? intro + "\n\n" : ""}${lines}${tail}`,
    state: {
      step: "choose_product",
      candidates,
      page: { ...page, offset: candidates.length },
      hasMore,
    },
  };
}

// ── brand listing (department = brand, e.g. asus / ryans / cosrx) ─────────────
// Filler words that may accompany a bare brand query ("asus er product",
// "samsung gula dekhbo") but shouldn't stop it counting as a pure brand query.
const BRAND_FILLER = new Set([
  "product", "products", "item", "items", "brand", "er", "gula", "gulo", "guli",
  "show", "list", "dekhbo", "dekhabo", "dekhate", "dekhi", "dekhben", "dekhte",
  "sob", "all", "kichu", "available", "stock",
]);

// Cache the distinct brand list (5 min) — avoids a DB scan on every message.
let _brandCache = { at: 0, list: [] };
async function getBrands() {
  const now = Date.now();
  if (_brandCache.list.length && now - _brandCache.at < 5 * 60 * 1000) return _brandCache.list;
  const depts = await Product.distinct("department", {
    status: "published",
    deletedAt: null,
    department: { $nin: [null, ""] },
  }).catch(() => []);
  _brandCache = { at: now, list: depts };
  return depts;
}

// Return the brand (department value) when the query is essentially JUST a
// brand name (+ filler) — so "asus" / "asus products" lists the whole brand,
// but "asus router" still goes to normal search.
async function matchBrandQuery(text) {
  const kws = keywords(text);
  if (!kws.length) return null;
  const nText = normalize(text);
  const brands = await getBrands();
  for (const d of brands) {
    const dn = normalize(d);
    if (!dn || dn.length < 2) continue;
    const dWords = dn.split(/\s+/);
    const mentioned = nText.includes(dn) || dWords.every((w) => kws.includes(w));
    if (!mentioned) continue;
    const leftover = kws.filter((w) => !dWords.includes(w) && !BRAND_FILLER.has(w));
    if (leftover.length === 0) return d;
  }
  return null;
}

// List a brand's products with the total count (first page + "show more").
async function brandListing(brand) {
  const filter = { status: "published", deletedAt: null, department: brand };
  const total = await Product.countDocuments(filter);
  if (!total) return null;
  const label = brand.charAt(0).toUpperCase() + brand.slice(1);
  const { items, hasMore } = await fetchPage({ mode: "brand", brand, offset: 0 });
  return buildListing({
    intro: `${label} ব্র্যান্ডে মোট ${total} টি পণ্য আছে 👇`,
    newItems: items,
    page: { mode: "brand", brand },
    hasMore,
  });
}

// ── Q&A keyword matcher (free) ───────────────────────────────────────────────
async function matchQA(text) {
  const qas = await ChatbotQA.find({ enabled: true })
    .sort({ order: 1, createdAt: 1 })
    .limit(300)
    .lean();
  const msg = new Set(keywords(text));
  if (!msg.size) return null;

  // Weighted scoring: a match on a curated TAG is a strong intent signal
  // (weight 2), a match on a question word is weaker (weight 1). Accept the
  // best QA scoring >= 2 — so a single tag hit (e.g. "warranty", "number")
  // is enough, while an incidental question-word overlap alone is not.
  let best = null;
  let bestScore = 0;
  for (const q of qas) {
    const tagWords = new Set(keywords((q.tags || []).join(" ")));
    const qWords = new Set(keywords(q.question));
    let score = 0;
    for (const w of msg) {
      if (tagWords.has(w)) score += 2;
      else if (qWords.has(w)) score += 1;
    }
    if (score >= 2 && score > bestScore) {
      bestScore = score;
      best = q;
    }
  }
  return best ? best.answer : null;
}

async function storeInfo() {
  const s = await Setting.findOne().lean().catch(() => null);
  return {
    name: s?.storeName || process.env.STORE_NAME || "Pickob",
    phone: s?.supportInfo?.phone || process.env.STORE_PHONE || "",
    site: process.env.FRONTEND_ORIGIN || "http://localhost:3000",
  };
}

// ── order-flow prompts ───────────────────────────────────────────────────────
const ASK = {
  qty: "কয়টা নেবেন? (যেমন: 1, 2)",
  name: "আপনার পুরো নামটা লিখুন 🙂",
  email: "আপনার ইমেইল অ্যাড্রেসটা দিন (অর্ডার কনফার্মেশন এখানে পাঠাবো)।",
  phone: "আপনার মোবাইল নাম্বার দিন (বাংলাদেশি, যেমন 01*********)।",
  city: "আপনার জেলা/শহরের নাম লিখুন (যেমন: ঢাকা / Dhaka, চট্টগ্রাম / Chattogram)।",
  zone: "থানা/উপজেলার নাম লিখুন।",
  address: "সম্পূর্ণ ডেলিভারি ঠিকানা দিন (বাসা/রোড/গ্রাম, এলাকা)।",
};

// A support question the customer may ask in the MIDDLE of the order flow
// (delivery charge, discount, warranty, track…). If we can answer it, we do —
// and the caller re-asks the current step so the order isn't abandoned.
// Returns null when it's not a question we recognise (then it's normal input).
async function sideAnswer(text) {
  if (has(text, KW.track)) {
    const info = await storeInfo();
    return `অর্ডার ট্র্যাক করতে এখানে যান 👉 ${info.site}/track-order`;
  }
  return await matchQA(text);
}

// The prompt to repeat after answering a mid-flow side question, so the
// customer knows exactly what the bot is still waiting for.
function reAsk(step, s) {
  if (ASK[step]) return ASK[step];
  if (step === "details") return DETAILS_REASK;
  if (step === "confirm_single")
    return `অর্ডার করতে চাইলে "হ্যাঁ" লিখুন ✅ (বাতিল করতে "cancel")।`;
  if (step === "confirm")
    return `কনফার্ম করতে "হ্যাঁ" লিখুন, অথবা বাতিল করতে "cancel"।`;
  if (step === "choose_product" && Array.isArray(s.candidates)) {
    const list = listLines(s.candidates);
    return `${list}\n\nকোনটা নেবেন? নাম্বার লিখুন (1, 2…) অথবা নাম লিখুন।`;
  }
  return "";
}

// Treat `text` as a fresh query: greeting, product search, or order intent.
// Returns a response object (with a RESET/next state) when it recognises one of
// those — or null when nothing matched. This is what lets a customer break out
// of a stuck step just by typing a new product name (e.g. "neckband").
async function productIntent(text) {
  if (has(text, KW.greeting) && keywords(text).length <= 3) {
    return { reply: pick(SAY.greeting), state: {} };
  }

  // "products dekhte chai" / "ki ki ache" — DON'T dump the whole catalog. Ask
  // which product they want to see first; the name they type next lands in
  // product search (via the `awaiting_product_name` step). Only a message that
  // ALSO carries a product word beyond the bare browse phrase falls through to
  // search below, so "router dekhte chai" still lists routers directly.
  if (has(text, KW.browse)) {
    const extra = keywords(text).filter((w) => !BROWSE_WORDS.has(w));
    if (extra.length === 0) {
      return { reply: pick(SAY.askProduct), state: { step: "awaiting_product_name" } };
    }
  }

  // A bare brand name ("asus", "samsung products") → list the whole brand
  // with its total count, before falling to generic product search.
  const brand = await matchBrandQuery(text);
  if (brand) {
    const listing = await brandListing(brand);
    if (listing) return listing;
  }

  const { items: products, hasMore } = await fetchPage({ mode: "search", query: text, offset: 0 });
  if (products.length) {
    // When the query clearly names ONE product (its title/tags contain every
    // significant query word, e.g. "apple earpod"), skip the list and offer
    // that product directly — instead of dumping a generic list.
    const qw = keywords(text);
    const exact = qw.length
      ? products.filter((p) => {
          const hay = normalize(`${p.title} ${(p.tags || []).join(" ")}`);
          return qw.every((w) => hay.includes(w));
        })
      : [];
    const one =
      products.length === 1 && !hasMore
        ? products[0]
        : exact.length === 1
        ? exact[0]
        : null;

    if (one) {
      return {
        reply:
          `${cleanTitle(one.title)}\n💵 দাম: ${money(priceOf(one))}\n${(one.description || "").slice(0, 160)}\n\n` +
          `অর্ডার করতে চাইলে "হ্যাঁ" লিখুন ✅`,
        state: {
          step: "confirm_single",
          items: [{ productId: one._id.toString(), quantity: 1 }],
          _titles: { [one._id.toString()]: one.title },
        },
      };
    }

    return buildListing({
      intro: "এই পণ্যগুলো পেলাম 👇",
      newItems: products,
      page: { mode: "search", query: text },
      hasMore,
    });
  }

  if (has(text, KW.order)) {
    return {
      reply: "কোন পণ্যটি অর্ডার করতে চান? পণ্যের নাম লিখুন 🙂",
      state: { step: "awaiting_product_name" },
    };
  }

  return null;
}

// Compute total via the real pricing engine (shipping depends on address).
async function quoteDraft(draft) {
  return resolveAndQuote(
    draft.items.map((i) => ({ productId: i.productId, quantity: i.quantity })),
    null,
    null,
    draft.city,
    0,
    draft.zone || null,
    draft.area || null,
  );
}

// Default inside/outside-Dhaka delivery charges (the fallback rates shown up
// front in the one-step order prompt). Zone/area overrides still apply at quote
// time; these are just the headline numbers the customer sees.
async function shippingDefaults() {
  try {
    const s = await ShippingSettings.findOne().lean();
    return {
      inside: Number(s?.insideDhakaCharge ?? 70),
      outside: Number(s?.outsideDhakaCharge ?? 130),
    };
  } catch {
    return { inside: 70, outside: 130 };
  }
}

// ── one-step order details (name + phone + address in a single message) ───────
// After quantity we ask for everything at once, then parse it back out here.

// Prompt repeated when some detail is missing / unreadable.
const DETAILS_REASK =
  "একসাথে লিখুন 👇\nনাম:\nমোবাইল নম্বর:\nসম্পূর্ণ ঠিকানা (জেলাসহ):";

// Strip a leading field label ("নাম:", "মোবাইল নম্বর -", "address:") off a value.
function stripLabel(s) {
  return String(s || "")
    .replace(
      /^\s*(?:সম্পূর্ণ\s*ঠিকানা|ঠিকানা|মোবাইল\s*নম্বর|মোবাইল|নাম্বার|নম্বর|ফোন|নাম|address|mobile|phone|number|name)\s*[:：\-–]?\s*/i,
      "",
    )
    .replace(/[\s,;|/]+$/, "") // drop trailing separators (e.g. "Karim,")
    .trim();
}

const BN_TO_EN = {
  "০": "0", "১": "1", "২": "2", "৩": "3", "৪": "4",
  "৫": "5", "৬": "6", "৭": "7", "৮": "8", "৯": "9",
};

// Pull the first valid BD mobile number out of free text. Returns the raw match
// (so we can split the line around it) plus the normalised number.
function extractPhone(text) {
  const converted = String(text || "").replace(/[০-৯]/g, (d) => BN_TO_EN[d] || d);
  // Exactly an 11-digit 01… number (optional +88), tolerating spaces/dashes
  // between digits but never swallowing a house number that follows it.
  const cands = converted.match(/(?:\+?88)?\s*0?1[3-9](?:[\s-]?\d){8}/g) || [];
  for (const c of cands) {
    if (isValidBdPhone(c)) return { normalized: normalizeBdPhone(c), raw: c.trim() };
  }
  // Fallback: find an 11-digit 01… run inside a longer digit string.
  const m = converted.replace(/\D/g, "").match(/01[3-9]\d{8}/);
  return m ? { normalized: m[0], raw: null } : { normalized: null, raw: null };
}

// Parse a "name + phone + address" message (labelled, multi-line, or one line)
// into { name, phone, address, district }.
function parseOrderDetails(text) {
  const raw = String(text || "").trim();
  const ph = extractPhone(raw);

  // 1) Explicit labels win when present.
  let name = null;
  let address = null;
  const nm = raw.match(/(?:^|\n)\s*(?:নাম|name)\s*[:：\-–]\s*(.+)/i);
  if (nm) name = nm[1].trim();
  const am = raw.match(/(?:^|\n)\s*(?:সম্পূর্ণ\s*ঠিকানা|ঠিকানা|address)\s*[:：\-–]\s*([\s\S]+)/i);
  if (am) address = am[1].trim().replace(/\s*\n+\s*/g, ", ");

  // 2) Multi-line without full labels: drop the phone line, take name = first
  //    line, address = the rest.
  if (!name || !address) {
    const lines = raw
      .split(/\n+/)
      .map((l) => l.trim())
      .filter(Boolean)
      .filter((l) => !(ph.normalized && l.replace(/\D/g, "").includes(ph.normalized)))
      .map(stripLabel)
      .filter(Boolean);
    if (!name && lines.length) name = lines[0];
    if (!address && lines.length > 1) address = lines.slice(1).join(", ");
  }

  // 3) Everything on one line with the phone in the middle: split around it —
  //    text before = name, text after = address.
  if ((!name || !address) && ph.raw && raw.includes(ph.raw)) {
    const [before, ...rest] = raw.split(ph.raw);
    const after = rest.join(" ").replace(/^\s*[,|/\-–]\s*/, "").replace(/\s*\n+\s*/g, ", ").trim();
    if (!name && before.trim()) name = stripLabel(before);
    if (!address && after) address = stripLabel(after);
  }

  const district = findDistrictInText(address || raw);
  return {
    name: name || null,
    phone: ph.normalized,
    address: address || null,
    district,
  };
}

// The consolidated message shown right after quantity: product + regular/discount
// price + inside/outside-Dhaka delivery + a single ask for name/phone/address.
async function buildDetailsPrompt(s) {
  const it = s.items[0];
  const p = await Product.findById(it.productId).lean();
  const qty = it.quantity || 1;
  const title = cleanTitle(s._titles?.[it.productId] || p?.title || "পণ্য");
  const unit = priceOf(p || {});
  const regular = p?.compareAtPrice && p.compareAtPrice > unit ? p.compareAtPrice : null;
  const subtotal = unit * qty;
  const sd = await shippingDefaults();
  const lineTail = qty > 1 ? ` × ${qty} = ${money(subtotal)}` : "";

  const priceBlock = regular
    ? `Regular Price: ${money(regular)}\nDiscount Price: ${money(unit)}${lineTail}`
    : `মূল্য: ${money(unit)}${lineTail}`;

  return (
    `🛍️ ${title}\n\n` +
    `${priceBlock}\n\n` +
    `🚚 ডেলিভারি চার্জ:\n` +
    `ঢাকার ভিতরে: ${money(sd.inside)}\n` +
    `ঢাকার বাইরে: ${money(sd.outside)}\n\n` +
    `অর্ডার কনফার্ম করতে নিচের তথ্যগুলো একসাথে দিন 👇\n` +
    `নাম:\nমোবাইল নম্বর:\nসম্পূর্ণ ঠিকানা (জেলাসহ):\n\n` +
    `আপনার তথ্যগুলো পেলেই অর্ডারটি কনফার্ম করে দেওয়া হবে। 🙂`
  );
}

// ── main entry ───────────────────────────────────────────────────────────────
// Returns { reply, state, order?, flag? }. NEVER throws — any unexpected error
// returns a friendly reply and preserves the customer's current state so their
// order progress isn't lost (they can just re-answer the same step).
export async function handleChatMessage(args) {
  try {
    return await _handle(args);
  } catch (err) {
    console.error("[chatbot] handle error:", err);
    const state =
      args?.state && typeof args.state === "object" && !Array.isArray(args.state)
        ? args.state
        : {};
    return {
      reply:
        'একটু সমস্যা হলো 🙈 — আবার একটু লিখুন। সমস্যা থাকলে "cancel" লিখে নতুন করে শুরু করতে পারেন।',
      state,
      flag: true,
    };
  }
}

async function _handle({ text, state, meta = {} }) {
  let s = state && typeof state === "object" && !Array.isArray(state) ? { ...state } : {};
  s.draft = s.draft && typeof s.draft === "object" ? s.draft : {};

  // Guard against a stale / malformed saved state (e.g. an order step with no
  // items from an interrupted older session) — reset to idle rather than throw.
  const ITEM_STEPS = ["qty", "details", "name", "phone", "city", "zone", "address", "confirm", "confirm_single"];
  if (ITEM_STEPS.includes(s.step) && !(Array.isArray(s.items) && s.items.length)) {
    s = { draft: {} };
  }
  if (s.step === "choose_product" && !(Array.isArray(s.candidates) && s.candidates.length)) {
    s = { draft: {} };
  }
  const step = s.step || null;

  // universal cancel
  if (step && has(text, KW.cancel)) {
    return { reply: pick(SAY.cancel), state: {} };
  }

  // ═══ ordering state machine ═══
  if (step === "choose_product") {
    // A number ("2") or a name in the current list picks that product — checked
    // first so digits are never mistaken for a "show more" yes/no.
    const chosen = resolvePick(text, s.candidates);
    if (chosen) {
      s = { step: "qty", items: [{ productId: chosen.productId, quantity: 1 }], _titles: { [chosen.productId]: chosen.title } };
      return { reply: `"${cleanTitle(chosen.title)}" — দাম ${money(chosen.price)}।\n${ASK.qty}`, state: s };
    }
    // At a "want to see more?" prompt: "না" → stop, "হ্যাঁ" → next page.
    // ("no" checked first — a negation can contain an affirmative word.)
    if (s.hasMore && s.page) {
      if (isNo(text)) {
        return {
          reply: `ঠিক আছে 🙂 উপরের লিস্ট থেকে নাম্বার লিখে পছন্দেরটা নিন, অথবা পণ্যের নাম লিখুন।`,
          state: { ...s, hasMore: false },
        };
      }
      if (isYes(text)) {
        const { items, hasMore } = await fetchPage(s.page);
        if (!items.length) {
          return {
            reply: `এই মুহূর্তে আর কোনো পণ্য নেই 🙂 উপরের লিস্ট থেকে নাম্বার লিখে পছন্দেরটা নিন, অথবা নাম লিখুন।`,
            state: { ...s, hasMore: false },
          };
        }
        return buildListing({
          intro: "আরও কিছু পণ্য 👇",
          prevCandidates: s.candidates,
          newItems: items,
          page: s.page,
          hasMore,
        });
      }
    }
    // Not a pick. If it's a support question, answer it and keep the list up.
    const side = await sideAnswer(text);
    if (side) return { reply: `${side}\n\n${reAsk("choose_product", s)}`, state: s };
    // A NEW product / order intent ("neckband") → switch to those results.
    const fresh = await productIntent(text);
    if (fresh) return fresh;
    // Otherwise keep the current list up instead of getting stuck silently.
    return { reply: `${pick(SAY.notUnderstood)} — ${reAsk("choose_product", s)}`, state: s };
  }

  if (step === "confirm_single") {
    // Check "no" before "yes": a negation like "hobe na"/"korbo na" contains an
    // affirmative word, so yes-first would misread it.
    if (isNo(text)) {
      return {
        reply: "ঠিক আছে 🙂 অন্য কোনো পণ্য খুঁজলে নাম লিখুন, সাহায্য করছি।",
        state: {},
      };
    }
    if (isYes(text)) {
      s = { step: "qty", items: s.items, _titles: s._titles };
      return { reply: ASK.qty, state: s };
    }
    // A side question (discount? warranty?) — answer it, keep the offer open.
    const side = await sideAnswer(text);
    if (side) return { reply: `${side}\n\n${reAsk("confirm_single", s)}`, state: s };
    // A new product / order intent → switch to it.
    const fresh = await productIntent(text);
    if (fresh) return fresh;
    // Not "হ্যাঁ", not a recognised query — keep the offer open.
    return { reply: `"হ্যাঁ" লিখলে অর্ডার শুরু করি ✅, অথবা অন্য পণ্যের নাম লিখুন।`, state: s };
  }

  if (step === "qty") {
    const n = parseQtyOrNull(text);
    if (n == null) {
      // Not a number → maybe a support question ("delivery charge koto?")…
      const side = await sideAnswer(text);
      if (side) return { reply: `${side}\n\n${ASK.qty}`, state: s };
      // …or a new product / order intent ("neckband") — let them switch.
      const fresh = await productIntent(text);
      if (fresh) return fresh;
      return { reply: `একটা সংখ্যায় লিখুন 🙂 — ${ASK.qty}`, state: s };
    }
    s.items[0].quantity = n;
    s.step = "details";
    s.draft = {};
    // One consolidated message instead of asking name → phone → city → zone →
    // address one at a time. The customer sends everything back together.
    return { reply: `ঠিক আছে, ${n} টা ✅\n\n${await buildDetailsPrompt(s)}`, state: s };
  }

  // One-shot capture of name + phone + full address (with district). Replaces
  // the old name/phone/city/zone/address chain. Order is placed as soon as all
  // three are readable — no separate confirm step.
  if (step === "details") {
    const parsed = parseOrderDetails(text);

    // Nothing order-like in the message → maybe a mid-flow question. Answer it
    // and keep waiting for their details.
    if (!parsed.phone && !parsed.address && !parsed.name) {
      const side = await sideAnswer(text);
      if (side) return { reply: `${side}\n\n${DETAILS_REASK}`, state: s };
      const fresh = await productIntent(text);
      if (fresh) return fresh;
    }

    // Merge with anything captured on a previous partial attempt.
    s.draft.name = parsed.name || s.draft.name || "";
    s.draft.phone = parsed.phone || s.draft.phone || "";
    s.draft.address = parsed.address || s.draft.address || "";
    const district = parsed.district || (s.draft.city ? matchDistrict(s.draft.city) : null);
    if (district) s.draft.city = district.title;

    // Ask only for what's still missing — forgiving, but still one step.
    const missing = [];
    if (!s.draft.name) missing.push("নাম");
    if (!s.draft.phone || !isValidBdPhone(s.draft.phone)) missing.push("সঠিক মোবাইল নম্বর");
    if (!s.draft.address || normalize(s.draft.address).length < 6) missing.push("সম্পূর্ণ ঠিকানা");
    if (!district) missing.push("জেলার নাম (যেমন: ঢাকা/Dhaka, চট্টগ্রাম/Chattogram)");
    if (missing.length) {
      return {
        reply: `আর একটু দরকার 🙂 — দয়া করে দিন: ${missing.join(", ")}।\n\n${DETAILS_REASK}`,
        state: s,
      };
    }

    // All present → quote + place the order right away.
    s.draft.zone = s.draft.zone || "";
    const draft = { items: s.items, city: s.draft.city, zone: s.draft.zone, area: "" };
    let quote;
    try {
      quote = await quoteDraft(draft);
    } catch (e) {
      console.error("[chatbot] quote error:", e);
      return {
        reply:
          'ঠিকানা/দাম হিসাব করতে একটু সমস্যা হলো 🙈 — ঠিকানাটা আরেকবার লিখুন, অথবা "cancel" লিখুন।',
        state: s,
        flag: true,
      };
    }

    const res = await placeChatbotOrder({
      items: s.items,
      customer: {
        name: s.draft.name,
        phone: s.draft.phone,
        email: s.draft.email,
        city: s.draft.city,
        zone: s.draft.zone,
        area: "",
        address: s.draft.address,
        note: "Chatbot order",
      },
      meta,
      status: "pending",
      statusReason: "Placed via support chatbot (awaiting confirmation)",
    });
    if (!res.ok) {
      return { reply: `অর্ডার প্লেস করতে সমস্যা হলো: ${res.error}`, state: {}, flag: true };
    }
    const lines = quote.items
      .map((i) => `• ${i.title} × ${i.quantity} — ${money(i.price * i.quantity)}`)
      .join("\n");
    return {
      reply:
        `অর্ডারটি পেয়ে গেছি ✅ (স্ট্যাটাস: পেন্ডিং)\n` +
        `অর্ডার আইডি: ${res.orderIdSuffix}\n\n` +
        `${lines}\n` +
        `ডেলিভারি চার্জ: ${money(quote.shipping)}\n` +
        `মোট (ক্যাশ অন ডেলিভারি): ${money(quote.total)}\n\n` +
        `নাম: ${s.draft.name}\nফোন: ${s.draft.phone}\nঠিকানা: ${s.draft.address}, ${s.draft.city}\n\n` +
        `শীঘ্রই কনফার্ম করে জানিয়ে দেব 🙂 ধন্যবাদ! 🙏\n\n` +
        `নতুন অর্ডার দিতে উপরে "New chat"-এ চাপ দিন 🥰`,
      state: {},
      order: res,
    };
  }

  if (step === "name") {
    if (normalize(text).length < 2)
      return { reply: ASK.name, state: s };
    const side = await sideAnswer(text);
    if (side) return { reply: `${side}\n\n${ASK.name}`, state: s };
    s.draft.name = text.trim();
    s.step = "phone";
    return { reply: ASK.phone, state: s };
  }

  if (step === "phone") {
    if (!isValidBdPhone(text)) {
      const side = await sideAnswer(text);
      if (side) return { reply: `${side}\n\n${ASK.phone}`, state: s };
      return {
        reply: "নাম্বারটা ঠিক মনে হচ্ছে না 🙈 — একটা সঠিক বাংলাদেশি মোবাইল নাম্বার দিন (যেমন 01*********)।",
        state: s,
      };
    }
    s.draft.phone = normalizeBdPhone(text);
    // Email is not collected in chat — go straight to the address flow.
    s.step = "city";
    return { reply: ASK.city, state: s };
  }

  if (step === "city") {
    const d = matchDistrict(text);
    if (!d) {
      const side = await sideAnswer(text);
      if (side) return { reply: `${side}\n\n${ASK.city}`, state: s };
      return {
        reply: "এই জেলাটা আমাদের লিস্টে পেলাম না 🙈 — সঠিক জেলার নাম দিন (যেমন: ঢাকা/Dhaka, চট্টগ্রাম/Chattogram, খুলনা/Khulna, সিলেট/Sylhet)।",
        state: s,
      };
    }
    s.draft.city = d.title;
    s.step = "zone";
    return { reply: ASK.zone, state: s };
  }

  if (step === "zone") {
    const side = await sideAnswer(text);
    if (side) return { reply: `${side}\n\n${ASK.zone}`, state: s };
    if (normalize(text).length < 2) return { reply: ASK.zone, state: s };
    s.draft.zone = text.trim();
    s.step = "address";
    return { reply: ASK.address, state: s };
  }

  if (step === "address") {
    if (normalize(text).length < 6) {
      const side = await sideAnswer(text);
      if (side) return { reply: `${side}\n\n${ASK.address}`, state: s };
      return { reply: "ঠিকানাটা একটু বিস্তারিত দিন (বাসা/রোড/গ্রাম, এলাকা)।", state: s };
    }
    s.draft.address = text.trim();
    // build quote + summary
    const draft = { items: s.items, city: s.draft.city, zone: s.draft.zone, area: "" };
    let quote;
    try {
      quote = await quoteDraft(draft);
    } catch (e) {
      console.error("[chatbot] quote error:", e);
      // keep the customer at the address step so they can re-enter it (or cancel)
      // rather than losing the whole order they just filled in.
      return {
        reply:
          'ঠিকানা/দাম হিসাব করতে একটু সমস্যা হলো 🙈 — ঠিকানাটা আরেকবার লিখুন, অথবা "cancel" লিখুন।',
        state: s,
        flag: true,
      };
    }
    s.step = "confirm";
    s._quote = { total: quote.total, shipping: quote.shipping, subtotal: quote.subtotal };
    const lines = quote.items
      .map((i) => `• ${i.title} × ${i.quantity} — ${money(i.price * i.quantity)}`)
      .join("\n");
    const summary =
      `অর্ডারটা একবার দেখে নিন 👇\n${lines}\n` +
      `ডেলিভারি চার্জ: ${money(quote.shipping)}\n` +
      `মোট (ক্যাশ অন ডেলিভারি): ${money(quote.total)}\n\n` +
      `নাম: ${s.draft.name}\nফোন: ${s.draft.phone}\nঠিকানা: ${s.draft.address}, ${s.draft.zone}, ${s.draft.city}\n\n` +
      `কনফার্ম করতে "হ্যাঁ" লিখুন ✅ (বাতিল করতে "cancel")।`;
    return { reply: summary, state: s };
  }

  if (step === "confirm") {
    if (isNo(text)) {
      return { reply: pick(SAY.cancel), state: {} };
    }
    if (isYes(text)) {
      const res = await placeChatbotOrder({
        items: s.items,
        customer: {
          name: s.draft.name,
          phone: s.draft.phone,
          email: s.draft.email,
          city: s.draft.city,
          zone: s.draft.zone,
          area: "",
          address: s.draft.address,
          note: "Chatbot order",
        },
        meta,
        // Bot orders start as pending (awaiting confirmation), not confirmed.
        status: "pending",
        statusReason: "Placed via support chatbot (awaiting confirmation)",
      });
      if (!res.ok) {
        return { reply: `অর্ডার প্লেস করতে সমস্যা হলো: ${res.error}`, state: {}, flag: true };
      }
      return {
        reply:
          `অর্ডারটি পেয়ে গেছি ✅ (স্ট্যাটাস: পেন্ডিং)\n` +
          `অর্ডার আইডি: ${res.orderIdSuffix}\n` +
          `মোট: ${money(res.total)} (ক্যাশ অন ডেলিভারি)\n` +
          `শীঘ্রই কনফার্ম করে জানিয়ে দেব 🙂\n` +
          (res.emailSent ? `অর্ডারের বিস্তারিত ইমেইল ${s.draft.email} এ পাঠিয়ে দিয়েছি 📧\n` : "") +
          `ধন্যবাদ! 🙏\n\n` +
          `আরও কিছু লাগলে এখানেই লিখুন, অথবা নতুন অর্ডার দিতে উপরে "New chat"-এ চাপ দিন 🥰`,
        state: {},
        order: res,
      };
    }
    // Not a confirmation — they might be asking a last-minute question.
    const side = await sideAnswer(text);
    if (side) return { reply: `${side}\n\n${reAsk("confirm", s)}`, state: s };
    return { reply: reAsk("confirm", s), state: s };
  }

  if (step === "awaiting_product_name") {
    s = {}; // fall through to product search below with cleared state
  }

  // ═══ idle: greeting / QA / product search / order intent ═══
  // A short "thank you" — acknowledge warmly, don't ping a human for it.
  if (has(text, KW.thanks) && keywords(text).length <= 4) {
    return { reply: pick(SAY.thanks), state: {} };
  }

  // Explicit "I want to talk to a real person" — hand off to the team and flag
  // it so the inbox highlights it (don't bury it under an auto-answer).
  if (has(text, KW.agent)) {
    const info = await storeInfo();
    return {
      reply: `${pick(SAY.agent)}${info.phone ? " জরুরি হলে কল করুন: " + info.phone : ""}`,
      state: {},
      flag: true,
    };
  }

  // Support questions (track + trained Q&A) first — a merchant-trained answer
  // always wins over the generic small-talk/fallback below.
  const side = await sideAnswer(text);
  if (side) return { reply: `${pick(ACK)}${side}`, state: {} };

  // …then greeting / product search / order intent.
  const fresh = await productIntent(text);
  if (fresh) return fresh;

  // Conversational / meta message ("who are you", "how are you"…) — answer it
  // like a person instead of dead-ending. No flag: it's not a real support need.
  const chat = await smallTalk(text);
  if (chat) return { reply: chat, state: {} };

  // Nothing structured matched. Rather than a bare human handoff, give a warm,
  // helpful guided reply so the customer always gets a useful next step — and
  // still flag it so the team can jump in if it was a genuine question.
  const info = await storeInfo();
  return {
    reply:
      `${pick(SAY.handoff)}\n\n` +
      `এদিকে আমি এখুনি সাহায্য করতে পারি এভাবে 👇\n` +
      `• কোনো পণ্যের নাম লিখুন — দাম ও ডিটেইলস দিয়ে দিচ্ছি\n` +
      `• "অর্ডার" লিখুন — অর্ডার করা শুরু করি\n` +
      `• ডেলিভারি / পেমেন্ট / ওয়ারেন্টি নিয়ে প্রশ্ন করুন 🙂` +
      `${info.phone ? `\n• জরুরি হলে কল করুন: ${info.phone}` : ""}`,
    state: {},
    flag: true,
  };
}

// pick a product from a numbered list or by name
function resolvePick(text, candidates) {
  if (!Array.isArray(candidates) || !candidates.length) return null;
  const n = normalize(text);
  const num = parseInt((toAsciiDigits(text).match(/\d+/) || [])[0], 10);
  if (num >= 1 && num <= candidates.length) return candidates[num - 1];
  return (
    candidates.find((c) => normalize(c.title) === n) ||
    candidates.find((c) => normalize(c.title).includes(n) || n.includes(normalize(c.title))) ||
    null
  );
}

// Word quantities so "একটা" / "duita" work as well as digits.
const WORD_QTY = {
  ekta: 1, ekti: 1, "একটা": 1, "একটি": 1,
  duita: 2, duto: 2, dui: 2, "দুইটা": 2, "দুটি": 2, "দুটা": 2, "দুই": 2,
  tinta: 3, tinti: 3, tin: 3, "তিনটা": 3, "তিনটি": 3, "তিন": 3,
  charta: 4, char: 4, "চারটা": 4, "চার": 4,
  pachta: 5, pach: 5, "পাঁচটা": 5, "পাঁচ": 5,
  choyta: 6, choy: 6, "ছয়টা": 6, "ছয়": 6,
  satta: 7, sat: 7, "সাতটা": 7, "সাত": 7,
  atta: 8, at: 8, "আটটা": 8, "আট": 8,
  noyta: 9, noy: 9, "নয়টা": 9, "নয়": 9,
  doshta: 10, dosh: 10, "দশটা": 10, "দশ": 10,
};

// Parse a quantity, or return null when the text carries NO quantity signal —
// so the qty step can tell "2 ta" (an answer) apart from "delivery charge koto?"
// (a side question) instead of silently defaulting to 1.
function parseQtyOrNull(text) {
  const m = toAsciiDigits(text).match(/\d+/);
  if (m) return Math.min(Math.max(parseInt(m[0], 10) || 1, 1), 99);
  for (const w of normalize(text).split(/\s+/)) if (WORD_QTY[w]) return WORD_QTY[w];
  return null;
}

