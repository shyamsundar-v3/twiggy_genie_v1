-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "Diet" AS ENUM ('veg', 'jain', 'eggetarian', 'nonveg');

-- CreateEnum
CREATE TYPE "Food" AS ENUM ('veg', 'egg', 'nonveg');

-- CreateEnum
CREATE TYPE "Allergen" AS ENUM ('dairy', 'gluten', 'soy', 'peanut', 'tree_nut', 'egg', 'shellfish');

-- CreateTable
CREATE TABLE "Restaurant" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "city" TEXT NOT NULL,
    "cuisine" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "rating" DOUBLE PRECISION NOT NULL,
    "open_hours" TEXT NOT NULL,
    "is_open" BOOLEAN NOT NULL,
    "price_band" INTEGER NOT NULL,

    CONSTRAINT "Restaurant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Dish" (
    "id" TEXT NOT NULL,
    "restaurant_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "veg_type" "Food" NOT NULL,
    "jain_friendly" BOOLEAN NOT NULL,
    "spice_level" INTEGER NOT NULL,
    "allergens" "Allergen"[],
    "price" INTEGER NOT NULL,
    "prep_minutes" INTEGER NOT NULL,
    "rating" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "Dish_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "User" (
    "id" TEXT NOT NULL,
    "email" TEXT,
    "passwordHash" TEXT,
    "diet" "Diet" NOT NULL,
    "allergens" "Allergen"[],
    "budget" INTEGER NOT NULL DEFAULT 500,
    "city" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Token" (
    "digest" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Token_pkey" PRIMARY KEY ("digest")
);

-- CreateTable
CREATE TABLE "Cart" (
    "userId" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "Cart_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "CartItem" (
    "userId" TEXT NOT NULL,
    "dishId" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,

    CONSTRAINT "CartItem_pkey" PRIMARY KEY ("userId","dishId")
);

-- CreateTable
CREATE TABLE "Confirmation" (
    "userId" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "digest" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),

    CONSTRAINT "Confirmation_pkey" PRIMARY KEY ("userId","id")
);

-- CreateTable
CREATE TABLE "Order" (
    "userId" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "restaurantId" TEXT NOT NULL,
    "items" JSONB NOT NULL,
    "address" JSONB NOT NULL,
    "total" INTEGER NOT NULL,
    "etaMinutes" INTEGER NOT NULL,
    "placedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelledAt" TIMESTAMP(3),

    CONSTRAINT "Order_pkey" PRIMARY KEY ("userId","id")
);

-- CreateIndex
CREATE INDEX "Restaurant_city_cuisine_idx" ON "Restaurant"("city", "cuisine");

-- CreateIndex
CREATE INDEX "Dish_restaurant_id_idx" ON "Dish"("restaurant_id");

-- CreateIndex
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");

-- AddForeignKey
ALTER TABLE "Dish" ADD CONSTRAINT "Dish_restaurant_id_fkey" FOREIGN KEY ("restaurant_id") REFERENCES "Restaurant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Token" ADD CONSTRAINT "Token_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Cart" ADD CONSTRAINT "Cart_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CartItem" ADD CONSTRAINT "CartItem_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Cart"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CartItem" ADD CONSTRAINT "CartItem_dishId_fkey" FOREIGN KEY ("dishId") REFERENCES "Dish"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Confirmation" ADD CONSTRAINT "Confirmation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Cart"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_restaurantId_fkey" FOREIGN KEY ("restaurantId") REFERENCES "Restaurant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CartItem" ADD CONSTRAINT positive_quantity CHECK (quantity > 0);
ALTER TABLE "Dish" ADD CONSTRAINT valid_dish CHECK (price > 0 AND prep_minutes > 0 AND spice_level BETWEEN 0 AND 5);
ALTER TABLE "User" ADD CONSTRAINT positive_budget CHECK (budget > 0);

-- Reverting an address or price must not revive an old preview.
CREATE FUNCTION invalidate_preview() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME = 'User' THEN
  UPDATE "Cart" SET version = version + 1 WHERE "userId" = NEW.id;
 ELSE
  UPDATE "Cart" SET version = version + 1 WHERE "userId" IN
   (SELECT "userId" FROM "CartItem" WHERE "dishId" = NEW.id);
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER profile_changed AFTER UPDATE OF address,city,lat,lng,diet,allergens,budget ON "User"
 FOR EACH ROW EXECUTE FUNCTION invalidate_preview();
CREATE TRIGGER price_changed AFTER UPDATE OF price ON "Dish"
 FOR EACH ROW EXECUTE FUNCTION invalidate_preview();
