-- Migration 0011: Narrowed partial unique index on return expense references
-- Financial invariant: Ensure an active (draft or posted) return courier expense cannot be recorded twice for the same shipment.

CREATE UNIQUE INDEX IF NOT EXISTS uq_expenses_active_return_ref 
ON expenses (reference) 
WHERE reference LIKE 'RET:%' AND status IN ('draft', 'posted');

