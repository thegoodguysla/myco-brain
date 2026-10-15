-- Portable Memory: generic source kinds
--
-- memory.source_kind names a kind of channel, not a product. 0001 defines the
-- generic list for a fresh install. A store built from earlier files carries
-- an older, install-specific list instead, and rows that use it; Postgres
-- cannot drop an enum value safely, so those labels stay, and this file only
-- adds the generic ones beside them. Old rows keep their labels and still
-- read back unchanged.
--
-- On a fresh install every value already exists and nothing changes. Adding
-- a value is allowed inside a transaction since PostgreSQL 12; the new labels
-- are used only by later transactions, never here.
--
-- Keep this list identical to the one in 0001 (contract.test.mjs checks it).

alter type memory.source_kind add value if not exists 'manual';
alter type memory.source_kind add value if not exists 'import';
alter type memory.source_kind add value if not exists 'meeting_transcript';
alter type memory.source_kind add value if not exists 'email';
alter type memory.source_kind add value if not exists 'chat';
alter type memory.source_kind add value if not exists 'document';
alter type memory.source_kind add value if not exists 'note';
alter type memory.source_kind add value if not exists 'voice_note';
alter type memory.source_kind add value if not exists 'agent_session';
alter type memory.source_kind add value if not exists 'calendar';
alter type memory.source_kind add value if not exists 'crm';
alter type memory.source_kind add value if not exists 'web';
