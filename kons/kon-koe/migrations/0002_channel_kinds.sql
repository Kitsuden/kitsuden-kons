-- kon-koe — channels from other kons
--
-- koe's four channel kinds were fixed in the table. Another kon can now add one (`registerKoeChannel`:
-- kon-koe-baileys adds `whatsapp-web`), so the database only checks the kind's shape; koe checks that a
-- kon provides it before a channel is connected.

ALTER TABLE koe_channels DROP CONSTRAINT IF EXISTS koe_channels_kind_check;
ALTER TABLE koe_channels DROP CONSTRAINT IF EXISTS koe_channels_kind_shape;
ALTER TABLE koe_channels ADD CONSTRAINT koe_channels_kind_shape CHECK (kind ~ '^[a-z][a-z0-9-]{1,39}$');
