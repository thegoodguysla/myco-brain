/**
 * Findings 24 and 25 of the second 1.3 stranger test: per-prompt recall prefers
 * the client a prompt names; history shows local times; lists align.
 */
import { describe, expect, it } from "vitest";
import { day, localStamp } from "./commands.js";
import { applyFocus, promptFocus } from "./query.js";
import { columns } from "./render.js";

// ── finding 24: prompt recall prefers the client the prompt names ───────────

describe("prompt focus (finding 24)", () => {
  const houses = ["maple-street-hoa", "riverton-parks", "verdant-grove", "unassigned"];
  const entities = ["Maple Street entry garden", "Riverside Park renovation"];

  it("finds the house or entity a prompt names, and nothing for a prompt that names none", () => {
    expect(promptFocus("What tree are we using for the Riverton plaza, and why?", houses, entities, ["verdant-grove"]))
      .toEqual({ houses: ["riverton-parks"], entities: [] });
    expect(promptFocus("Status of the Maple Street entry garden?", houses, entities, ["verdant-grove"]))
      .toEqual({ houses: ["maple-street-hoa"], entities: ["Maple Street entry garden"] });
    expect(promptFocus("Which street trees tolerate salt spray best?", houses, entities, ["verdant-grove"]))
      .toEqual({ houses: [], entities: [] });
  });

  const row = (content: string, house: string | null, entity: string | null = null) => ({ content, house_slug: house, entity_name: entity });

  it("puts the named client first, keeps owner-wide facts, and drops other clients", () => {
    const rows = [
      row("fothergilla for the Maple Street entry bed", "maple-street-hoa", "Maple Street entry garden"),
      row("eastern redbud for the plaza", "riverton-parks", "Riverside Park renovation"),
      row("lesson: check root depth over easements", "verdant-grove"),
      row("serviceberry backordered until spring", "riverton-parks"),
      row("unfiled note", "unassigned"),
    ];
    const focus = promptFocus("What tree are we using for the Riverton plaza, and why?", houses, entities, ["verdant-grove"]);
    expect(applyFocus(rows, focus, ["verdant-grove"], 4).map((r) => r.content)).toEqual([
      "eastern redbud for the plaza", "serviceberry backordered until spring",
      "lesson: check root depth over easements", "unfiled note",
    ]);
  });

  it("an entity pulls in the house it is filed in", () => {
    const rows = [row("a", "riverton-parks"), row("b", "maple-street-hoa", "Maple Street entry garden"), row("c", "maple-street-hoa")];
    expect(applyFocus(rows, { houses: [], entities: ["Maple Street entry garden"] }, [], 4).map((r) => r.content)).toEqual(["b", "c"]);
  });

  it("changes nothing without a focus, or when no row matches it (fail open)", () => {
    const rows = [row("a", "riverton-parks"), row("b", "maple-street-hoa")];
    expect(applyFocus(rows, { houses: [], entities: [] }, [], 4)).toEqual(rows);
    expect(applyFocus(rows, { houses: ["verdant-grove"], entities: [] }, [], 4)).toEqual(rows);
    expect(applyFocus(rows, { houses: [], entities: [] }, [], 1)).toEqual([rows[0]]);
  });
});

// ── finding 25: local times, aligned columns ────────────────────────────────

function inZone<T>(zone: string, fn: () => T): T {
  const tz = process.env.TZ;
  process.env.TZ = zone;
  try {
    return fn();
  } finally {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  }
}

describe("history dates and list columns (finding 25)", () => {
  it("shows a moment in local time with its offset", () => {
    expect(inZone("America/Los_Angeles", () => localStamp(new Date("2026-10-15T02:24:00Z")))).toBe("2026-10-14 19:24 -07:00");
    expect(inZone("Asia/Kolkata", () => localStamp("2026-10-15T02:24:00Z"))).toBe("2026-10-15 07:54 +05:30");
    expect(localStamp(null)).toBe("?");
  });

  it("keeps a stored date on its day east of UTC", () => {
    // node-postgres reads a `date` as local midnight.
    expect(inZone("Europe/Berlin", () => day(new Date(2026, 9, 14)))).toBe("2026-10-14");
    expect(day("2026-10-14")).toBe("2026-10-14");
  });

  it("aligns columns to the widest cell, so a long slug does not run into its name", () => {
    expect(columns([["acme", "Acme Studio"], ["verdant-grove-landscape-architecture", "Verdant Grove"]])).toEqual([
      "acme                                  Acme Studio",
      "verdant-grove-landscape-architecture  Verdant Grove",
    ]);
  });
});
