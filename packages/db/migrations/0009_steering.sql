-- Turns false when the agent has ended its work, so that no message is accepted that it would not get.
ALTER TABLE run ADD COLUMN takes_messages boolean NOT NULL DEFAULT true;
