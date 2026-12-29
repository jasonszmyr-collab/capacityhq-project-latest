-- HonorPole verified heartbeat persistence R1
-- Preserve existing heartbeat history and online status.
-- Historical heartbeat must never establish live connectivity.

BEGIN;

ALTER TABLE public.devices
ADD COLUMN IF NOT EXISTS verified_last_seen
timestamp with time zone DEFAULT NULL;

COMMENT ON COLUMN public.devices.verified_last_seen IS
'Historical heartbeat from credential-verified device telemetry. Not proof of current connectivity.';

COMMIT;