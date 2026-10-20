CREATE TABLE world_storage (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    authority_id uuid NOT NULL DEFAULT gen_random_uuid(),
    initialized boolean NOT NULL DEFAULT false
);
