# Group migration inventory (2026-12-23)

Read-only first step: authenticated POST /api/phase2/groups/audit. Uses the current product credential and the existing internal Phase2 authorization. All ColorMe requests use GET only. No cron or group mutations. The JSON update route and existing cron are unchanged.

Start with {"pages":1} for API validation; then use {"at":<returned ISO date>,"offset":<nextOffset>,"total":<returned total>,"pages":40} to continue. Each chunk checks total, exact offsets, length, duplicate product IDs, expected shop, and three representative direct-detail group memberships. Across chunks check unique IDs, identical total and snapshot time, no gaps, and final count=total before using the audit. Never treat the list response as the source for an actual PUT; re-fetch the individual product immediately before writing. Stop on any discrepancy and discard the incomplete inventory. Use only an authenticated server request, not a browser or public front end.

Public, purchasable, positive-price products in the 10 store categories are classified on the tax-inclusive selling price; hidden/soldout/zero-price/lucky bags/member giveaway group are excluded. Variant price band conflicts or ambiguous fields are marked blocked rather than changed. All 19 brand migrations include hidden products; only add new memberships, never remove old. The audit calculates candidate changes but does not perform them. The price parent group is untouched. Review ambiguities and actual counts before designing the writer. The old nk_ops records remain unchanged.

Unit tests: npm run test:group-audit. Runtime validation must be done with production API read access after deployment; no product mutation is included in this change.
