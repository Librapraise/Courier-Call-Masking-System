-- Migration: Upgrade whatsapp_replies for 2-way Built-in WhatsApp Chat
-- Run this in your Supabase SQL Editor

CREATE TABLE IF NOT EXISTS whatsapp_replies (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  customer_id UUID REFERENCES customers(id) ON DELETE SET NULL,
  phone_number TEXT NOT NULL,
  profile_name TEXT,
  message_body TEXT NOT NULL,
  message_sid TEXT UNIQUE,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

ALTER TABLE whatsapp_replies
  ADD COLUMN IF NOT EXISTS direction TEXT NOT NULL DEFAULT 'incoming',
  ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'received',
  ADD COLUMN IF NOT EXISTS sent_by TEXT;

CREATE INDEX IF NOT EXISTS idx_whatsapp_replies_customer ON whatsapp_replies(customer_id);
CREATE INDEX IF NOT EXISTS idx_whatsapp_replies_created_at ON whatsapp_replies(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_whatsapp_replies_phone ON whatsapp_replies(phone_number);
CREATE INDEX IF NOT EXISTS idx_whatsapp_replies_phone_created ON whatsapp_replies(phone_number, created_at DESC);
