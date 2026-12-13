import test from "node:test";
import assert from "node:assert/strict";

type EngineModule = typeof import("../app/lib/phase2/engine");
const { generatePhase2, Phase2InputError } = await import(new URL("../app/lib/phase2/engine.ts", import.meta.url).href) as EngineModule;

const NOW = "2026-12-12T06:00:00+09:00";
const NOW_SECONDS = Date.parse(NOW) / 1000;
const START_SECONDS = NOW_SECONDS - 7 * 24 * 60 * 60;
type Fixture = Record<string, unknown>;

function product(id = 1, overrides: Fixture = {}): Fixture {
  return {
    id, name: `商品${id}`, display_state: "showing", unlisted: false,
    category: { id_big: 2004927, id_small: 0 }, group_ids: [3236537],
    stock_managed: true, stocks: 2, options: [], variants: [],
    min_num: null, max_num: null, sale_start_date: null, sale_end_date: null,
    sales_price: 1000, sales_price_including_tax: 1100, price: null, tax_reduced: false,
    image_url: `https://images.example.test/${id}.jpg`, make_date: NOW_SECONDS - id,
    ...overrides,
  };
}

function sale(id = 1, productId = 1, quantity = 1, overrides: Fixture = {}): Fixture {
  return {
    id, make_date: NOW_SECONDS - 3600, canceled: false,
    details: [{ id: id * 100, product_id: productId, product_num: quantity, price_with_tax: 1100 }],
    ...overrides,
  };
}

function generate(products: Fixture[], sales: Fixture[] = [], extras: Partial<Parameters<typeof generatePhase2>[0]> = {}) {
  return generatePhase2({ products, sales, now: NOW, relatedGroupIds: [3236537, "1716588"], ...extras });
}

function ids(cards: { id: string }[]): string[] { return cards.map(c => c.id); }

test("one fixed instant is shared by all payloads; new.all uses the native product list", () => {
  const result = generate([product()], [sale()]);
  assert.equal(result.new.version, 1);
  assert.equal(result.new.updatedAt, "2026-12-11T21:00:00.000Z");
  assert.equal(result.ranking.updatedAt, result.new.updatedAt);
  assert.equal(result.related.updatedAt, result.new.updatedAt);
  assert.deepEqual(result.new.groups.all, []);
  assert.deepEqual(ids(result.ranking.groups.all), ["1"]);
  assert.equal(result.stats.eligibleProductCount, 1);
});

test("new groups are limited to twelve, sorted by registration then numeric ID descending", () => {
  const products = Array.from({ length: 15 }, (_, i) => product(i + 1, { make_date: NOW_SECONDS - 100 }));
  const result = generate(products.reverse());
  assert.deepEqual(ids(result.new.groups.wear), [15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4].map(String));
  const newer = generate([product(1, { make_date: NOW_SECONDS - 1 }), product(20, { make_date: NOW_SECONDS - 100 })]);
  assert.deepEqual(ids(newer.new.groups.wear), ["1", "20"]);
});

test("all agreed categories classify directly; unknown categories are reported and never guessed", () => {
  const wear = [2004927, 2978488, 2978490, 2978497, 2005065, 2004928];
  const goods = [2978498, 2005066, 2174523, 2005069];
  const result = generate([
    ...wear.map((id, i) => product(i + 1, { category: { id_big: id } })),
    ...goods.map((id, i) => product(i + 20, { category: { id_big: id } })),
    product(99, { category: null }),
  ], [sale(99, 99)]);
  assert.equal(result.new.groups.wear.length, 6);
  assert.equal(result.new.groups.goods.length, 4);
  assert.deepEqual(result.stats.unclassifiedProductIds, ["99"]);
  assert.deepEqual(ids(result.ranking.groups.all), ["99"]);
});

test("preorder classification uses the exact title marker and keeps distinct product IDs", () => {
  const result = generate([
    product(1, { name: "【予約】同じ商品", category: { id_big: 2978498 } }),
    product(2, { name: "【予約】同じ商品", category: { id_big: 2978498 } }),
    product(3, { name: "予約についての案内" }),
  ], [sale(1, 1), sale(2, 2), sale(3, 3)]);
  assert.deepEqual(ids(result.new.groups.pre), ["1", "2"]);
  assert.equal(result.new.groups.goods.length, 2);
  assert.deepEqual(ids(result.ranking.groups.pre), ["2", "1"]);
  assert.ok(result.new.groups.pre.every(p => p.preorder));
});

test("publication, purchase and image restrictions exclude known-ineligible products", () => {
  const cases: Fixture[] = [
    { display_state: "hidden" }, { display_state: "showing_for_members" }, { display_state: "sale_for_members" },
    { unlisted: true }, { sale_start_date: NOW_SECONDS + 1 }, { sale_end_date: NOW_SECONDS - 1 },
    { name: "2027福袋" }, { name: "無料ノベルティ", sales_price_including_tax: 0 },
    { image_url: null }, { image_url: "http://images.example.test/x.jpg" },
    { image_url: "https://password:secret@example.test/x.jpg" }, { stocks: 0 },
    { min_num: 3, stocks: 2 }, { min_num: 3, max_num: 2, stocks: 5 },
  ];
  const result = generate([...cases.map((v, i) => product(i + 1, v)), product(100, { name: "ノベルティデザインTシャツ" })]);
  assert.deepEqual(ids(result.new.groups.wear), ["100"]);
  assert.equal(result.stats.excludedProductCount, cases.length);
});

test("soldout_display never determines purchase availability; unmanaged stock can be zero", () => {
  const result = generate([
    product(1, { soldout_display: false, stocks: 2 }),
    product(2, { soldout_display: true, stocks: 0 }),
    product(3, { stock_managed: false, stocks: null }),
    product(4, { stock_managed: false, stocks: 0 }),
  ]);
  assert.deepEqual(ids(result.new.groups.wear), ["1", "3", "4"]);
});

test("an available variant must meet minimum quantity and have positive tax-inclusive price", () => {
  const options = [{ id: 1, values: ["M", "L"] }];
  const variants = [
    { id: 1, product_id: 1, stocks: 1, option_price_including_tax: 1100 },
    { id: 2, product_id: 1, stocks: 2, option_price_including_tax: 1200 },
  ];
  const valid = generate([product(1, { options, variants, stocks: null, min_num: 2 })]);
  assert.equal(valid.stats.eligibleProductCount, 1);
  assert.equal(valid.new.groups.wear[0].price, 1100, "existing product-level card price is retained");
  const unavailable = generate([product(1, { options, variants: variants.map(v => ({ ...v, stocks: 1 })), stocks: 50, min_num: 2 })]);
  assert.equal(unavailable.stats.eligibleProductCount, 0, "parent stock does not override exhausted variants");
  const free = generate([product(1, { options, variants: variants.map(v => ({ ...v, option_price_including_tax: 0 })), stocks: null })]);
  assert.equal(free.stats.eligibleProductCount, 0);
});

test("unknown required data aborts the entire batch and reports safe field locations", () => {
  const missing = product(1);
  delete missing.stock_managed;
  const badMaximum = product(2, { max_num: 0, name: "PRIVATE_PRODUCT_TEXT" });
  assert.throws(() => generate([missing, badMaximum]), error => {
    assert.ok(error instanceof Phase2InputError);
    assert.equal(error.issues.length, 2);
    assert.deepEqual(error.issues.map(i => i.code), ["missing_field", "zero_maximum_unconfirmed"]);
    assert.ok(!JSON.stringify(error).includes("PRIVATE_PRODUCT_TEXT"));
    return true;
  });
});

test("nullable optional facts differ from missing or incorrectly typed required facts", () => {
  const invalidProducts = [
    product(1, { stocks: null }),
    product(1, { options: [{ values: ["M"] }], variants: [] }),
    product(1, { options: [{ values: ["M"] }], variants: [{ id: 1, stocks: null, option_price_including_tax: 1100 }] }),
    product(1, { stocks: "2" }), product(1, { make_date: NOW_SECONDS * 1000 }),
  ];
  for (const p of invalidProducts) assert.throws(() => generate([p]), Phase2InputError);
  assert.equal(generate([product(1, { category: null, price: null, sales_price: null })]).stats.eligibleProductCount, 1);
});

test("quantity ranking excludes cancellation/free lines and uses the fixed half-open seven-day window", () => {
  const products = [product(1), product(2), product(3, { name: "【予約】商品3" })];
  const result = generate(products, [
    sale(1, 1, 2), sale(2, 1, 3), sale(3, 2, 5),
    sale(4, 3, 999, { canceled: true }),
    sale(5, 3, 999, { details: [{ id: 500, product_id: 3, product_num: 999, price_with_tax: 0 }] }),
    sale(6, 3, 1, { make_date: START_SECONDS }),
    sale(7, 3, 999, { make_date: START_SECONDS - 1 }),
    sale(8, 3, 999, { make_date: NOW_SECONDS }),
  ]);
  assert.deepEqual(ids(result.ranking.groups.all), ["2", "1", "3"]);
  assert.equal(result.stats.canceledSaleCount, 1);
  assert.equal(result.stats.freeDetailCount, 1);
  assert.equal(result.stats.outsideWindowSaleCount, 2);
  assert.equal(result.stats.countedDetailCount, 4);
});

test("all ranking groups are capped; currently unavailable products and zero-sale products stay out", () => {
  const products = Array.from({ length: 16 }, (_, i) => product(i + 1, { name: `【予約】商品${i + 1}` }));
  products.push(product(99, { stocks: 0 }), product(100));
  const sales = [...Array.from({ length: 16 }, (_, i) => sale(i + 1, i + 1)), sale(99, 99, 10000)];
  const result = generate(products, sales);
  assert.equal(result.ranking.groups.all.length, 12);
  assert.equal(result.ranking.groups.wear.length, 12);
  assert.equal(result.ranking.groups.pre.length, 12);
  assert.deepEqual(ids(result.ranking.groups.all), [16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5].map(String));
  assert.equal(result.stats.unmatchedProductDetailCount, 1);
});

test("zero-quantity lines contribute no ranking units while the rest of the sale is retained", () => {
  const result = generate([product(1), product(2)], [sale(1, 1, 1, {
    details: [
      { id: 101, product_id: 2, product_num: 0, price_with_tax: 1100 },
      { id: 102, product_id: 1, product_num: 2, price_with_tax: 1100 },
    ],
  }), sale(2, 2, 0, { canceled: true })]);
  assert.deepEqual(ids(result.ranking.groups.all), ["1"]);
  assert.equal(result.stats.countedDetailCount, 1);
  assert.equal(result.stats.canceledSaleCount, 1);
  for (const product_num of [-1, 0.5, "0", null]) {
    assert.throws(() => generate([product()], [sale(1, 1, 1, {
      details: [{ id: 100, product_id: 1, product_num, price_with_tax: 1100 }],
    })]), Phase2InputError);
  }
});

test("duplicate products, sale identities, or detail IDs fail closed instead of silently deduplicating", () => {
  assert.throws(() => generate([product(), product()]), Phase2InputError);
  assert.throws(() => generate([product()], [sale(), sale()]), Phase2InputError);
  assert.throws(() => generate([product()], [sale(), sale(2, 1, 1, { details: [{ id: 100, product_id: 1, product_num: 1, price_with_tax: 1100 }] })]), Phase2InputError);
  const split = generate([product()], [
    sale(1, 1, 2, { segment: { id: 1 } }),
    sale(1, 1, 3, { segment: { id: 2 }, details: [{ id: 101, product_id: 1, product_num: 3, price_with_tax: 1100 }] }),
  ]);
  assert.equal(split.stats.includedSaleCount, 2);
  assert.equal(split.stats.countedDetailCount, 2);
});

test("related groups use actual memberships, keep empty allowlisted groups, and contain each PID once", () => {
  const products = Array.from({ length: 14 }, (_, i) => product(i + 1, { group_ids: [3236537, 3236537, 999999] }));
  const result = generate(products, [], { relatedGroupIds: [3236537, "1716588", 3236537] });
  assert.deepEqual(Object.keys(result.related.groups).sort(), ["1716588", "3236537"]);
  assert.equal(result.related.groups["3236537"].length, 12);
  assert.equal(new Set(ids(result.related.groups["3236537"])).size, 12);
  assert.deepEqual(result.related.groups["1716588"], []);
  assert.equal(result.related.groups["999999"], undefined);
});

test("only allowed card fields leave the engine, and neither raw orders nor product internals are mutated", () => {
  const p = product(1, { cost: 123, memo: "PRIVATE_INTERNAL_NOTE" });
  const s = sale(1, 1, 1, {
    customer: { name: "PRIVATE_CUSTOMER", mail: "private@example.test" },
    details: [{ id: 100, product_id: 1, product_num: 1, price_with_tax: 1100, customizations: [{ value: "PRIVATE_ENGRAVING" }] }],
  });
  const before = JSON.stringify([p, s]);
  const result = generate([p], [s]);
  assert.equal(JSON.stringify([p, s]), before);
  assert.deepEqual(Object.keys(result.ranking.groups.all[0]).sort(), ["id", "image", "name", "preorder", "price", "regularPrice"]);
  assert.ok(!JSON.stringify(result).includes("PRIVATE_"));
  assert.ok(!JSON.stringify(result).includes("private@example.test"));
});

test("regularPrice is null without verified shop tax settings or when the current-price check fails", () => {
  const p = product(1, { price: 2000 });
  assert.equal(generate([p]).new.groups.wear[0].regularPrice, null);
  const shop = { tax_type: "excluded", tax: 10, reduce_tax_rate: 8, tax_rounding_method: "round_down" };
  assert.equal(generate([p], [], { shop }).new.groups.wear[0].regularPrice, 2200);
  assert.equal(generate([product(1, { price: 2000, sales_price_including_tax: 1099 })], [], { shop }).new.groups.wear[0].regularPrice, null);
  assert.equal(generate([product(1, { price: 1000 })], [], { shop }).new.groups.wear[0].regularPrice, null);
  assert.equal(generate([p], [], { shop: { ...shop, tax_rounding_method: "unknown" } }).new.groups.wear[0].regularPrice, null);
});

test("verified inclusive tax, reduced tax and all three rounding rules preserve exact integer prices", () => {
  const inclusive = { tax_type: "included", tax: 10, reduce_tax_rate: 8, tax_rounding_method: "round_down" };
  assert.equal(generate([product(1, { sales_price: 1100, price: 2000 })], [], { shop: inclusive }).new.groups.wear[0].regularPrice, 2000);
  for (const [rounding, salePrice, regular] of [
    ["round_down", 108, 218], ["round_off", 108, 218], ["round_up", 108, 219],
  ] as const) {
    const shop = { tax_type: "excluded", tax: 10, reduce_tax_rate: 8, tax_rounding_method: rounding };
    const p = product(1, { sales_price: 100, sales_price_including_tax: salePrice, price: 202, tax_reduced: true });
    assert.equal(generate([p], [], { shop }).new.groups.wear[0].regularPrice, regular);
  }
  const rounded = { tax_type: "excluded", tax: 10, reduce_tax_rate: 8, tax_rounding_method: "round_off" };
  assert.equal(generate([product(1, { sales_price: 105, sales_price_including_tax: 116, price: 205 })], [], { shop: rounded }).new.groups.wear[0].regularPrice, 226);
});

test("invalid time, unknown counts and arithmetic overflow cannot produce a payload", () => {
  assert.throws(() => generate([product()], [], { now: "2026-12-12T06:00:00" }), Phase2InputError);
  assert.throws(() => generate([product()], [], { now: new Date("invalid") }), Phase2InputError);
  assert.throws(() => generate([product()], [sale(1, 1, -1)]), Phase2InputError);
  assert.throws(() => generate([product()], [sale(1, 1, Number.MAX_SAFE_INTEGER), sale(2, 1, 1)]), Phase2InputError);
  const missing = sale(); delete missing.canceled;
  assert.throws(() => generate([product()], [missing]), Phase2InputError);
});
