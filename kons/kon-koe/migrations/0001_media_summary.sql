-- kon-koe — one line on what another kon read in a file
--
-- kon-vlkr reads the documents contacts send (an ID card, a receipt) and tells koe, through
-- `koe:document-replies`, what it found: "cedula received and read (numero: ••••4567)". koe keeps
-- that line on the file and shows it to the AI bot in place of "[image]", so the bot can go on
-- without asking for what it already has. Never a full ID number: kon-vlkr masks it first.

ALTER TABLE koe_media ADD COLUMN IF NOT EXISTS summary text;
