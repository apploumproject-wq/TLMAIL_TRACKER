-- Add sender and subject header metadata without touching existing message content.
ALTER TABLE tracked_messages ADD COLUMN sender_email TEXT;
ALTER TABLE tracked_messages ADD COLUMN subject TEXT;
