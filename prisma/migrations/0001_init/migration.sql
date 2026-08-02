-- Unified Service Scheduler — initial schema.
--
-- This migration is hand-written rather than generated because the decisive
-- correctness feature of the system — the overlap EXCLUDE constraints — cannot
-- be expressed in the Prisma schema language. The generated `during` column and
-- the two GiST exclusion constraints at the bottom of this file are what make
-- double-booking physically impossible, independent of application logic.

-- btree_gist lets a GiST index mix an equality operator (=) on a scalar column
-- with an overlap operator (&&) on a range column in one exclusion constraint.
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TYPE "AppointmentStatus" AS ENUM ('CONFIRMED', 'CANCELLED');

CREATE TABLE "customer" (
    "id"         TEXT PRIMARY KEY,
    "name"       TEXT NOT NULL,
    "email"      TEXT NOT NULL,
    "phone"      TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "customer_email_key" ON "customer" ("email");

CREATE TABLE "dealership" (
    "id"         TEXT PRIMARY KEY,
    "name"       TEXT NOT NULL,
    "timezone"   TEXT NOT NULL,
    "open_time"  TEXT NOT NULL,
    "close_time" TEXT NOT NULL
);

CREATE TABLE "vehicle" (
    "id"          TEXT PRIMARY KEY,
    "customer_id" TEXT NOT NULL,
    "vin"         TEXT NOT NULL,
    "make"        TEXT NOT NULL,
    "model"       TEXT NOT NULL,
    "year"        INTEGER NOT NULL,
    CONSTRAINT "vehicle_customer_id_fkey" FOREIGN KEY ("customer_id")
        REFERENCES "customer" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "vehicle_vin_key" ON "vehicle" ("vin");
CREATE INDEX "vehicle_customer_id_idx" ON "vehicle" ("customer_id");

CREATE TABLE "service_type" (
    "id"               TEXT PRIMARY KEY,
    "dealership_id"    TEXT NOT NULL,
    "name"             TEXT NOT NULL,
    "duration_minutes" INTEGER NOT NULL,
    "required_skill"   TEXT NOT NULL,
    CONSTRAINT "service_type_duration_positive" CHECK ("duration_minutes" > 0),
    CONSTRAINT "service_type_dealership_id_fkey" FOREIGN KEY ("dealership_id")
        REFERENCES "dealership" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "service_type_dealership_id_idx" ON "service_type" ("dealership_id");

CREATE TABLE "technician" (
    "id"            TEXT PRIMARY KEY,
    "dealership_id" TEXT NOT NULL,
    "name"          TEXT NOT NULL,
    "skills"        TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "active"        BOOLEAN NOT NULL DEFAULT true,
    CONSTRAINT "technician_dealership_id_fkey" FOREIGN KEY ("dealership_id")
        REFERENCES "dealership" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "technician_dealership_id_idx" ON "technician" ("dealership_id");

CREATE TABLE "service_bay" (
    "id"            TEXT PRIMARY KEY,
    "dealership_id" TEXT NOT NULL,
    "name"          TEXT NOT NULL,
    "active"        BOOLEAN NOT NULL DEFAULT true,
    CONSTRAINT "service_bay_dealership_id_fkey" FOREIGN KEY ("dealership_id")
        REFERENCES "dealership" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "service_bay_dealership_id_idx" ON "service_bay" ("dealership_id");

CREATE TABLE "appointment" (
    "id"              TEXT PRIMARY KEY,
    "customer_id"     TEXT NOT NULL,
    "vehicle_id"      TEXT NOT NULL,
    "dealership_id"   TEXT NOT NULL,
    "service_type_id" TEXT NOT NULL,
    "technician_id"   TEXT NOT NULL,
    "bay_id"          TEXT NOT NULL,
    "start_at"        TIMESTAMPTZ(6) NOT NULL,
    "end_at"          TIMESTAMPTZ(6) NOT NULL,
    -- Half-open [start, end): an appointment ending at 09:30 does not conflict
    -- with one starting at 09:30. Derived by the database so it can never drift
    -- from start_at/end_at, and so the application cannot write a range that
    -- disagrees with the timestamps it reports to the client.
    "during" TSTZRANGE GENERATED ALWAYS AS (tstzrange("start_at", "end_at", '[)')) STORED,
    "status"          "AppointmentStatus" NOT NULL DEFAULT 'CONFIRMED',
    "idempotency_key" TEXT,
    "created_at"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelled_at"    TIMESTAMP(3),
    CONSTRAINT "appointment_window_positive" CHECK ("end_at" > "start_at"),
    CONSTRAINT "appointment_customer_id_fkey" FOREIGN KEY ("customer_id")
        REFERENCES "customer" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "appointment_vehicle_id_fkey" FOREIGN KEY ("vehicle_id")
        REFERENCES "vehicle" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "appointment_dealership_id_fkey" FOREIGN KEY ("dealership_id")
        REFERENCES "dealership" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "appointment_service_type_id_fkey" FOREIGN KEY ("service_type_id")
        REFERENCES "service_type" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "appointment_technician_id_fkey" FOREIGN KEY ("technician_id")
        REFERENCES "technician" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "appointment_bay_id_fkey" FOREIGN KEY ("bay_id")
        REFERENCES "service_bay" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "appointment_dealership_id_start_at_idx"
    ON "appointment" ("dealership_id", "start_at");

-- Client retries must return the original appointment, not create a second one.
-- Partial so that rows without a key (and cancelled rows) do not collide.
CREATE UNIQUE INDEX "appointment_idempotency_key_key"
    ON "appointment" ("idempotency_key")
    WHERE "idempotency_key" IS NOT NULL AND "status" = 'CONFIRMED';

-- ---------------------------------------------------------------------------
-- The core invariant. Everything else in this service is convenience; these two
-- constraints are the guarantee. Even if the Redis locks are disabled, expire,
-- or are bypassed entirely, PostgreSQL refuses the conflicting INSERT.
-- ---------------------------------------------------------------------------

ALTER TABLE "appointment"
    ADD CONSTRAINT "no_bay_overlap"
    EXCLUDE USING gist ("bay_id" WITH =, "during" WITH &&)
    WHERE ("status" = 'CONFIRMED');

ALTER TABLE "appointment"
    ADD CONSTRAINT "no_tech_overlap"
    EXCLUDE USING gist ("technician_id" WITH =, "during" WITH &&)
    WHERE ("status" = 'CONFIRMED');
