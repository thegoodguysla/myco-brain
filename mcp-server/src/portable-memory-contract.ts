/**
 * Shared vocabulary for the portable memory tools (brain_memory_context and
 * brain_memory_write).
 *
 * These lists mirror the enum types in the portable-memory schema
 * (memory-schema/0001_canonical.sql). The database is the authority:
 * a value outside these lists is refused there too, so the lists exist only to
 * give agents a fast, readable validation error and to publish the choices in
 * the tool manifest.
 */
import { z } from "zod";

/**
 * Source kinds as the database spells them (underscores): the kind of channel
 * a fact came from, not the product that carried it. This is the generic list
 * a fresh install defines (memory-schema 0001, and 0009 for stores
 * built from earlier files). A store may hold further install-specific labels;
 * they still read back, but this server does not write them.
 */
export const MEMORY_SOURCE_KINDS = [
  "manual", "import", "meeting_transcript", "email", "chat", "document",
  "note", "voice_note", "agent_session", "calendar", "crm", "web",
] as const;

export const MEMORY_RELATIONS = ["client", "prospect", "partner", "internal", "vendor"] as const;
export const MEMORY_LIFECYCLES = ["prospect", "active", "phasing_out", "phased_out", "dormant"] as const;
export const MEMORY_FACT_TYPES = [
  "assertion", "dossier", "pattern", "pricing_outcome", "entity_record", "relationship", "lesson",
] as const;
/** Fact types an agent may record directly. Dossier, pattern and pricing_outcome come only from the reviewed path. */
export const MEMORY_WRITABLE_FACT_TYPES = ["assertion", "entity_record", "relationship", "lesson"] as const;
export const MEMORY_ASSERTION_TYPES = [
  "price", "commitment", "decision", "state", "attribute", "event", "preference", "lesson",
] as const;
export const MEMORY_DOMAINS = ["revenue", "delivery", "positioning", "systems", "relationship", "personal"] as const;
export const MEMORY_VOLATILITIES = ["static", "slow", "deal_clock", "perishable"] as const;
export const MEMORY_SENSITIVITIES = ["normal", "internal"] as const;

export const MemoryFactType = z.enum(MEMORY_FACT_TYPES);

/** Hyphenated spellings ("meeting-transcript") are accepted and normalized to the database form. */
export const MemorySourceKind = z
  .string()
  .trim()
  .transform((value) => value.replace(/-/g, "_"))
  .pipe(z.enum(MEMORY_SOURCE_KINDS));

/** House and entity-kind slugs. */
export const MemorySlug = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{1,62}$/);
export const IsoTimestamp = z.string().datetime({ offset: true });
