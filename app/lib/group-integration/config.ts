/** Fixed scope approved for the paused NOISEANDKISSES group integration. */
export const GROUP_INTEGRATION_ACCOUNT_ID = "PA01330949";
export const PRICE_PARENT_GROUP_ID = 3238716;
export const PRICE_EXCLUSION_GROUP_ID = 3171335;
export const GROUP_INTEGRATION_BATCH_LIMIT = 100;

export const PRICE_BANDS = [
  { groupId: 3238717, minimum: 1, maximum: 1000 },
  { groupId: 3238718, minimum: 1001, maximum: 3000 },
  { groupId: 3238719, minimum: 3001, maximum: 5000 },
  { groupId: 3238720, minimum: 5001, maximum: 10000 },
  { groupId: 3238721, minimum: 10001, maximum: null },
] as const;

export const BRAND_MAPPINGS = [
  { oldGroupId: 1716588, newGroupId: 3238948, name: "ACDC RAG" },
  { oldGroupId: 2635046, newGroupId: 3238949, name: "POWER TO THE PEOPLE" },
  { oldGroupId: 2587871, newGroupId: 3238950, name: "VISION STREET WEAR" },
  { oldGroupId: 1291984, newGroupId: 3238951, name: "XTS" },
  { oldGroupId: 2340495, newGroupId: 3238952, name: "FILA" },
  { oldGroupId: 2704650, newGroupId: 3238953, name: "Purple Cream" },
  { oldGroupId: 2991178, newGroupId: 3238954, name: "MYUUA" },
  { oldGroupId: 1232478, newGroupId: 3238955, name: "Socksmith" },
  { oldGroupId: 1716589, newGroupId: 3238956, name: "MISHKA" },
  { oldGroupId: 1456103, newGroupId: 3238957, name: "47" },
  { oldGroupId: 3047122, newGroupId: 3238958, name: "THRASHER" },
  { oldGroupId: 2549038, newGroupId: 3238959, name: "JAWBREAKER" },
  { oldGroupId: 1398824, newGroupId: 3238960, name: "MORPH8NE" },
  { oldGroupId: 1391723, newGroupId: 3238961, name: "Restyle.pl" },
  { oldGroupId: 2549578, newGroupId: 3238962, name: "Demonia" },
  { oldGroupId: 2456623, newGroupId: 3238963, name: "TRACY x NOIKISU" },
  { oldGroupId: 3000785, newGroupId: 3238964, name: "B Fresh Gear" },
  { oldGroupId: 3013676, newGroupId: 3238965, name: "PSYCHO NATION" },
  { oldGroupId: 3047123, newGroupId: 3238966, name: "TOY MACHINE" },
] as const;

/** Fetch these only through ids=, never use group-filtered group_ids for changes. */
export const GROUP_PRODUCT_FIELDS = [
  "id", "group_ids", "display_state", "unlisted", "sales_price",
  "sales_price_including_tax", "price", "members_price", "stocks", "stock_managed",
  "sale_start_date", "sale_end_date", "variants", "name",
] as const;
export const GROUP_VARIANT_FIELDS = ["id", "model_number", "stocks"] as const;
