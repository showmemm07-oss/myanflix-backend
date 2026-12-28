-- Staff can remove a customer's forgotten withdrawal code (POST
-- /users/:id/withdrawal-code/reset). Null = never done for this account.
ALTER TABLE "users" ADD COLUMN "withdrawalCodeStaffResetAt" TIMESTAMP(3);

-- The yellow warning for staff, saved on the request itself. Null = none.
ALTER TABLE "withdrawals" ADD COLUMN "newCodeAfterResetAt" TIMESTAMP(3);

ALTER TYPE "NotificationType" ADD VALUE 'WITHDRAWAL_CODE_RESET';
