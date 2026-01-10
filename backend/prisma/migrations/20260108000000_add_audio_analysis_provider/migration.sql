-- AlterTable
ALTER TABLE "SystemSettings" ADD COLUMN     "audioAnalysisProvider" TEXT NOT NULL DEFAULT 'essentia',
ADD COLUMN     "audioMuseUrl" TEXT DEFAULT 'http://localhost:8001';
