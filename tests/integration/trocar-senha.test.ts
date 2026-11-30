import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Sql } from "@/server/db";
import { withSystem } from "@/server/db";
import { createUser, freshDatabase } from "../support/db";
import { changePassword } from "@/server/modules/password-change";
import { hashPassword, verifyPassword } from "@/server/auth/password";

let sql: Sql;
beforeAll(async () => { sql = await freshDatabase(); });
afterAll(() => sql.end());
const sys = <T,>(fn: Parameters<typeof withSystem<T>>[0]) => withSystem(fn, sql);

describe("trocar senha", () => {
  it("com a senha atual certa grava a nova, derruba as sessões e registra o evento", async () => {
    const id = await createUser(sql, "Ana");
    await sql`update app.users set password_hash = ${await hashPassword("senha-antiga-123")} where id = ${id}`;
    await sql`insert into app.sessions (user_id, token_hash, expires_at) values (${id}, 'h1', now() + interval '1 day'), (${id}, 'h2', now() + interval '1 day')`;
    expect(await sys((tx) => changePassword(tx, id, "senha-antiga-123", "senha-nova-4567"))).toBe(true);
    const [u] = await sql<{ password_hash: string }[]>`select password_hash from app.users where id = ${id}`;
    expect(await verifyPassword("senha-nova-4567", u!.password_hash)).toBe(true);
    expect(await verifyPassword("senha-antiga-123", u!.password_hash)).toBe(false);
    expect((await sql`select 1 from app.sessions where user_id = ${id}`).length).toBe(0);
    expect((await sql`select 1 from app.product_events where user_id = ${id} and name = 'account.password_changed'`).length).toBe(1);
  });

  it("com a senha atual errada não muda nada", async () => {
    const id = await createUser(sql, "Bia");
    await sql`update app.users set password_hash = ${await hashPassword("senha-certa-123")} where id = ${id}`;
    await sql`insert into app.sessions (user_id, token_hash, expires_at) values (${id}, 'h3', now() + interval '1 day')`;
    expect(await sys((tx) => changePassword(tx, id, "senha-errada-123", "outra-nova-1234"))).toBe(false);
    const [u] = await sql<{ password_hash: string }[]>`select password_hash from app.users where id = ${id}`;
    expect(await verifyPassword("senha-certa-123", u!.password_hash)).toBe(true);
    expect((await sql`select 1 from app.sessions where user_id = ${id}`).length).toBe(1);
  });
});
