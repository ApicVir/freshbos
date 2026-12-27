// Keep the expression identical in migration 70 and the project invoice list for SQLite's planner.
export const INVOICE_PROJECT_SQL =
  "cast(case when json_valid(raw_json) then json_extract(raw_json, '$.project_id') end as text)";
