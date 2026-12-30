import express from "express";
import mongoose from "mongoose";
import Product from "../models/Product.js";

const router = express.Router();

const SITE_URL = (process.env.FRONTEND_URL || "https://pickob.com").replace(/\/+$/, "");
const API_URL = (process.env.PUBLIC_API_URL || "https://api.pickob.com").replace(/\/+$/, "");

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function toAbsoluteImageUrl(rawUrl) {
  const url = String(rawUrl || "").trim();
  if (!url) return `${SITE_URL}/mainLogo.png`;
  if (/^https?:\/\//i.test(url)) return url;
  return `${API_URL}${url.startsWith("/") ? "" : "/"}${url}`;
}

function renderOgHtml({ title, description, image, url }) {
  const safeTitle = escapeHtml(title);
  const safeDesc = escapeHtml(description);
  const safeImage = escapeHtml(image);
  const safeUrl = escapeHtml(url);

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${safeTitle}</title>
  <meta name="description" content="${safeDesc}" />
  <link rel="canonical" href="${safeUrl}" />
  <meta property="og:type" content="product" />
  <meta property="og:site_name" content="Pickob" />
  <meta property="og:title" content="${safeTitle}" />
  <meta property="og:description" content="${safeDesc}" />
  <meta property="og:image" content="${safeImage}" />
  <meta property="og:image:width" content="800" />
  <meta property="og:image:height" content="800" />
  <meta property="og:image:alt" content="${safeTitle}" />
  <meta property="og:url" content="${safeUrl}" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${safeTitle}" />
  <meta name="twitter:description" content="${safeDesc}" />
  <meta name="twitter:image" content="${safeImage}" />
  <meta http-equiv="refresh" content="0;url=${safeUrl}" />
</head>
<body>
  <script>window.location.replace(${JSON.stringify(url)});</script>
  <p>Redirecting to <a href="${safeUrl}">${safeTitle}</a>…</p>
</body>
</html>`;
}

// GET /api/og/product/:id — lightweight Open Graph HTML for social-media bots
router.get("/product/:id", async (req, res) => {
  const rawId = String(req.params.id || "").trim();
  const productUrl = `${SITE_URL}/product/${encodeURIComponent(rawId)}`;

  try {
    let product = null;
    if (mongoose.Types.ObjectId.isValid(rawId)) {
      product = await Product.findById(rawId)
        .select("title description seo images status slug")
        .lean();
    }
    if (!product) {
      product = await Product.findOne({ slug: rawId })
        .select("title description seo images status slug")
        .lean();
    }

    if (!product) {
      return res.status(404).type("html").send(
        renderOgHtml({
          title: "Product Details | Pickob",
          description:
            "Browse gadgets and electronics at Pickob. View price, specifications, and availability.",
          image: `${SITE_URL}/mainLogo.png`,
          url: productUrl,
        }),
      );
    }

    const title = product.seo?.title || product.title || "Product Details | Pickob";
    const description =
      product.seo?.description ||
      (typeof product.description === "string"
        ? product.description.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160)
        : "") ||
      `Buy ${product.title} at Pickob. Best price, fast delivery across Bangladesh.`;
    const image = toAbsoluteImageUrl(product.images?.[0]?.url);

    res.set("Cache-Control", "public, max-age=300");
    return res.status(200).type("html").send(
      renderOgHtml({ title, description, image, url: productUrl }),
    );
  } catch {
    return res.status(500).type("html").send(
      renderOgHtml({
        title: "Product Details | Pickob",
        description:
          "Browse gadgets and electronics at Pickob. View price, specifications, and availability.",
        image: `${SITE_URL}/mainLogo.png`,
        url: productUrl,
      }),
    );
  }
});

export default router;
