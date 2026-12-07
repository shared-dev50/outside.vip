-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "checkoutPlatformFeeInCents" INTEGER,
ADD COLUMN     "checkoutProcessingFeeInCents" INTEGER,
ADD COLUMN     "checkoutServiceFeeInCents" INTEGER,
ADD COLUMN     "checkoutServiceFeePerTicketInCents" INTEGER;
