/**
 * The WHEREs of migration 72's partial indexes, on their own so ./schema.ts, ./migrations.ts and the
 * queries can all import them without an import cycle. The queries repeat them word for word, which is
 * how SQLite knows it can read the index: never change one here, add a migration with a new index.
 */

/** The timer each member has running or paused (`time_entries_active_idx`). */
export const ACTIVE_TIMER_WHERE_SQL = "active_timer = 1 AND is_logged = 0";

/** Clients that aren't active: deleted, merged or archived (`clients_hidden_idx`). */
export const HIDDEN_CLIENT_WHERE_SQL = "visibility_state > 0";
