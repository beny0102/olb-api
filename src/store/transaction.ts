import type { AuditLogStore } from "../audit/audit.store.js";

/**
 * Extra handles scoped to the same database transaction as the store passed
 * to `transaction()`. The memory stores pass `null`: they do not share a
 * connection, so callers fall back to their process-local audit store.
 */
export interface StoreTransactionContext {
  audit: AuditLogStore | null;
}
