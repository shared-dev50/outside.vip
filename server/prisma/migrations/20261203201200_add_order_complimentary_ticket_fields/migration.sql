-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "complimentaryNote" TEXT,
ADD COLUMN     "isComplimentary" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "issuedByUserId" TEXT;

-- CreateIndex
CREATE INDEX "Order_eventId_isComplimentary_idx" ON "Order"("eventId", "isComplimentary");

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_issuedByUserId_fkey" FOREIGN KEY ("issuedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
