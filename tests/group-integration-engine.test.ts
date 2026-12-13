import test from "node:test";
import assert from "node:assert/strict";

type Engine = typeof import("../app/lib/group-integration/engine");
type Config = typeof import("../app/lib/group-integration/config");
const { planGroupIntegration, planProductGroupChange, toGroupUpdatePayload, verifyGroupUpdate, GroupIntegrationInputError } = await import(new URL("../app/lib/group-integration/engine.ts", import.meta.url).href) as Engine;
const { BRAND_MAPPINGS, PRICE_BANDS, PRICE_PARENT_GROUP_ID } = await import(new URL("../app/lib/group-integration/config.ts", import.meta.url).href) as Config;

type Row = Record<string, unknown>;
const NOW = "2026-12-13T09:30:00+09:00";
const NOW_SECONDS = Date.parse(NOW) / 1000;
const OLD = 1716588, NEW = 3238948;

function product(id = 1, overrides: Row = {}): Row {
  return {
    id, name: `商品${id}`, group_ids: [], display_state: "showing", unlisted: false,
    sales_price: 1000, sales_price_including_tax: 1100, price: null, members_price: null,
    stocks: 2, stock_managed: true, sale_start_date: null, sale_end_date: null, variants: [],
    ...overrides,
  };
}
function variant(id = 10, stocks: number | null = 1, model: string | null = "SKU-M"): Row {
  return { id, stocks, model_number: model };
}
function brandMembers(products: Row[]): Record<string, number[]> {
  const members: Record<string, number[]> = {};
  for (const mapping of BRAND_MAPPINGS) for (const groupId of [mapping.oldGroupId, mapping.newGroupId]) {
    members[String(groupId)] = products.filter(p => (p.group_ids as number[]).includes(groupId)).map(p => p.id as number);
  }
  return members;
}
function plan(products: Row[], overrides: Partial<Parameters<typeof planGroupIntegration>[0]> = {}) {
  return planGroupIntegration({ products, publicProductIds: products.filter(p => p.display_state === "showing").map(p => p.id as number), brandGroupMembers: brandMembers(products), now: NOW, ...overrides });
}
function change(p: Row) { return planProductGroupChange(p, { now: NOW }); }
function updated(p: Row, extra: Row = {}): Row {
  return { ...p, group_ids: change(p).expectedGroupIds, ...extra };
}

test("fixed configuration has exactly the authorized five price children and nineteen brand mappings", () => {
  assert.deepEqual(PRICE_BANDS.map(b => b.groupId), [3238717, 3238718, 3238719, 3238720, 3238721]);
  assert.equal(BRAND_MAPPINGS.length, 19);
  assert.equal(new Set(BRAND_MAPPINGS.map(m => m.oldGroupId)).size, 19);
  assert.deepEqual(BRAND_MAPPINGS.map(m => m.newGroupId), Array.from({ length: 19 }, (_, i) => 3238948 + i));
  assert.deepEqual(BRAND_MAPPINGS.map(m => m.oldGroupId), [1716588, 2635046, 2587871, 1291984, 2340495, 2704650, 2991178, 1232478, 1716589, 1456103, 3047122, 2549038, 1398824, 1391723, 2549578, 2456623, 3000785, 3013676, 3047123]);
});

test("every inclusive gross price boundary chooses exactly the approved child", () => {
  const cases = [[-1, null], [0, null], [1, 3238717], [1000, 3238717], [1001, 3238718], [3000, 3238718], [3001, 3238719], [5000, 3238719], [5001, 3238720], [10000, 3238720], [10001, 3238721], [99999999, 3238721]] as const;
  for (const [gross, expected] of cases) {
    const result = change(product(1, { sales_price_including_tax: gross }));
    assert.equal(result.expectedPriceGroupId, expected, `gross ${gross}`);
    assert.deepEqual(result.expectedGroupIds, expected === null ? [] : [expected]);
  }
});

test("price eligibility follows only the authorized conditions, without Phase2 display gates", () => {
  const cases: Row[] = [
    { display_state: "hidden" }, { display_state: "showing_for_members" }, { display_state: "sale_for_members" },
    { unlisted: true }, { name: "2027福袋" }, { group_ids: [3171335, 3238717] },
    { sales_price_including_tax: 0 }, { sale_start_date: NOW_SECONDS + 1 }, { sale_end_date: NOW_SECONDS - 1 }, { stocks: 0 },
  ];
  for (const overrides of cases) assert.equal(change(product(1, overrides)).expectedPriceGroupId, null);
  assert.equal(change(product(1, { image_url: null, min_num: 99, max_num: 0, stocks: 1, soldout_display: false })).expectedPriceGroupId, 3238718);
  assert.equal(change(product(1, { sale_start_date: NOW_SECONDS, sale_end_date: NOW_SECONDS })).expectedPriceGroupId, 3238718);
});

test("unmanaged stock is purchasable; variants override parent stock and need only one physical unit", () => {
  assert.equal(change(product(1, { stock_managed: false, stocks: null })).eligibleForPrice, true);
  assert.equal(change(product(1, { stock_managed: false, stocks: 0, variants: [variant(10, null)] })).eligibleForPrice, true);
  assert.equal(change(product(1, { stocks: 100, variants: [variant(10, 0), variant(11, -1)] })).eligibleForPrice, false);
  assert.equal(change(product(1, { stocks: null, min_num: 9, variants: [{ ...variant(10, 0), option_price_including_tax: 0 }, { ...variant(11, 1), option_price_including_tax: 0 }] })).eligibleForPrice, true);
});

test("obsolete price children are the only removable memberships; old brands and parent remain", () => {
  const before = product(1, { group_ids: [777, OLD, PRICE_PARENT_GROUP_ID, 3238717, 3238720, 3238966] });
  const result = change(before);
  assert.deepEqual(result.removedGroupIds, [3238717, 3238720]);
  assert.deepEqual(result.addedGroupIds, [3238718, NEW]);
  assert.deepEqual(result.expectedGroupIds, [777, OLD, PRICE_PARENT_GROUP_ID, 3238966, 3238718, NEW]);
  assert.ok(!change(product()).expectedGroupIds.includes(PRICE_PARENT_GROUP_ID), "parent is never newly added");
  const excluded = change(product(1, { display_state: "hidden", group_ids: [777, OLD, 3238718] }));
  assert.deepEqual(excluded.expectedGroupIds, [777, OLD, NEW], "brand additions apply even when price-ineligible");
});

test("multiple old brands share one product update and existing new-only brands are preserved", () => {
  const before = product(1, { group_ids: [OLD, 2635046, 3238966] });
  const result = change(before);
  assert.deepEqual(result.missingNewBrandIds, [3238948, 3238949]);
  assert.ok(result.expectedGroupIds.includes(3238966));
  assert.deepEqual(result.removedGroupIds, []);
  const all = plan([before]);
  assert.deepEqual(all.pending, { price: 1, brand: 1, both: 1, unique: 1, brandAdditions: 2 });
});

test("the complete update payload has only group_ids and rejects unauthorized additions or deletions", () => {
  const result = change(product(1, { group_ids: [OLD, 777] }));
  const payload = toGroupUpdatePayload(result);
  assert.deepEqual(Object.keys(payload), ["group_ids"]);
  assert.deepEqual(payload.group_ids, result.expectedGroupIds);
  assert.throws(() => toGroupUpdatePayload({ ...result, expectedGroupIds: [...result.expectedGroupIds, 888] }), GroupIntegrationInputError);
  assert.throws(() => toGroupUpdatePayload({ ...result, expectedGroupIds: result.expectedGroupIds.filter(id => id !== OLD) }), GroupIntegrationInputError);
  assert.throws(() => toGroupUpdatePayload({ ...result, expectedGroupIds: [...result.expectedGroupIds, PRICE_PARENT_GROUP_ID] }), GroupIntegrationInputError);
});

test("a fresh snapshot can cancel a pending update or recalculate a changed price", () => {
  const earlier = product(1, { group_ids: [OLD] });
  const latestDone = updated(earlier);
  assert.equal(change(latestDone).needsUpdate, false);
  assert.throws(() => toGroupUpdatePayload(change(latestDone)), GroupIntegrationInputError);
  const latestPrice = { ...earlier, sales_price_including_tax: 10001 };
  assert.equal(change(latestPrice).expectedPriceGroupId, 3238721);
});

test("merged candidates prioritize both kinds, then numeric PID ascending, at most one entry per PID", () => {
  const products = [
    product(20, { group_ids: [OLD] }),
    product(2, { group_ids: [] }),
    product(3, { group_ids: [OLD, 3238718] }),
    product(10, { group_ids: [2635046] }),
    product(1, { group_ids: [3238718] }),
  ];
  const result = plan(products);
  assert.deepEqual(result.candidates.map(c => c.productId), [10, 20, 2, 3]);
  assert.deepEqual(result.pending, { price: 3, brand: 3, both: 2, unique: 4, brandAdditions: 3 });
  assert.equal(result.priceGroupCounts.find(g => g.groupId === 3238718)?.actualCount, 2);
  assert.equal(result.priceGroupCounts.find(g => g.groupId === 3238718)?.expectedCount, 5);
});

test("batch limits are hard capped at 100 while full pending counts remain available", () => {
  const products = Array.from({ length: 125 }, (_, i) => product(125 - i, { group_ids: [OLD] }));
  const result = plan(products);
  assert.equal(result.pending.unique, 125);
  assert.equal(result.batch.length, 100);
  assert.deepEqual(result.batch.map(c => c.productId), Array.from({ length: 100 }, (_, i) => i + 1));
  assert.equal(plan(products, { limit: 7 }).batch.length, 7);
  for (const limit of [0, -1, 101, 1.5]) assert.throws(() => plan(products, { limit }), GroupIntegrationInputError);
});

test("the hydrated scope is exactly public IDs union every old/new brand ID", () => {
  const products = [product(1), product(2, { display_state: "hidden", group_ids: [OLD] }), product(3, { unlisted: true, group_ids: [NEW] })];
  const result = plan(products, { publicProductIds: [1] });
  assert.deepEqual(result.scope, { publicProductCount: 1, hydratedProductCount: 3, brandGroupCount: 38 });
  assert.ok(result.candidates.some(c => c.productId === 2 && c.brandChanged));
  const members = brandMembers(products);
  assert.throws(() => plan(products.slice(0, 1), { brandGroupMembers: members, publicProductIds: [1] }), GroupIntegrationInputError);
  assert.throws(() => plan([...products, product(9, { display_state: "hidden" })], { publicProductIds: [1], brandGroupMembers: members }), GroupIntegrationInputError);
});

test("missing or duplicate IDs and incomplete group sets fail before any plan is returned", () => {
  const p = product(1, { group_ids: [OLD] });
  const groups = brandMembers([p]);
  delete groups[String(NEW)];
  assert.throws(() => plan([p], { brandGroupMembers: groups }), GroupIntegrationInputError);
  assert.throws(() => plan([p], { publicProductIds: [1, 1] }), GroupIntegrationInputError);
  assert.throws(() => plan([p, p], { publicProductIds: [1], brandGroupMembers: brandMembers([p]) }), GroupIntegrationInputError);
  const duplicate = brandMembers([p]); duplicate[String(OLD)] = [1, 1];
  assert.throws(() => plan([p], { brandGroupMembers: duplicate }), GroupIntegrationInputError);
  const extra = { ...brandMembers([p]), "888": [] };
  assert.throws(() => plan([p], { brandGroupMembers: extra }), GroupIntegrationInputError);
});

test("filtered or stale membership snapshots cannot become authoritative update input", () => {
  const complete = product(1, { group_ids: [OLD, 2635046, 777] });
  const groups = brandMembers([complete]);
  const filtered = { ...complete, group_ids: [OLD] };
  assert.throws(() => plan([filtered], { brandGroupMembers: groups }), error => {
    assert.ok(error instanceof GroupIntegrationInputError);
    assert.ok(error.issues.some(issue => issue.code === "snapshot_group_mismatch"));
    return true;
  });
  assert.throws(() => plan([complete], { brandGroupMembers: brandMembers([product(1)]) }), GroupIntegrationInputError);
});

test("completion requires zero price pending and exact equality of all nineteen ID sets", () => {
  const exact = product(1, { group_ids: [OLD, NEW, 3238718] });
  const result = plan([exact]);
  assert.equal(result.completed, true);
  assert.equal(result.completionStatus, "completed");
  assert.ok(result.brandGroupCounts.every(g => g.equal));
  const pricePending = plan([product(1, { group_ids: [OLD, NEW] })]);
  assert.equal(pricePending.completed, false);
  assert.equal(pricePending.completionStatus, "pending");
});

test("new-only IDs remain untouched and prevent successful final completion", () => {
  const p = product(1, { group_ids: [NEW, 3238718] });
  const result = plan([p]);
  assert.equal(result.pending.unique, 0);
  assert.deepEqual(result.newOnlyIds, [{ oldGroupId: OLD, newGroupId: NEW, productIds: [1] }]);
  assert.equal(result.completed, false);
  assert.equal(result.completionStatus, "stopped_error");
  assert.ok(change(p).expectedGroupIds.includes(NEW));
  const missing = plan([product(1, { group_ids: [OLD, 3238718] })]);
  assert.deepEqual(missing.brandGroupCounts[0].missingNewIds, [1]);
  assert.equal(missing.completionStatus, "pending");
});

test("verification checks a–d independently: preserve memberships, exact price, new brands, no extras", () => {
  const before = product(1, { group_ids: [OLD, 777, PRICE_PARENT_GROUP_ID, 3238717] });
  const changePlan = change(before), after = updated(before);
  const valid = verifyGroupUpdate(before, after, changePlan);
  assert.equal(valid.status, "verified");
  assert.equal(valid.ok, true);
  for (const [groupIds, expectedCheck] of [
    [(after.group_ids as number[]).filter(id => id !== 777), "a"],
    [(after.group_ids as number[]).filter(id => id !== 3238718), "b"],
    [(after.group_ids as number[]).filter(id => id !== NEW), "c"],
    [[...(after.group_ids as number[]), 999999], "d"],
  ] as const) {
    const result = verifyGroupUpdate(before, { ...after, group_ids: [...groupIds] }, changePlan);
    assert.equal(result.status, "failed");
    assert.ok(result.failedChecks.includes(expectedCheck));
  }
});

test("verification e protects display state and all four exact price fields", () => {
  const before = product(1, { group_ids: [OLD] });
  const after = updated(before), changePlan = change(before);
  for (const override of [
    { display_state: "hidden" }, { sales_price: 999 }, { sales_price_including_tax: 1099 },
    { price: 2000 }, { members_price: 900 },
  ]) {
    const result = verifyGroupUpdate(before, { ...after, ...override }, changePlan);
    assert.equal(result.ok, false);
    assert.ok(result.failedChecks.includes("e"));
  }
});

test("verification f compares variant count and model numbers by stable variant ID, not response order", () => {
  const before = product(1, { stocks: null, variants: [variant(10, 2, "M"), variant(11, 3, "L")] });
  const changePlan = change(before), after = updated(before);
  assert.equal(verifyGroupUpdate(before, { ...after, variants: [variant(11, 3, "L"), variant(10, 2, "M")] }, changePlan).ok, true);
  for (const variants of [[variant(10, 2, "CHANGED"), variant(11, 3, "L")], [variant(10, 2, "M")], [variant(10, 2, "M"), variant(12, 3, "L")]]) {
    const result = verifyGroupUpdate(before, { ...after, variants }, changePlan);
    assert.equal(result.status, "failed");
    assert.ok(result.failedChecks.includes("f"));
  }
});

test("changed inventory remains unverified until a separate stable reread confirms an external change", () => {
  const before = product(1, { stocks: null, variants: [variant(10, 2)] });
  const changePlan = change(before), after = updated(before, { variants: [variant(10, 1)] });
  const needsRead = verifyGroupUpdate(before, after, changePlan);
  assert.equal(needsRead.ok, false);
  assert.equal(needsRead.status, "inventory_reread_required");
  assert.deepEqual(needsRead.inventoryDifferences, [{ field: "variants[10].stocks", before: 2, after: 1 }]);
  const stable = verifyGroupUpdate(before, after, changePlan, { inventoryReread: { ...after } });
  assert.equal(stable.ok, true);
  assert.equal(stable.status, "external_inventory_change");
  const unstable = verifyGroupUpdate(before, after, changePlan, { inventoryReread: { ...after, variants: [variant(10, 0)] } });
  assert.equal(unstable.status, "failed");
  assert.ok(unstable.failedChecks.includes("inventory_unstable"));
});

test("top-level inventory changes also require reread; stock policy changes cannot pass as ordinary stock", () => {
  const before = product(), changePlan = change(before);
  const after = updated(before, { stocks: 1 });
  assert.equal(verifyGroupUpdate(before, after, changePlan).status, "inventory_reread_required");
  assert.equal(verifyGroupUpdate(before, after, changePlan, { inventoryReread: after }).status, "external_inventory_change");
  const policy = verifyGroupUpdate(before, updated(before, { stock_managed: false }), changePlan);
  assert.equal(policy.ok, false);
  assert.ok(policy.failedChecks.includes("stock_managed"));
});

test("verification refuses a plan tied to an earlier snapshot or a different product", () => {
  const before = product(1, { group_ids: [OLD] }), changePlan = change(before);
  assert.throws(() => verifyGroupUpdate({ ...before, group_ids: [OLD, 777] }, updated(before), changePlan), GroupIntegrationInputError);
  const wrongId = verifyGroupUpdate(before, { ...updated(before), id: 2 }, changePlan);
  assert.equal(wrongId.ok, false);
  assert.ok(wrongId.failedChecks.includes("product_id"));
  assert.throws(() => verifyGroupUpdate(before, updated(before), { ...changePlan, expectedPriceGroupId: 3238721 }), GroupIntegrationInputError);
});

test("mandatory missing, ambiguous and wrongly typed facts abort planning with no raw data in errors", () => {
  const missing = product(1, { name: "PRIVATE_NAME", memo: "PRIVATE_NOTE" }); delete missing.unlisted;
  assert.throws(() => change(missing), error => {
    assert.ok(error instanceof GroupIntegrationInputError);
    assert.ok(!JSON.stringify(error).includes("PRIVATE_"));
    assert.equal(error.issues[0].field, "unlisted");
    return true;
  });
  for (const p of [
    product(1, { stocks: null }), product(1, { stocks: "1" }),
    product(1, { sales_price_including_tax: null }), product(1, { sales_price_including_tax: 1.2 }),
    product(1, { variants: [{ id: 10, stocks: 1 }] }), product(1, { variants: [variant(10, null)] }),
    product(1, { sale_start_date: NOW_SECONDS * 1000 }), product(1, { group_ids: [OLD, OLD] }),
    product(1, { sale_start_date: NOW_SECONDS, sale_end_date: NOW_SECONDS - 1 }),
  ]) assert.throws(() => change(p), GroupIntegrationInputError);
  assert.throws(() => plan([product()], { now: "2026-12-13T09:30:00" }), GroupIntegrationInputError);
});

test("planning and payload creation keep inputs intact and never export unrelated product data", () => {
  const p = product(1, { group_ids: [OLD], name: "PRIVATE_NAME", memo: "PRIVATE_NOTE", customer: { mail: "private@example.test" }, expl: "PRIVATE_DESCRIPTION" });
  const source = JSON.stringify(p);
  const result = plan([p]);
  const payload = toGroupUpdatePayload(result.batch[0]);
  payload.group_ids.push(888);
  assert.equal(JSON.stringify(p), source);
  assert.ok(!result.batch[0].expectedGroupIds.includes(888));
  assert.ok(!JSON.stringify(result).includes("PRIVATE_"));
  assert.ok(!JSON.stringify(result).includes("private@example.test"));
});
