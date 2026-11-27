-- CreateTable
CREATE TABLE "User" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "firstName" TEXT NOT NULL,
    "lastName" TEXT NOT NULL,
    "nickname" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "resetToken" TEXT,
    "resetExpiry" TIMESTAMP(3),

    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Player" (
    "id" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "gold" INTEGER NOT NULL DEFAULT 0,
    "shovelTier" INTEGER NOT NULL DEFAULT 1,
    "helmetTier" INTEGER NOT NULL DEFAULT 1,
    "vestTier" INTEGER NOT NULL DEFAULT 1,
    "torchTier" INTEGER NOT NULL DEFAULT 1,
    "ropeTier" INTEGER NOT NULL DEFAULT 1,
    "inventorySlots" INTEGER NOT NULL DEFAULT 8,
    "inventoryLevel" INTEGER NOT NULL DEFAULT 0,
    "maxDepthReached" INTEGER NOT NULL DEFAULT 0,
    "totalBlocksMined" INTEGER NOT NULL DEFAULT 0,
    "totalGoldEarned" INTEGER NOT NULL DEFAULT 0,
    "totalExplosions" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Player_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlayerInventory" (
    "id" TEXT NOT NULL,
    "playerId" TEXT NOT NULL,
    "slotIndex" INTEGER NOT NULL,
    "itemType" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,

    CONSTRAINT "PlayerInventory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlayerCheckpoint" (
    "id" TEXT NOT NULL,
    "playerId" TEXT NOT NULL,
    "shardId" TEXT NOT NULL,
    "depth" INTEGER NOT NULL,

    CONSTRAINT "PlayerCheckpoint_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");

-- CreateIndex
CREATE UNIQUE INDEX "User_nickname_key" ON "User"("nickname");

-- CreateIndex
CREATE UNIQUE INDEX "PlayerInventory_playerId_slotIndex_key" ON "PlayerInventory"("playerId", "slotIndex");

-- CreateIndex
CREATE UNIQUE INDEX "PlayerCheckpoint_playerId_shardId_depth_key" ON "PlayerCheckpoint"("playerId", "shardId", "depth");

-- AddForeignKey
ALTER TABLE "PlayerInventory" ADD CONSTRAINT "PlayerInventory_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlayerCheckpoint" ADD CONSTRAINT "PlayerCheckpoint_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
