import { describe, expect, it } from "vitest";
import { decideMigration } from "../../scripts/vercel-migrate";

describe("decideMigration (build da Vercel)", () => {
  it("migra no deploy de produção", () => {
    expect(decideMigration({ VERCEL_ENV: "production" }).migrate).toBe(true);
  });

  it("pula em Preview e explica por quê", () => {
    const d = decideMigration({ VERCEL_ENV: "preview" });
    expect(d.migrate).toBe(false);
    expect(d.reason).toContain("preview");
    expect(d.reason).toContain("produção");
  });

  it("pula em Development", () => {
    expect(decideMigration({ VERCEL_ENV: "development" }).migrate).toBe(false);
  });

  it("pula em ambientes personalizados (ex.: staging)", () => {
    expect(decideMigration({ VERCEL_ENV: "staging" }).migrate).toBe(false);
  });

  it("sem VERCEL_ENV mantém o comportamento antigo e migra", () => {
    expect(decideMigration({}).migrate).toBe(true);
    expect(decideMigration({ VERCEL_ENV: "" }).migrate).toBe(true);
  });
});
