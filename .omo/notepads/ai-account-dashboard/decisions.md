# decisions

- Enforce hybrid trust boundary: web/app layer never stores raw cookies/tokens; collectors emit only normalized metrics.
- Include PRIMARY collectors T29/T30 before fallback path T17.
- Final dashboard surface should prioritize subscription usage (usage-first) and demote API-key usage.
- Keep `.omo/` as source of truth for plan and evidence bookkeeping.
