import Category from "../models/Category.js";
import Product from "../models/Product.js";

const PRODUCT_SELECT = [
  "_id title slug price compareAtPrice images availability inventory variants categoryId",
  "averageRating reviewCount freeShipping flashSale flashSalePrice flashSaleEndsAt",
].join(" ");

function selectedProductIds(settings) {
  return [
    ...(settings.leftFeature?.productIds || []),
    ...(settings.flashSale?.productIds || []),
    ...(settings.latestProducts?.productIds || []),
    ...(settings.finalProducts?.productIds || []),
    ...(settings.additionalProductSections || []).flatMap(
      (section) => section.productIds || [],
    ),
  ].map((id) => String(id?._id || id));
}

export async function serializeSpecialCollectionSettings(
  document,
  { publicOnly = false } = {},
) {
  const raw = document?.toObject ? document.toObject() : document;
  const {
    _id,
    key,
    createdAt,
    updatedAt,
    __v,
    ...settings
  } = raw;
  const ids = [...new Set(selectedProductIds(settings))];
  const productFilter = { _id: { $in: ids } };
  if (publicOnly) {
    productFilter.status = "published";
    productFilter.deletedAt = null;
  }
  const products = ids.length
    ? await Product.find(productFilter).select(PRODUCT_SELECT).lean()
    : [];
  const productById = new Map(
    products.map((product) => [String(product._id), product]),
  );
  const resolveProducts = (productIds = []) =>
    productIds
      .map((id) => productById.get(String(id?._id || id)))
      .filter(Boolean);

  settings.banners = {
    items: (settings.banners?.items || []).map((banner) => ({
      id: banner.id,
      imageUrl: banner.imageUrl || "",
      imagePreview: "",
      imageFileName: "",
    })),
  };
  settings.leftFeature = {
    ...settings.leftFeature,
    imageCards: (
      settings.leftFeature?.imageCards?.length
        ? settings.leftFeature.imageCards
        : [
            {
              id: "left-card-1",
              imageUrl: settings.leftFeature?.imageUrl || "",
              buttonName: settings.leftFeature?.buttonName || "",
              link: settings.leftFeature?.link || "",
            },
          ]
    )
      .slice(0, 3)
      .map((card, index) => ({
        id: card.id || `left-card-${index + 1}`,
        imageUrl: card.imageUrl || "",
        imagePreview: "",
        imageFileName: "",
        buttonName: card.buttonName || "",
        link: card.link || "",
      })),
    products: resolveProducts(settings.leftFeature?.productIds),
  };
  while (settings.leftFeature.imageCards.length < 3) {
    const index = settings.leftFeature.imageCards.length;
    settings.leftFeature.imageCards.push({
      id: `left-card-${index + 1}`,
      imageUrl: "",
      imagePreview: "",
      imageFileName: "",
      buttonName: "",
      link: "",
    });
  }
  delete settings.leftFeature.imageUrl;
  delete settings.leftFeature.buttonName;
  delete settings.leftFeature.link;
  delete settings.leftFeature.productIds;

  settings.categories = {
    categoryIds: (settings.categories?.categoryIds || []).map(String),
  };
  settings.flashSale = {
    ...settings.flashSale,
    products: resolveProducts(settings.flashSale?.productIds),
  };
  delete settings.flashSale.productIds;
  settings.flashSaleBanner = {
    imageUrl: settings.flashSaleBanner?.imageUrl || "",
    imagePreview: "",
    imageFileName: "",
  };
  settings.latestProducts = {
    ...settings.latestProducts,
    products: resolveProducts(settings.latestProducts?.productIds),
  };
  delete settings.latestProducts.productIds;
  settings.finalProducts = {
    ...settings.finalProducts,
    products: resolveProducts(settings.finalProducts?.productIds),
  };
  delete settings.finalProducts.productIds;
  settings.additionalProductSections = (
    settings.additionalProductSections || []
  ).map((section) => ({
    id: section.id,
    title: section.title || "",
    enabled: section.enabled !== false,
    products: resolveProducts(section.productIds),
  }));

  if (publicOnly) {
    const categoryIds = settings.categories.categoryIds;
    const categories = categoryIds.length
      ? await Category.find({
          _id: { $in: categoryIds },
          isActive: true,
          $or: [{ parent: null }, { parent: { $exists: false } }],
        })
          .select("_id name slug images")
          .lean()
      : [];
    const categoryById = new Map(
      categories.map((category) => [String(category._id), category]),
    );
    settings.categories.items = categoryIds
      .map((id) => categoryById.get(id))
      .filter(Boolean);

    const finalCategoryIds = [
      ...new Set(
        settings.finalProducts.products
          .map((product) => product.categoryId)
          .filter(Boolean)
          .map((id) => String(id?._id || id)),
      ),
    ];
    const filterCategories = finalCategoryIds.length
      ? await Category.find({
          _id: { $in: finalCategoryIds },
        })
          .select("_id name")
          .lean()
      : [];
    const filterCategoryById = new Map(
      filterCategories.map((category) => [String(category._id), category]),
    );
    settings.categories.filterItems = finalCategoryIds
      .map((id) => filterCategoryById.get(id))
      .filter(Boolean);
  }

  return settings;
}
