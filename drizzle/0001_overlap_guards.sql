-- Database backstops for double booking. The verification engine already refuses overlaps, but it checks and then
-- writes; these constraints make the database refuse a second overlapping row even if two requests race or a
-- future code path skips the check. btree_gist lets a GiST exclusion constraint combine "same id" with
-- "overlapping time range".
CREATE EXTENSION IF NOT EXISTS btree_gist;
--> statement-breakpoint
ALTER TABLE "staff_shifts" ADD CONSTRAINT "staff_shifts_no_overlap_excl"
  EXCLUDE USING gist ("staff_id" WITH =, tstzrange("starts_at", "ends_at") WITH &&)
  WHERE ("status" = 'ASSIGNED');
--> statement-breakpoint
ALTER TABLE "equipment_reservations" ADD CONSTRAINT "equipment_reservations_no_overlap_excl"
  EXCLUDE USING gist ("equipment_id" WITH =, tstzrange("starts_at", "ends_at") WITH &&)
  WHERE ("status" IN ('ACTIVE', 'CHECKED_OUT'));
