/** Pure planning and verification only. This module cannot write to an API or DB. */
// @ts-expect-error Native Node TypeScript tests require the explicit .ts extension.
import { BRAND_MAPPINGS, GROUP_INTEGRATION_BATCH_LIMIT, PRICE_BANDS, PRICE_EXCLUSION_GROUP_ID } from "./config.ts";

type Row = Record<string, unknown>;
const PRICE_IDS = new Set<number>(PRICE_BANDS.map(band => band.groupId));
const BRAND_IDS = new Set<number>(BRAND_MAPPINGS.flatMap(mapping => [mapping.oldGroupId, mapping.newGroupId]));
const NEW_BRAND_IDS = new Set<number>(BRAND_MAPPINGS.map(mapping => mapping.newGroupId));
const PRICE_FIELDS = ["display_state", "sales_price", "sales_price_including_tax", "price", "members_price"] as const;

export type GroupIntegrationIssue = { field: string; code: string; productId?: number };
export class GroupIntegrationInputError extends Error {
  readonly code: string;
  readonly issues: readonly GroupIntegrationIssue[];
  constructor(issues: readonly GroupIntegrationIssue[]) {
    super(`Group integration input validation failed (${issues.length} issues)`);
    this.name = "GroupIntegrationInputError";
    this.code = "group_validation_failed";
    this.issues = issues;
  }
}

type Variant = { id: number; modelNumber: string | null; stocks: number | null };
type Product = {
  id: number;
  groups: number[];
  name: string;
  displayState: string;
  unlisted: boolean;
  grossPrice: number;
  salesPrice: number | null;
  regularPrice: number | null;
  membersPrice: number | null;
  stocks: number | null;
  managed: boolean;
  start: number | null;
  end: number | null;
  variants: Variant[];
};

export type GroupProductChange = {
  productId: number;
  evaluatedAt: string;
  needsUpdate: boolean;
  priceChanged: boolean;
  brandChanged: boolean;
  eligibleForPrice: boolean;
  priceExclusionReason: string | null;
  expectedPriceGroupId: number | null;
  beforeGroupIds: number[];
  expectedGroupIds: number[];
  requiredNewBrandIds: number[];
  missingNewBrandIds: number[];
  addedGroupIds: number[];
  removedGroupIds: number[];
};

export type BrandGroupCount = {
  oldGroupId: number;
  newGroupId: number;
  name: string;
  oldCount: number;
  newCount: number;
  missingNewIds: number[];
  newOnlyIds: number[];
  equal: boolean;
};

export type GroupIntegrationPlan = {
  evaluatedAt: string;
  scope: { publicProductCount: number; hydratedProductCount: number; brandGroupCount: number };
  pending: { price: number; brand: number; both: number; unique: number; brandAdditions: number };
  candidates: GroupProductChange[];
  batch: GroupProductChange[];
  /** Counts describe the public + old/new brand union, not an all-hidden scan. */
  priceGroupCounts: { groupId: number; actualCount: number; expectedCount: number; addCount: number; removeCount: number }[];
  brandGroupCounts: BrandGroupCount[];
  newOnlyIds: { oldGroupId: number; newGroupId: number; productIds: number[] }[];
  completed: boolean;
  completionStatus: "pending" | "completed" | "stopped_error";
};

export type GroupIntegrationPlanInput = {
  /** Full snapshots re-fetched by ids=, never group-filtered responses. */
  products: readonly unknown[];
  publicProductIds: readonly number[];
  /** All 38 old and new group keys must be present, including empty groups. */
  brandGroupMembers: Readonly<Record<string, readonly number[]>>;
  now: Date | string;
  /** May reduce a batch, never raise the approved maximum of 100. */
  limit?: number;
};

export type InventoryDifference = { field: string; before: number | null; after: number | null };
export type GroupUpdateVerification = {
  ok: boolean;
  status: "verified" | "inventory_reread_required" | "external_inventory_change" | "failed";
  checks: { a: boolean; b: boolean; c: boolean; d: boolean; e: boolean; f: boolean };
  failedChecks: string[];
  inventoryChanged: boolean;
  inventoryDifferences: InventoryDifference[];
};

function fail(field: string, code: string, productId?: number): never {
  throw new GroupIntegrationInputError([{ field, code, ...(productId === undefined ? {} : { productId }) }]);
}
function row(value: unknown, field: string, productId?: number): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail(field, "expected_object", productId);
  return value as Row;
}
function get(source: Row, name: string, prefix = "", productId?: number): unknown {
  if (!Object.hasOwn(source, name) || source[name] === undefined) return fail(`${prefix}${name}`, "missing_field", productId);
  return source[name];
}
function integer(value: unknown, field: string, minimum?: number, productId?: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || (minimum !== undefined && value < minimum)) return fail(field, "expected_safe_integer", productId);
  return value;
}
function nullableInteger(value: unknown, field: string, productId?: number): number | null {
  return value === null ? null : integer(value, field, undefined, productId);
}
function bool(value: unknown, field: string, productId?: number): boolean {
  if (typeof value !== "boolean") return fail(field, "expected_boolean", productId);
  return value;
}
function ids(value: unknown, field: string, productId?: number): number[] {
  if (!Array.isArray(value)) return fail(field, "expected_array", productId);
  const result = value.map((id, index) => integer(id, `${field}[${index}]`, 1, productId));
  if (new Set(result).size !== result.length) return fail(field, "duplicate_id", productId);
  return result;
}
function epoch(value: unknown, field: string, productId?: number): number | null {
  if (value === null) return null;
  const seconds = integer(value, field, 0, productId);
  if (seconds > 253402300799) return fail(field, "expected_epoch_seconds", productId);
  return seconds * 1000;
}
function instant(value: Date | string): { millis: number; iso: string } {
  if (!(value instanceof Date) && (typeof value !== "string" || !/(Z|[+-]\d{2}:\d{2})$/.test(value))) return fail("now", "explicit_timezone_required");
  const millis = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(millis)) return fail("now", "invalid_instant");
  return { millis, iso: new Date(millis).toISOString() };
}
function sorted(values: Iterable<number>): number[] { return [...values].sort((a, b) => a - b); }
function equalSet(left: readonly number[], right: readonly number[]): boolean {
  const r = new Set(right);
  return left.length === right.length && left.every(value => r.has(value));
}

function parseProduct(value: unknown): Product {
  const source = row(value, "product");
  const id = integer(get(source, "id"), "id", 1);
  const required = (key: string) => get(source, key, "", id);
  const name = required("name");
  if (typeof name !== "string" || name.trim().length === 0) return fail("name", "expected_nonempty_string", id);
  const displayState = required("display_state");
  if (typeof displayState !== "string" || !["showing", "hidden", "showing_for_members", "sale_for_members"].includes(displayState)) return fail("display_state", "unknown_display_state", id);
  const variantInput = required("variants");
  if (!Array.isArray(variantInput)) return fail("variants", "expected_array", id);
  const seen = new Set<number>();
  const variants = variantInput.map((value, index): Variant => {
    const prefix = `variants[${index}].`;
    const variant = row(value, `variants[${index}]`, id);
    const variantId = integer(get(variant, "id", prefix, id), `${prefix}id`, 1, id);
    if (seen.has(variantId)) return fail(`${prefix}id`, "duplicate_variant_id", id);
    seen.add(variantId);
    const modelNumber = get(variant, "model_number", prefix, id);
    if (modelNumber !== null && typeof modelNumber !== "string") return fail(`${prefix}model_number`, "expected_string_or_null", id);
    return { id: variantId, modelNumber, stocks: nullableInteger(get(variant, "stocks", prefix, id), `${prefix}stocks`, id) };
  });
  const managed = bool(required("stock_managed"), "stock_managed", id);
  const stocks = nullableInteger(required("stocks"), "stocks", id);
  if (managed && variants.length === 0 && stocks === null) return fail("stocks", "unknown_managed_stock", id);
  if (managed && variants.some(variant => variant.stocks === null)) return fail("variants.stocks", "unknown_managed_stock", id);
  const start = epoch(required("sale_start_date"), "sale_start_date", id);
  const end = epoch(required("sale_end_date"), "sale_end_date", id);
  if (start !== null && end !== null && start > end) return fail("sale_end_date", "reversed_publication_window", id);
  return {
    id, name, displayState, variants, managed, stocks, start, end,
    groups: ids(required("group_ids"), "group_ids", id),
    unlisted: bool(required("unlisted"), "unlisted", id),
    grossPrice: integer(required("sales_price_including_tax"), "sales_price_including_tax", undefined, id),
    salesPrice: nullableInteger(required("sales_price"), "sales_price", id),
    regularPrice: nullableInteger(required("price"), "price", id),
    membersPrice: nullableInteger(required("members_price"), "members_price", id),
  };
}

/** This deliberately does not share Phase2's image, variant-price or min/max gates. */
function priceExclusion(product: Product, now: number): string | null {
  if (product.displayState !== "showing") return "not_public";
  if (product.unlisted) return "unlisted";
  if (product.name.includes("福袋")) return "lucky_bag";
  if (product.groups.includes(PRICE_EXCLUSION_GROUP_ID)) return "excluded_group";
  if (product.grossPrice <= 0) return "nonpositive_gross_price";
  if ((product.start !== null && product.start > now) || (product.end !== null && product.end < now)) return "outside_publication_window";
  if (!product.managed) return null;
  if (product.variants.length > 0) return product.variants.some(variant => variant.stocks !== null && variant.stocks >= 1) ? null : "unavailable";
  return product.stocks !== null && product.stocks >= 1 ? null : "unavailable";
}

function expectedMemberships(before: readonly number[], priceGroupId: number | null): number[] {
  const result = before.filter(groupId => !PRICE_IDS.has(groupId));
  if (priceGroupId !== null) result.push(priceGroupId);
  for (const mapping of BRAND_MAPPINGS) {
    if (before.includes(mapping.oldGroupId) && !result.includes(mapping.newGroupId)) result.push(mapping.newGroupId);
  }
  return result;
}

function changeFor(product: Product, now: { millis: number; iso: string }): GroupProductChange {
  const reason = priceExclusion(product, now.millis);
  const expectedPriceGroupId = reason === null ? PRICE_BANDS.find(band => product.grossPrice >= band.minimum && (band.maximum === null || product.grossPrice <= band.maximum))?.groupId ?? null : null;
  if (reason === null && expectedPriceGroupId === null) return fail("sales_price_including_tax", "unclassified_price", product.id);
  const requiredNewBrandIds = BRAND_MAPPINGS.filter(mapping => product.groups.includes(mapping.oldGroupId)).map(mapping => mapping.newGroupId);
  const missingNewBrandIds = requiredNewBrandIds.filter(groupId => !product.groups.includes(groupId));
  const currentPriceIds = product.groups.filter(groupId => PRICE_IDS.has(groupId));
  const priceChanged = !equalSet(currentPriceIds, expectedPriceGroupId === null ? [] : [expectedPriceGroupId]);
  const expectedGroupIds = expectedMemberships(product.groups, expectedPriceGroupId);
  return {
    productId: product.id, evaluatedAt: now.iso, needsUpdate: priceChanged || missingNewBrandIds.length > 0,
    priceChanged, brandChanged: missingNewBrandIds.length > 0,
    eligibleForPrice: reason === null, priceExclusionReason: reason, expectedPriceGroupId,
    beforeGroupIds: [...product.groups], expectedGroupIds,
    requiredNewBrandIds, missingNewBrandIds,
    addedGroupIds: expectedGroupIds.filter(groupId => !product.groups.includes(groupId)),
    removedGroupIds: product.groups.filter(groupId => !expectedGroupIds.includes(groupId)),
  };
}

/** Re-run on the ids= snapshot immediately before each intended write. */
export function planProductGroupChange(product: unknown, options: { now: Date | string }): GroupProductChange {
  return changeFor(parseProduct(product), instant(options.now));
}

/** Its return value is the complete product payload: no prices, stock or other fields. */
export function toGroupUpdatePayload(change: GroupProductChange): { group_ids: number[] } {
  integer(change.productId, "productId", 1);
  const before = ids(change.beforeGroupIds, "beforeGroupIds", change.productId);
  const after = ids(change.expectedGroupIds, "expectedGroupIds", change.productId);
  if (change.expectedPriceGroupId !== null && !PRICE_IDS.has(change.expectedPriceGroupId)) return fail("expectedPriceGroupId", "unauthorized_price_group", change.productId);
  if (!equalSet(after, expectedMemberships(before, change.expectedPriceGroupId))) return fail("expectedGroupIds", "unauthorized_membership_change", change.productId);
  if (!change.needsUpdate || equalSet(before, after)) return fail("needsUpdate", "no_update_required", change.productId);
  return { group_ids: [...after] };
}

export function planGroupIntegration(input: GroupIntegrationPlanInput): GroupIntegrationPlan {
  const now = instant(input.now);
  const publicIds = ids(input.publicProductIds, "publicProductIds");
  const groupSource = row(input.brandGroupMembers, "brandGroupMembers");
  for (const key of Object.keys(groupSource)) {
    if (!/^[1-9]\d*$/.test(key) || !BRAND_IDS.has(Number(key))) return fail("brandGroupMembers", "unexpected_brand_group");
  }
  const groupMembers = new Map<number, number[]>();
  const scopeIds = new Set(publicIds);
  for (const groupId of BRAND_IDS) {
    const members = ids(get(groupSource, String(groupId), "brandGroupMembers."), `brandGroupMembers.${groupId}`);
    groupMembers.set(groupId, members);
    members.forEach(productId => scopeIds.add(productId));
  }
  if (!Array.isArray(input.products)) return fail("products", "expected_array");
  const byId = new Map<number, Product>();
  const issues: GroupIntegrationIssue[] = [];
  for (const raw of input.products) {
    try {
      const product = parseProduct(raw);
      if (byId.has(product.id)) fail("products.id", "duplicate_product_id", product.id);
      if (!scopeIds.has(product.id)) fail("products.id", "out_of_scope_product", product.id);
      byId.set(product.id, product);
    } catch (error) {
      if (!(error instanceof GroupIntegrationInputError)) throw error;
      issues.push(...error.issues);
    }
  }
  for (const productId of scopeIds) if (!byId.has(productId)) issues.push({ field: "products", code: "missing_hydrated_product", productId });
  if (issues.length > 0) throw new GroupIntegrationInputError(issues);
  // Collection may span minutes: do not plan using inconsistent old/new snapshots.
  for (const [groupId, members] of groupMembers) {
    const actual = [...byId.values()].filter(product => product.groups.includes(groupId)).map(product => product.id);
    if (!equalSet(members, actual)) issues.push({ field: `brandGroupMembers.${groupId}`, code: "snapshot_group_mismatch" });
  }
  if (issues.length > 0) throw new GroupIntegrationInputError(issues);
  const limit = input.limit === undefined ? GROUP_INTEGRATION_BATCH_LIMIT : integer(input.limit, "limit", 1);
  if (limit > GROUP_INTEGRATION_BATCH_LIMIT) return fail("limit", "approved_batch_limit_exceeded");
  const changes = [...byId.values()].map(product => changeFor(product, now));
  const candidates = changes.filter(change => change.needsUpdate).sort((a, b) => Number(b.priceChanged && b.brandChanged) - Number(a.priceChanged && a.brandChanged) || a.productId - b.productId);
  const pending = {
    price: candidates.filter(change => change.priceChanged).length,
    brand: candidates.filter(change => change.brandChanged).length,
    both: candidates.filter(change => change.priceChanged && change.brandChanged).length,
    unique: candidates.length,
    brandAdditions: candidates.reduce((sum, change) => sum + change.missingNewBrandIds.length, 0),
  };
  const priceGroupCounts = PRICE_BANDS.map(band => ({
    groupId: band.groupId,
    actualCount: changes.filter(change => change.beforeGroupIds.includes(band.groupId)).length,
    expectedCount: changes.filter(change => change.expectedPriceGroupId === band.groupId).length,
    addCount: candidates.filter(change => change.addedGroupIds.includes(band.groupId)).length,
    removeCount: candidates.filter(change => change.removedGroupIds.includes(band.groupId)).length,
  }));
  const brandGroupCounts = BRAND_MAPPINGS.map((mapping): BrandGroupCount => {
    const oldIds = groupMembers.get(mapping.oldGroupId)!;
    const newIds = groupMembers.get(mapping.newGroupId)!;
    const oldSet = new Set(oldIds), newSet = new Set(newIds);
    return { ...mapping, oldCount: oldIds.length, newCount: newIds.length,
      missingNewIds: sorted(oldIds.filter(id => !newSet.has(id))), newOnlyIds: sorted(newIds.filter(id => !oldSet.has(id))), equal: equalSet(oldIds, newIds) };
  });
  const setsEqual = brandGroupCounts.every(group => group.equal);
  const completed = pending.unique === 0 && setsEqual;
  return {
    evaluatedAt: now.iso,
    scope: { publicProductCount: publicIds.length, hydratedProductCount: byId.size, brandGroupCount: groupMembers.size },
    pending, candidates, batch: candidates.slice(0, limit), priceGroupCounts, brandGroupCounts,
    newOnlyIds: brandGroupCounts.filter(group => group.newOnlyIds.length > 0).map(group => ({ oldGroupId: group.oldGroupId, newGroupId: group.newGroupId, productIds: [...group.newOnlyIds] })),
    completed, completionStatus: completed ? "completed" : pending.unique > 0 ? "pending" : "stopped_error",
  };
}

function protectedValue(product: Product, field: typeof PRICE_FIELDS[number]): unknown {
  return ({ display_state: product.displayState, sales_price: product.salesPrice, sales_price_including_tax: product.grossPrice, price: product.regularPrice, members_price: product.membersPrice })[field];
}
function variantsMatch(before: Product, after: Product): boolean {
  if (before.variants.length !== after.variants.length) return false;
  const byId = new Map(after.variants.map(variant => [variant.id, variant.modelNumber]));
  return before.variants.every(variant => byId.has(variant.id) && byId.get(variant.id) === variant.modelNumber);
}
function inventoryDiff(before: Product, after: Product): InventoryDifference[] {
  const differences: InventoryDifference[] = [];
  if (before.stocks !== after.stocks) differences.push({ field: "stocks", before: before.stocks, after: after.stocks });
  const afterVariants = new Map(after.variants.map(variant => [variant.id, variant.stocks]));
  for (const variant of before.variants) {
    const stock = afterVariants.get(variant.id);
    if (stock !== undefined && stock !== variant.stocks) differences.push({ field: `variants[${variant.id}].stocks`, before: variant.stocks, after: stock });
  }
  return differences;
}

/** Verify a–f first; changed inventory requires a separate ids= reread before success. */
export function verifyGroupUpdate(beforeInput: unknown, afterInput: unknown, change: GroupProductChange, options: { inventoryReread?: unknown } = {}): GroupUpdateVerification {
  const before = parseProduct(beforeInput), after = parseProduct(afterInput);
  const recomputed = changeFor(before, instant(change.evaluatedAt));
  if (before.id !== change.productId || !equalSet(change.beforeGroupIds, before.groups) || !equalSet(change.expectedGroupIds, recomputed.expectedGroupIds) || change.expectedPriceGroupId !== recomputed.expectedPriceGroupId) return fail("change", "plan_snapshot_mismatch", before.id);
  toGroupUpdatePayload(change);
  const afterSet = new Set(after.groups), expectedSet = new Set(recomputed.expectedGroupIds);
  const checks = {
    a: before.groups.filter(groupId => !PRICE_IDS.has(groupId)).every(groupId => afterSet.has(groupId)),
    b: equalSet(after.groups.filter(groupId => PRICE_IDS.has(groupId)), recomputed.expectedPriceGroupId === null ? [] : [recomputed.expectedPriceGroupId]),
    c: recomputed.requiredNewBrandIds.every(groupId => afterSet.has(groupId)),
    d: after.groups.every(groupId => expectedSet.has(groupId)),
    e: PRICE_FIELDS.every(field => protectedValue(before, field) === protectedValue(after, field)),
    f: variantsMatch(before, after),
  };
  const failedChecks: string[] = (Object.keys(checks) as (keyof typeof checks)[]).filter(key => !checks[key]);
  if (after.id !== before.id) failedChecks.push("product_id");
  if (before.managed !== after.managed) failedChecks.push("stock_managed");
  const inventoryDifferences = inventoryDiff(before, after);
  const result = { checks, failedChecks, inventoryChanged: inventoryDifferences.length > 0, inventoryDifferences };
  if (failedChecks.length > 0) return { ...result, ok: false, status: "failed" };
  if (!result.inventoryChanged) return { ...result, ok: true, status: "verified" };
  if (options.inventoryReread === undefined) return { ...result, ok: false, status: "inventory_reread_required" };
  const reread = parseProduct(options.inventoryReread);
  if (reread.id !== after.id || reread.managed !== after.managed || !variantsMatch(after, reread) || inventoryDiff(after, reread).length > 0) {
    return { ...result, ok: false, status: "failed", failedChecks: [...result.failedChecks, "inventory_unstable"] };
  }
  return { ...result, ok: true, status: "external_inventory_change" };
}

/** Exported for callers that validate a proposed addition without handling names. */
export function isAuthorizedNewBrandGroup(groupId: number): boolean { return NEW_BRAND_IDS.has(groupId); }
