-- Customers who forgot their withdrawal code and can't get the SMS ask
-- support to reset it (POST /users/me/withdrawal-code/ask-support). Only open
-- requests are kept here, at most one per customer.
CREATE TABLE "withdrawal_code_requests" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "contact" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "withdrawal_code_requests_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "withdrawal_code_requests_userId_key" ON "withdrawal_code_requests"("userId");

ALTER TABLE "withdrawal_code_requests" ADD CONSTRAINT "withdrawal_code_requests_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TYPE "NotificationType" ADD VALUE 'WITHDRAWAL_CODE_REQUEST_CLOSED';
