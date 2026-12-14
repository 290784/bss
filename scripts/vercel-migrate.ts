/**
 * Passo de migração do build da Vercel (vercel.json → buildCommand).
 *
 * Só aplica as migrações no deploy de produção (VERCEL_ENV=production). Em Preview e Development
 * o build segue sem migrar, para uma prévia de PR nunca alterar o banco de produção antes do merge
 * (as variáveis do banco podem estar marcadas também para Preview).
 *
 * Em produção, roda exatamente `npm run db:migrate` e encerra com o mesmo código de saída:
 * se a migração falhar, o build falha antes do `next build`.
 *
 * Fora da Vercel nada muda: `npm run db:migrate` chamado direto continua migrando como sempre.
 */
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export type MigrationDecision = { migrate: boolean; reason: string };

export function decideMigration(env: Record<string, string | undefined>): MigrationDecision {
  const vercelEnv = env.VERCEL_ENV?.trim();
  if (vercelEnv === "production") {
    return { migrate: true, reason: "deploy de produção (VERCEL_ENV=production)" };
  }
  if (!vercelEnv) {
    // Sem VERCEL_ENV não dá para saber o ambiente: mantém o comportamento antigo (migrar)
    // para nunca deixar a produção sem as migrações.
    return { migrate: true, reason: "VERCEL_ENV não definida; mantendo o comportamento padrão de migrar" };
  }
  return {
    migrate: false,
    reason:
      `ambiente "${vercelEnv}" (VERCEL_ENV=${vercelEnv}); migrações só rodam no deploy de produção, ` +
      `para que prévias não alterem o banco de produção antes do merge`,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const decision = decideMigration(process.env);
  if (!decision.migrate) {
    console.log(`⏭ Migrações puladas: ${decision.reason}.`);
    process.exit(0);
  }
  console.log(`Aplicando migrações: ${decision.reason}.`);
  const result = spawnSync("npm", ["run", "db:migrate"], { stdio: "inherit", shell: process.platform === "win32" });
  if (result.error) console.error(`✘ Não foi possível rodar db:migrate: ${result.error.message}`);
  process.exit(result.status ?? 1);
}
