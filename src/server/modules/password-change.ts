import type { Tx } from "@/server/db";
import { hashPassword, verifyPassword } from "@/server/auth/password";
import { trackEvent } from "@/server/modules/audit";

/** Troca a senha de quem está logada: confere a atual, grava a nova e derruba todas as sessões (a ação abre uma nova). */
export async function changePassword(tx: Tx, userId: string, current: string, next: string): Promise<boolean> {
  const [u] = await tx<{ password_hash: string }[]>`select password_hash from app.users where id = ${userId}`;
  if (!u || !(await verifyPassword(current, u.password_hash))) return false;
  await tx`update app.users set password_hash = ${await hashPassword(next)} where id = ${userId}`;
  await tx`delete from app.sessions where user_id = ${userId}`;
  await trackEvent(tx, "account.password_changed", null, userId);
  return true;
}
