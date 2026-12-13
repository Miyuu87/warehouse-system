/**
 * Phase2's pure, read-only aggregation. Inputs must already be complete API pages.
 * The caller owns pagination/total checks and publication; this module never does IO.
 */

export const WEAR_CATEGORY_IDS = [2004927, 2978488, 2978490, 2978497, 2005065, 2004928] as const;
export const GOODS_CATEGORY_IDS = [2978498, 2005066, 2174523, 2005069] as const;

const WEAR = new Set<number>(WEAR_CATEGORY_IDS);
const GOODS = new Set<number>(GOODS_CATEGORY_IDS);
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const GROUP_LIMIT = 12;

export type Phase2Card = {
  id: string;
  name: string;
  price: number;
  regularPrice: number | null;
  image: string;
  preorder: boolean;
};

export type Phase2Payload = {
  version: 1;
  updatedAt: string;
  groups: Record<string, Phase2Card[]>;
};

export type Phase2Issue = {
  kind: "product" | "sale" | "configuration";
  index: number;
  field: string;
  code: string;
};

/** Contains field locations only. Never include raw products, orders or names. */
export class Phase2InputError extends Error {
  readonly issues: readonly Phase2Issue[];

  constructor(issues: readonly Phase2Issue[]) {
    super(`Phase2 input validation failed (${issues.length} issue${issues.length === 1 ? "" : "s"})`);
    this.name = "Phase2InputError";
    this.issues = issues;
  }
}

type IssueContext = Pick<Phase2Issue, "kind" | "index">;
type ObjectValue = Record<string, unknown>;
type Variant = { id: number; stocks: number | null; price: number };
type Product = {
  id: number;
  name: string;
  displayState: string;
  unlisted: boolean;
  categoryId: number | null;
  groupIds: number[];
  managed: boolean;
  stocks: number | null;
  optionsCount: number;
  variants: Variant[];
  minimum: number;
  maximum: number | null;
  start: number | null;
  end: number | null;
  made: number;
  price: number;
  rawSalesPrice: number | null;
  rawRegularPrice: number | null;
  reducedTax: boolean;
  image: string | null;
};
type SaleDetail = { id: number; productId: number; quantity: number; price: number };
type Sale = { identity: string; made: number; canceled: boolean; details: SaleDetail[] };
type TaxSettings = {
  included: boolean;
  rate: number;
  reducedRate: number;
  rounding: "round_off" | "round_down" | "round_up";
};
type EligibleProduct = { product: Product; card: Phase2Card; category: "wear" | "goods" | null };

export type Phase2Stats = {
  productInputCount: number;
  eligibleProductCount: number;
  excludedProductCount: number;
  exclusions: Record<string, number>;
  unclassifiedProductCount: number;
  unclassifiedProductIds: string[];
  regularPriceConfirmedCount: number;
  regularPriceUnconfirmedCount: number;
  saleInputCount: number;
  includedSaleCount: number;
  canceledSaleCount: number;
  outsideWindowSaleCount: number;
  detailInputCount: number;
  countedDetailCount: number;
  freeDetailCount: number;
  unmatchedProductDetailCount: number;
  rankingWindowStart: string;
  rankingWindowEnd: string;
};

export type Phase2Input = {
  products: readonly unknown[];
  sales: readonly unknown[];
  /** An explicit instant. ISO strings must include Z or a numeric timezone offset. */
  now: Date | string;
  relatedGroupIds: readonly (string | number)[];
  /** The /v1/shop shop object, if available. Unknown tax settings leave regularPrice null. */
  shop?: unknown;
};

export type Phase2Output = {
  new: Phase2Payload;
  ranking: Phase2Payload;
  related: Phase2Payload;
  stats: Phase2Stats;
};

function invalid(context: IssueContext, field: string, code: string): never {
  throw new Phase2InputError([{ ...context, field, code }]);
}

function object(value: unknown, context: IssueContext, field: string): ObjectValue {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return invalid(context, field, "expected_object");
  }
  return value as ObjectValue;
}

function field(value: ObjectValue, key: string, context: IssueContext, prefix = ""): unknown {
  if (!Object.prototype.hasOwnProperty.call(value, key) || value[key] === undefined) {
    return invalid(context, `${prefix}${key}`, "missing_field");
  }
  return value[key];
}

function integer(value: unknown, context: IssueContext, path: string, minimum?: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || (minimum !== undefined && value < minimum)) {
    return invalid(context, path, "expected_safe_integer");
  }
  return value;
}

function nullableInteger(value: unknown, context: IssueContext, path: string, minimum?: number): number | null {
  return value === null ? null : integer(value, context, path, minimum);
}

function boolean(value: unknown, context: IssueContext, path: string): boolean {
  if (typeof value !== "boolean") return invalid(context, path, "expected_boolean");
  return value;
}

function array(value: unknown, context: IssueContext, path: string): unknown[] {
  if (!Array.isArray(value)) return invalid(context, path, "expected_array");
  return value;
}

function timestamp(value: unknown, context: IssueContext, path: string): number {
  const seconds = integer(value, context, path, 0);
  if (seconds > 253402300799) return invalid(context, path, "expected_epoch_seconds");
  return seconds * 1000;
}

function nullableTimestamp(value: unknown, context: IssueContext, path: string): number | null {
  return value === null ? null : timestamp(value, context, path);
}

function parseProduct(value: unknown, index: number): Product {
  const c: IssueContext = { kind: "product", index };
  const p = object(value, c, "product");
  const get = (key: string) => field(p, key, c);
  const id = integer(get("id"), c, "id", 1);
  const name = get("name");
  if (typeof name !== "string" || name.trim().length === 0) return invalid(c, "name", "expected_nonempty_string");
  const state = get("display_state");
  if (typeof state !== "string" || !["showing", "hidden", "showing_for_members", "sale_for_members"].includes(state)) {
    return invalid(c, "display_state", "unknown_display_state");
  }
  const rawCategory = get("category");
  const categoryId = rawCategory === null ? null : integer(field(object(rawCategory, c, "category"), "id_big", c, "category."), c, "category.id_big", 0);
  const groupIds = array(get("group_ids"), c, "group_ids").map((v, i) => integer(v, c, `group_ids[${i}]`, 1));
  const options = array(get("options"), c, "options");
  for (let i = 0; i < options.length; i += 1) {
    const option = object(options[i], c, `options[${i}]`);
    const values = array(field(option, "values", c, `options[${i}].`), c, `options[${i}].values`);
    if (values.length === 0 || values.some(v => typeof v !== "string")) {
      return invalid(c, `options[${i}].values`, "unknown_option_values");
    }
  }
  const seenVariants = new Set<number>();
  const variants = array(get("variants"), c, "variants").map((v, i): Variant => {
    const prefix = `variants[${i}].`;
    const variant = object(v, c, `variants[${i}]`);
    const variantId = integer(field(variant, "id", c, prefix), c, `${prefix}id`, 1);
    if (seenVariants.has(variantId)) return invalid(c, `${prefix}id`, "duplicate_variant_id");
    seenVariants.add(variantId);
    if (Object.prototype.hasOwnProperty.call(variant, "product_id") && variant.product_id !== id) {
      return invalid(c, `${prefix}product_id`, "variant_product_mismatch");
    }
    return {
      id: variantId,
      stocks: nullableInteger(field(variant, "stocks", c, prefix), c, `${prefix}stocks`),
      price: integer(field(variant, "option_price_including_tax", c, prefix), c, `${prefix}option_price_including_tax`),
    };
  });
  const managed = boolean(get("stock_managed"), c, "stock_managed");
  const stocks = nullableInteger(get("stocks"), c, "stocks");
  if (options.length > 0 && variants.length === 0) return invalid(c, "variants", "options_without_variants");
  if (managed && variants.length === 0 && stocks === null) return invalid(c, "stocks", "unknown_managed_stock");
  if (managed && variants.some(v => v.stocks === null)) return invalid(c, "variants.stocks", "unknown_managed_stock");
  const rawMinimum = nullableInteger(get("min_num"), c, "min_num", 0);
  const maximum = nullableInteger(get("max_num"), c, "max_num", 0);
  // Zero is ambiguous in the public schema; the integration must verify its meaning.
  if (maximum === 0) return invalid(c, "max_num", "zero_maximum_unconfirmed");
  const start = nullableTimestamp(get("sale_start_date"), c, "sale_start_date");
  const end = nullableTimestamp(get("sale_end_date"), c, "sale_end_date");
  if (start !== null && end !== null && start > end) return invalid(c, "sale_end_date", "reversed_sale_window");
  const image = get("image_url");
  if (image !== null && typeof image !== "string") return invalid(c, "image_url", "expected_string_or_null");
  return {
    id, name, displayState: state, categoryId, groupIds,
    unlisted: boolean(get("unlisted"), c, "unlisted"),
    managed, stocks, optionsCount: options.length, variants,
    minimum: Math.max(1, rawMinimum ?? 1), maximum, start, end,
    made: timestamp(get("make_date"), c, "make_date"),
    price: integer(get("sales_price_including_tax"), c, "sales_price_including_tax"),
    rawSalesPrice: nullableInteger(get("sales_price"), c, "sales_price"),
    rawRegularPrice: nullableInteger(get("price"), c, "price"),
    reducedTax: boolean(get("tax_reduced"), c, "tax_reduced"),
    image,
  };
}

function parseSale(value: unknown, index: number): Sale {
  const c: IssueContext = { kind: "sale", index };
  const s = object(value, c, "sale");
  const id = integer(field(s, "id", c), c, "id", 1);
  let identity = String(id);
  if (s.segment !== undefined && s.segment !== null) {
    const segment = object(s.segment, c, "segment");
    const segmentId = integer(field(segment, "id", c, "segment."), c, "segment.id", 0);
    identity += `:${segmentId}`;
  }
  const details = array(field(s, "details", c), c, "details").map((v, i): SaleDetail => {
    const prefix = `details[${i}].`;
    const d = object(v, c, `details[${i}]`);
    return {
      id: integer(field(d, "id", c, prefix), c, `${prefix}id`, 1),
      productId: integer(field(d, "product_id", c, prefix), c, `${prefix}product_id`, 1),
      quantity: integer(field(d, "product_num", c, prefix), c, `${prefix}product_num`, 0),
      price: integer(field(d, "price_with_tax", c, prefix), c, `${prefix}price_with_tax`),
    };
  });
  return {
    identity,
    made: timestamp(field(s, "make_date", c), c, "make_date"),
    canceled: boolean(field(s, "canceled", c), c, "canceled"),
    details,
  };
}

function parseTaxSettings(value: unknown): TaxSettings | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const t = value as ObjectValue;
  if (t.tax_type !== "included" && t.tax_type !== "excluded") return null;
  if (typeof t.tax !== "number" || !Number.isSafeInteger(t.tax) || t.tax < 0) return null;
  if (typeof t.reduce_tax_rate !== "number" || !Number.isSafeInteger(t.reduce_tax_rate) || t.reduce_tax_rate < 0) return null;
  if (t.tax_rounding_method !== "round_off" && t.tax_rounding_method !== "round_down" && t.tax_rounding_method !== "round_up") return null;
  return { included: t.tax_type === "included", rate: t.tax, reducedRate: t.reduce_tax_rate, rounding: t.tax_rounding_method };
}

function withTax(base: number, rate: number, tax: TaxSettings): number | null {
  if (!Number.isSafeInteger(base) || base < 0) return null;
  if (tax.included) return base;
  const hundred = BigInt(100);
  const amount = BigInt(base) * BigInt(rate);
  const addition = tax.rounding === "round_off" ? BigInt(50) : tax.rounding === "round_up" ? BigInt(99) : BigInt(0);
  const total = BigInt(base) + (amount + addition) / hundred;
  return total <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(total) : null;
}

function regularPrice(product: Product, tax: TaxSettings | null): number | null {
  if (!tax || product.rawRegularPrice === null || product.rawRegularPrice <= 0 || product.rawSalesPrice === null) return null;
  const rate = product.reducedTax ? tax.reducedRate : tax.rate;
  if (withTax(product.rawSalesPrice, rate, tax) !== product.price) return null;
  const regular = withTax(product.rawRegularPrice, rate, tax);
  return regular !== null && regular > product.price ? regular : null;
}

function httpsImage(value: string | null): value is string {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !!url.hostname && !url.username && !url.password;
  } catch {
    return false;
  }
}

function exclusion(product: Product, now: number): string | null {
  if (product.displayState !== "showing") return "not_public";
  if (product.unlisted) return "unlisted";
  // The API calls these publication boundaries, not preorder-specific dates.
  if ((product.start !== null && now < product.start) || (product.end !== null && now > product.end)) return "outside_publication_window";
  if (product.name.includes("福袋")) return "lucky_bag";
  if (product.price <= 0) return "nonpositive_price";
  if (!httpsImage(product.image)) return "missing_https_image";
  if (product.maximum !== null && product.maximum < product.minimum) return "purchase_limits";
  if (product.variants.length > 0) {
    if (!product.variants.some(v => v.price > 0 && (!product.managed || (v.stocks !== null && v.stocks >= product.minimum)))) return "unavailable";
  } else if (product.managed && (product.stocks === null || product.stocks < product.minimum)) {
    return "unavailable";
  }
  return null;
}

/** Newest first, with numeric PID descending as the explicit tie-break. */
function newest(a: EligibleProduct, b: EligibleProduct): number {
  return b.product.made - a.product.made || b.product.id - a.product.id;
}

function topCards(products: EligibleProduct[]): Phase2Card[] {
  return products.slice(0, GROUP_LIMIT).map(p => ({ ...p.card }));
}

export function generatePhase2(input: Phase2Input): Phase2Output {
  const config: IssueContext = { kind: "configuration", index: 0 };
  if (!Array.isArray(input.products)) return invalid(config, "products", "expected_array");
  if (!Array.isArray(input.sales)) return invalid(config, "sales", "expected_array");
  if (!Array.isArray(input.relatedGroupIds)) return invalid(config, "relatedGroupIds", "expected_array");
  if (!(input.now instanceof Date) && (typeof input.now !== "string" || !/(Z|[+-]\d{2}:\d{2})$/.test(input.now))) {
    return invalid(config, "now", "explicit_timezone_required");
  }
  const now = input.now instanceof Date ? input.now.getTime() : Date.parse(input.now);
  if (!Number.isFinite(now)) return invalid(config, "now", "invalid_instant");
  const updatedAt = new Date(now).toISOString();
  const start = now - SEVEN_DAYS_MS;
  const relatedIds = [...new Set(input.relatedGroupIds.map((v, i) => {
    if (typeof v === "number") return String(integer(v, config, `relatedGroupIds[${i}]`, 1));
    if (typeof v !== "string" || !/^[1-9]\d*$/.test(v) || !Number.isSafeInteger(Number(v))) return invalid(config, `relatedGroupIds[${i}]`, "invalid_group_id");
    return v;
  }))];
  const issues: Phase2Issue[] = [];
  const products: Product[] = [];
  const sales: Sale[] = [];
  const productIds = new Set<number>();
  const saleIds = new Set<string>();
  const detailIds = new Set<number>();
  for (let i = 0; i < input.products.length; i += 1) {
    try {
      const p = parseProduct(input.products[i], i);
      if (productIds.has(p.id)) invalid({ kind: "product", index: i }, "id", "duplicate_product_id");
      productIds.add(p.id);
      products.push(p);
    } catch (error) {
      if (!(error instanceof Phase2InputError)) throw error;
      issues.push(...error.issues);
    }
  }
  for (let i = 0; i < input.sales.length; i += 1) {
    try {
      const sale = parseSale(input.sales[i], i);
      if (saleIds.has(sale.identity)) invalid({ kind: "sale", index: i }, "id", "duplicate_sale_identity");
      saleIds.add(sale.identity);
      for (const detail of sale.details) {
        if (detailIds.has(detail.id)) invalid({ kind: "sale", index: i }, "details.id", "duplicate_detail_id");
        detailIds.add(detail.id);
      }
      sales.push(sale);
    } catch (error) {
      if (!(error instanceof Phase2InputError)) throw error;
      issues.push(...error.issues);
    }
  }
  if (issues.length > 0) throw new Phase2InputError(issues);
  const tax = parseTaxSettings(input.shop);
  const stats: Phase2Stats = {
    productInputCount: products.length, eligibleProductCount: 0, excludedProductCount: 0, exclusions: {},
    unclassifiedProductCount: 0, unclassifiedProductIds: [], regularPriceConfirmedCount: 0, regularPriceUnconfirmedCount: 0,
    saleInputCount: sales.length, includedSaleCount: 0, canceledSaleCount: 0, outsideWindowSaleCount: 0,
    detailInputCount: sales.reduce((n, s) => n + s.details.length, 0), countedDetailCount: 0, freeDetailCount: 0, unmatchedProductDetailCount: 0,
    rankingWindowStart: new Date(start).toISOString(), rankingWindowEnd: updatedAt,
  };
  const eligible: EligibleProduct[] = [];
  for (const product of products) {
    const reason = exclusion(product, now);
    if (reason) {
      stats.excludedProductCount += 1;
      stats.exclusions[reason] = (stats.exclusions[reason] ?? 0) + 1;
      continue;
    }
    const category = product.categoryId !== null && WEAR.has(product.categoryId) ? "wear" : product.categoryId !== null && GOODS.has(product.categoryId) ? "goods" : null;
    if (category === null) {
      stats.unclassifiedProductCount += 1;
      stats.unclassifiedProductIds.push(String(product.id));
    }
    const regular = regularPrice(product, tax);
    if (regular !== null) stats.regularPriceConfirmedCount += 1;
    else if (product.rawRegularPrice !== null && product.rawRegularPrice > 0) stats.regularPriceUnconfirmedCount += 1;
    eligible.push({
      product, category,
      card: {
        id: String(product.id), name: product.name,
        // Preserve existing cards' product-level price. Variant prices only gate purchasability.
        price: product.price, regularPrice: regular, image: product.image as string,
        preorder: product.name.includes("【予約】"),
      },
    });
  }
  stats.eligibleProductCount = eligible.length;
  const quantities = new Map<number, number>();
  const eligibleIds = new Set(eligible.map(p => p.product.id));
  for (const sale of sales) {
    if (sale.canceled) { stats.canceledSaleCount += 1; continue; }
    // A fixed, half-open seven-day window avoids counting a boundary in two windows.
    if (sale.made < start || sale.made >= now) { stats.outsideWindowSaleCount += 1; continue; }
    stats.includedSaleCount += 1;
    for (const detail of sale.details) {
      // Canceled or removed lines may remain with quantity zero inside an active sale.
      // They contribute no units and must not make a product enter the ranking.
      if (detail.quantity === 0) continue;
      if (detail.price <= 0) { stats.freeDetailCount += 1; continue; }
      if (!eligibleIds.has(detail.productId)) { stats.unmatchedProductDetailCount += 1; continue; }
      const sum = (quantities.get(detail.productId) ?? 0) + detail.quantity;
      if (!Number.isSafeInteger(sum)) return invalid(config, "sales.details.product_num", "quantity_sum_overflow");
      quantities.set(detail.productId, sum);
      stats.countedDetailCount += 1;
    }
  }
  const fresh = [...eligible].sort(newest);
  // Quantity descending, numeric PID descending for all quantity ties.
  const ranked = eligible.filter(p => quantities.has(p.product.id)).sort((a, b) => (quantities.get(b.product.id) ?? 0) - (quantities.get(a.product.id) ?? 0) || b.product.id - a.product.id);
  const related: Record<string, Phase2Card[]> = {};
  for (const groupId of relatedIds) {
    related[groupId] = topCards(fresh.filter(p => p.product.groupIds.includes(Number(groupId))));
  }
  const payload = (groups: Record<string, Phase2Card[]>): Phase2Payload => ({ version: 1, updatedAt, groups });
  return {
    new: payload({ all: [], wear: topCards(fresh.filter(p => p.category === "wear")), goods: topCards(fresh.filter(p => p.category === "goods")), pre: topCards(fresh.filter(p => p.card.preorder)) }),
    ranking: payload({ all: topCards(ranked), wear: topCards(ranked.filter(p => p.category === "wear")), goods: topCards(ranked.filter(p => p.category === "goods")), pre: topCards(ranked.filter(p => p.card.preorder)) }),
    related: payload(related),
    stats,
  };
}
