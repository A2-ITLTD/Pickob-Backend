import express from "express";
import SpecialCollectionSettings from "../models/SpecialCollectionSettings.js";
import { serializeSpecialCollectionSettings } from "../lib/specialCollectionSettings.js";

const router = express.Router();

router.get("/", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");

  try {
    const document = await SpecialCollectionSettings.findOne({
      key: "special-collection",
    }).lean();
    if (!document) return res.json({ configured: false });

    const settings = await serializeSpecialCollectionSettings(document, {
      publicOnly: true,
    });
    res.json({ configured: true, settings });
  } catch (error) {
    console.error("Failed to load special collection settings:", error);
    res.status(500).json({ error: "Could not load special collection." });
  }
});

export default router;
