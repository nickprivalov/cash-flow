-- A savings plan can be private to the member who made it (e.g. a gift for the other one).
-- Others still see its money counted as allocated, as an anonymous "private plans" amount.
ALTER TABLE buckets ADD COLUMN is_private boolean NOT NULL DEFAULT false;
