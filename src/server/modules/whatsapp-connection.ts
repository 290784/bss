import { randomBytes } from "node:crypto";
import type { Sql, Tx } from "@/server/db";
import { PG_UNIQUE_VIOLATION, pgErrorCode } from "@/server/db";
import { DomainError } from "@/server/errors";
import { decryptSecret, encryptSecret, encryptionConfigured } from "@/server/secrets";
import {
  createMetaTemplates, fetchMetaTemplateStatuses, metaProviderFor, parseTemplateStatusUpdates, validMetaSignature, verifyMetaNumber,
  type TemplateStatusUpdate,
} from "@/server/modules/whatsapp-meta";
import type { MessageProvider } from "@/server/modules/messaging";

/**
 * Cada estabelecimento conecta o próprio número de WhatsApp (API oficial da Meta).
 * Guardamos o id do número, o token (criptografado) e, se o app da Meta for da própria cliente, o segredo do app.
 * O envio usa a conexão do estabelecimento; o webhook descobre de quem é a mensagem pelo número que a recebeu.
 */

type Row = {
  organization_id: string; phone_number_id: string; waba_id: string | null; display_phone: string | null; verified_name: string | null;
  token_enc: string; app_secret_enc: string | null; verify_token: string; templates: Record<string, string>; connected_at: Date;
};

export type WhatsAppConnection = {
  organizationId: string; phoneNumberId: string; wabaId: string | null; displayPhone: string | null; verifiedName: string | null;
  token: string; appSecret: string | null; verifyToken: string; templates: Record<string, string>;
};

const open = (r: Row): WhatsAppConnection => ({
  organizationId: r.organization_id, phoneNumberId: r.phone_number_id, wabaId: r.waba_id, displayPhone: r.display_phone,
  verifiedName: r.verified_name, token: decryptSecret(r.token_enc), appSecret: r.app_secret_enc ? decryptSecret(r.app_secret_enc) : null,
  verifyToken: r.verify_token, templates: r.templates ?? {},
});

export type ConnectInput = { phoneNumberId: string; wabaId?: string; token: string; appSecret?: string };

/** Confere com a Meta, guarda a conexão do estabelecimento e cria os modelos de mensagem na conta dele. */
export async function connectWhatsApp(sql: Sql | Tx, organizationId: string, input: ConnectInput, fetchImpl: typeof fetch = fetch) {
  if (!encryptionConfigured()) throw new DomainError("A conexão de WhatsApp ainda não foi habilitada neste servidor. Fale com o suporte da Gê.");
  const phoneNumberId = input.phoneNumberId.trim(), token = input.token.trim();
  const wabaId = input.wabaId?.trim() || null, appSecret = input.appSecret?.trim() || null;
  let info: Awaited<ReturnType<typeof verifyMetaNumber>>;
  try { info = await verifyMetaNumber(token, phoneNumberId, fetchImpl); }
  catch (e) { throw new DomainError(`A Meta não aceitou esses dados: ${e instanceof Error ? e.message : "falha na conferência"}. Confira o ID do número e o token.`); }
  const templates = wabaId ? await createMetaTemplates(wabaId, token, "pt_BR", fetchImpl) : {};
  const verifyToken = randomBytes(18).toString("hex");
  try {
    await sql`
      insert into app.whatsapp_connections (organization_id, phone_number_id, waba_id, display_phone, verified_name, token_enc, app_secret_enc, verify_token, templates)
      values (${organizationId}, ${phoneNumberId}, ${wabaId}, ${info.displayPhone}, ${info.verifiedName}, ${encryptSecret(token)},
              ${appSecret ? encryptSecret(appSecret) : null}, ${verifyToken}, ${sql.json(templates)})
      on conflict (organization_id) do update set phone_number_id = excluded.phone_number_id, waba_id = excluded.waba_id,
        display_phone = excluded.display_phone, verified_name = excluded.verified_name, token_enc = excluded.token_enc,
        app_secret_enc = excluded.app_secret_enc, templates = excluded.templates, template_reasons = '{}'::jsonb,
        templates_checked_at = null, updated_at = now()`;
  } catch (e) {
    if (pgErrorCode(e) === PG_UNIQUE_VIOLATION) throw new DomainError("Esse número de WhatsApp já está conectado a outro estabelecimento.");
    throw e;
  }
  await sql`delete from app.whatsapp_requests where organization_id = ${organizationId}`; // pedido atendido
  return { displayPhone: info.displayPhone, verifiedName: info.verifiedName, templates };
}

/** O salão pede para conectar o WhatsApp (a equipe da Gê configura com ele). Pedir de novo só atualiza o número. */
export async function requestWhatsApp(tx: Tx, organizationId: string, userId: string, phone: string) {
  await tx`
    insert into app.whatsapp_requests (organization_id, phone, requested_by) values (${organizationId}, ${phone}, ${userId})
    on conflict (organization_id) do update set phone = excluded.phone, requested_by = excluded.requested_by, requested_at = now()`;
}

export async function disconnectWhatsApp(sql: Sql | Tx, organizationId: string) {
  await sql`delete from app.whatsapp_connections where organization_id = ${organizationId}`;
}

export async function loadConnection(sql: Sql | Tx, organizationId: string): Promise<WhatsAppConnection | null> {
  const [r] = await sql<Row[]>`select * from app.whatsapp_connections where organization_id = ${organizationId}`;
  return r ? open(r) : null;
}

export async function findConnectionByPhoneId(sql: Sql | Tx, phoneNumberId: string): Promise<WhatsAppConnection | null> {
  const [r] = await sql<Row[]>`select * from app.whatsapp_connections where phone_number_id = ${phoneNumberId}`;
  return r ? open(r) : null;
}

/** O texto de verificação que a Meta mandou no cadastro do webhook pertence a alguma conexão? */
export async function verifyTokenExists(sql: Sql | Tx, token: string) {
  if (!token) return false;
  const [r] = await sql<{ ok: boolean }[]>`select exists(select 1 from app.whatsapp_connections where verify_token = ${token}) as ok`;
  return !!r?.ok;
}

/**
 * Provedores de envio por estabelecimento, para um lote de mensagens. Quem não conectou o próprio número fica de fora
 * (e usa o número da plataforma, se existir). Uma conexão ilegível (chave trocada) vira erro só daquele estabelecimento.
 */
export async function providersByOrg(sql: Sql | Tx, orgIds: string[]) {
  const out = new Map<string, MessageProvider | Error>();
  if (orgIds.length === 0) return out;
  const rows = await sql<Row[]>`select * from app.whatsapp_connections where organization_id in ${sql(orgIds)}`;
  for (const r of rows) {
    try { const c = open(r); out.set(r.organization_id, metaProviderFor({ token: c.token, phoneId: c.phoneNumberId })); }
    catch (e) { out.set(r.organization_id, e instanceof Error ? e : new Error("Conexão ilegível")); }
  }
  return out;
}

const TEMPLATE_LANG = "pt_BR";

/**
 * Consulta na Meta a situação atual dos modelos do estabelecimento e grava. Usa o token guardado daquela conexão.
 * Erro da Meta (ou conta sem ID) vira DomainError com mensagem legível; o que estava gravado não muda.
 */
export async function refreshTemplateStatuses(sql: Sql | Tx, organizationId: string, fetchImpl: typeof fetch = fetch) {
  const conn = await loadConnection(sql, organizationId);
  if (!conn) throw new DomainError("Esse estabelecimento não tem WhatsApp conectado.");
  if (!conn.wabaId) throw new DomainError("Sem o ID da conta do WhatsApp Business (WABA) não dá para consultar os modelos. Conecte de novo informando esse ID.");
  let found: Awaited<ReturnType<typeof fetchMetaTemplateStatuses>>;
  try { found = await fetchMetaTemplateStatuses(conn.wabaId, conn.token, TEMPLATE_LANG, fetchImpl); }
  catch (e) {
    const why = e instanceof Error && e.name !== "TimeoutError" && e.name !== "AbortError" ? e.message : "a Meta demorou para responder";
    throw new DomainError(`Não consegui consultar a Meta agora (${why}). Tente de novo em instantes.`);
  }
  const templates = Object.fromEntries(Object.entries(found).map(([k, v]) => [k, v.status]));
  const reasons = Object.fromEntries(Object.entries(found).flatMap(([k, v]) => (v.reason ? [[k, v.reason]] : [])));
  const [r] = await sql<{ templates_checked_at: Date }[]>`
    update app.whatsapp_connections set templates = ${sql.json(templates)}, template_reasons = ${sql.json(reasons)},
      templates_checked_at = now(), updated_at = now()
    where organization_id = ${organizationId} returning templates_checked_at`;
  return { templates, reasons, checkedAt: r?.templates_checked_at ?? new Date() };
}

/** Grava a situação de modelos avisada pela Meta (webhook). Só o idioma dos nossos modelos. */
export async function applyTemplateStatusUpdates(sql: Sql | Tx, organizationId: string, updates: TemplateStatusUpdate[]) {
  for (const u of updates) {
    if (u.language && u.language !== TEMPLATE_LANG) continue;
    await sql`
      update app.whatsapp_connections set
        templates = templates || ${sql.json({ [u.name]: u.status })},
        template_reasons = (template_reasons - ${u.name}::text) || ${sql.json(u.reason ? { [u.name]: u.reason } : {})},
        templates_checked_at = now(), updated_at = now()
      where organization_id = ${organizationId}`;
  }
}

/**
 * Webhook: aplica os eventos message_template_status_update. Cada evento vem com o id da conta (WABA); só vale para a
 * conexão cuja assinatura confere (segredo do app próprio, ou o da plataforma). Devolve se algum evento foi aceito.
 */
export async function handleTemplateStatusWebhook(sql: Sql | Tx, body: unknown, raw: string, signature: string | null, platformSecret: string | undefined) {
  const updates = parseTemplateStatusUpdates(body);
  if (updates.length === 0) return false;
  let accepted = false;
  for (const wabaId of new Set(updates.map((u) => u.wabaId))) {
    const rows = await sql<Row[]>`select * from app.whatsapp_connections where waba_id = ${wabaId}`;
    for (const r of rows) {
      let secret: string | undefined;
      try { secret = r.app_secret_enc ? decryptSecret(r.app_secret_enc) : platformSecret; } catch { continue; }
      if (!validMetaSignature(raw, signature, secret)) continue;
      await applyTemplateStatusUpdates(sql, r.organization_id, updates.filter((u) => u.wabaId === wabaId));
      accepted = true;
    }
  }
  return accepted;
}
