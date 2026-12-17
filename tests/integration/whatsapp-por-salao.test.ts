import { createHmac } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Sql } from "@/server/db";

const ref = vi.hoisted(() => ({ sql: null as unknown as Sql, depois: [] as Promise<unknown>[] }));
vi.mock("@/server/db", async (original) => ({ ...(await original<typeof import("@/server/db")>()), getSql: () => ref.sql }));
vi.mock("next/server", async (original) => ({ ...(await original<typeof import("next/server")>()), after: (fn: () => unknown) => { ref.depois.push(Promise.resolve(fn())); } }));

import * as webhook from "@/app/api/whatsapp/webhook/route";
import { asTenant, createOrg, freshDatabase, futureDate } from "../support/db";
import { createAppointment } from "@/server/modules/appointments";
import { dispatchDueMessages, type OutgoingMessage } from "@/server/modules/messaging";
import { isPlatformAdmin } from "@/server/admin";
import { connectWhatsApp, disconnectWhatsApp, loadConnection, refreshTemplateStatuses, requestWhatsApp } from "@/server/modules/whatsapp-connection";
import { decryptSecret, encryptSecret } from "@/server/secrets";
import { DomainError } from "@/server/errors";

/**
 * Cada estabelecimento conecta o próprio WhatsApp: guarda o token criptografado, envia pelo número dele e recebe
 * as respostas só nele. A API da Meta é simulada.
 */

let A: Awaited<ReturnType<typeof createOrg>>, B: Awaited<ReturnType<typeof createOrg>>;
let n = 0;
const KEY = "chave-de-teste-bem-longa-123456";
const chamadas: { url: string; method: string; auth: string | null; body: Record<string, unknown> | null }[] = [];

/** Meta de mentira: números/tokens válidos em `validos` (id → token); modelos novos entram como PENDING. */
function stubMeta(validos: Record<string, string>, jaExistem: string[] = []) {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    const auth = headers.authorization ?? null;
    const body = init.body ? JSON.parse(String(init.body)) : null;
    chamadas.push({ url, method: init.method ?? "GET", auth, body });
    const id = /graph\.facebook\.com\/v[\d.]+\/(\d+)/.exec(url)?.[1] ?? "";
    const token = auth?.replace("Bearer ", "");
    // Modelos são criados na conta (WABA), que não tem o mesmo id do número: vale qualquer token conhecido.
    const ok = url.endsWith("/message_templates") ? Object.values(validos).includes(token ?? "") : validos[id] === token;
    if (!ok) return { ok: false, status: 401, json: async () => ({ error: { message: "Invalid OAuth access token" } }) };
    if (url.endsWith("/message_templates"))
      return jaExistem.includes(body.name) ? { ok: false, status: 400, json: async () => ({ error: { error_subcode: 2388023 } }) } : { ok: true, status: 200, json: async () => ({ status: "PENDING" }) };
    if (url.endsWith("/messages")) return { ok: true, status: 200, json: async () => ({ messages: [{ id: `wamid.${chamadas.length}` }] }) };
    return { ok: true, status: 200, json: async () => ({ display_phone_number: "+55 11 90000-0001", verified_name: "Studio de Teste" }) };
  }));
}

async function horario(org: typeof A, phone: string, dias: number) {
  n++;
  const [c] = await ref.sql<{ id: string }[]>`insert into app.clients (organization_id, full_name, phone, phone_normalized) values (${org.orgId}, ${`Cli${n} Teste`}, ${phone}, ${phone}) returning id`;
  const a = await asTenant(ref.sql, org.ownerId, org.orgId, (tx) => createAppointment(tx, { userId: org.ownerId, organizationId: org.orgId }, {
    professionalId: org.professionalId, clientId: c!.id, serviceIds: [org.serviceId], date: futureDate(dias), time: "10:00", squeezeIn: false, status: "confirmed" }));
  await ref.sql`update app.message_jobs set scheduled_for = now() where appointment_id = ${a.id}`;
  return a.id;
}

beforeAll(async () => {
  ref.sql = await freshDatabase();
  A = await createOrg(ref.sql, "Studio A");
  B = await createOrg(ref.sql, "Studio B");
});
afterAll(async () => { await Promise.allSettled(ref.depois.splice(0)); await ref.sql.end(); });
beforeEach(() => { chamadas.length = 0; vi.stubEnv("WHATSAPP_ENCRYPTION_KEY", KEY); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("segredos criptografados", () => {
  it("ida e volta; cada cifra é diferente; adulterar ou trocar a chave falha", () => {
    vi.stubEnv("WHATSAPP_ENCRYPTION_KEY", KEY);
    const a = encryptSecret("token-secreto"), b = encryptSecret("token-secreto");
    expect(a).not.toContain("token-secreto");
    expect(a).not.toBe(b);
    expect(decryptSecret(a)).toBe("token-secreto");
    expect(() => decryptSecret(a.slice(0, -4) + "AAAA")).toThrow();
    vi.stubEnv("WHATSAPP_ENCRYPTION_KEY", "outra-chave-bem-longa-9999999");
    expect(() => decryptSecret(a)).toThrow();
  });
  it("formato novo (v2) com sal por segredo; segredos gravados no formato antigo (v1) continuam legíveis", async () => {
    vi.stubEnv("WHATSAPP_ENCRYPTION_KEY", KEY);
    const novo = encryptSecret("token-secreto");
    expect(novo.startsWith("v2:")).toBe(true);
    expect(decryptSecret(novo)).toBe("token-secreto");
    // gravado pela versão anterior: SHA-256 direto do texto
    const { createCipheriv, createHash, randomBytes } = await import("node:crypto");
    const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", createHash("sha256").update(KEY).digest(), iv);
    const enc = Buffer.concat([c.update("token-antigo", "utf8"), c.final()]);
    const v1 = ["v1", iv.toString("base64"), c.getAuthTag().toString("base64"), enc.toString("base64")].join(":");
    expect(decryptSecret(v1)).toBe("token-antigo");
    expect(() => decryptSecret("v3:a:b:c")).toThrow(/formato desconhecido/);
  });
  it("sem chave configurada não guarda nada", () => {
    vi.stubEnv("WHATSAPP_ENCRYPTION_KEY", "");
    expect(() => encryptSecret("x")).toThrow(/WHATSAPP_ENCRYPTION_KEY/);
  });
});

describe("conectar o WhatsApp do estabelecimento", () => {
  it("confere com a Meta, guarda o token cifrado e cria os 3 modelos", async () => {
    stubMeta({ "1001": "token-a-bem-longo-123456" });
    const r = await connectWhatsApp(ref.sql, A.orgId, { phoneNumberId: "1001", wabaId: "5001", token: "token-a-bem-longo-123456" });
    expect(r).toMatchObject({ displayPhone: "+55 11 90000-0001", verifiedName: "Studio de Teste" });
    expect(r.templates).toEqual({ ge_confirmacao: "PENDING", ge_lembrete: "PENDING", ge_cancelamento: "PENDING" });
    const [row] = await ref.sql`select token_enc, phone_number_id from app.whatsapp_connections where organization_id = ${A.orgId}`;
    expect(row!.token_enc).not.toContain("token-a-bem-longo");
    expect((await loadConnection(ref.sql, A.orgId))!.token).toBe("token-a-bem-longo-123456");
    const modelos = chamadas.filter((c) => c.url.endsWith("/5001/message_templates")).map((c) => c.body as { name: string; category: string; language: string });
    expect(modelos.map((m) => m.name).sort()).toEqual(["ge_cancelamento", "ge_confirmacao", "ge_lembrete"]);
    expect(modelos.every((m) => m.category === "UTILITY" && m.language === "pt_BR")).toBe(true);
  });

  it("modelo que já existe na conta não é erro", async () => {
    stubMeta({ "1002": "token-tt-bem-longo-123456" }, ["ge_lembrete"]);
    const r = await connectWhatsApp(ref.sql, B.orgId, { phoneNumberId: "1002", wabaId: "5002", token: "token-tt-bem-longo-123456" });
    expect(r.templates.ge_lembrete).toBe("EXISTS");
    await disconnectWhatsApp(ref.sql, B.orgId);
    expect(await loadConnection(ref.sql, B.orgId)).toBeNull();
  });

  it("token ou número que a Meta recusa: mensagem clara e nada é guardado", async () => {
    stubMeta({ "1003": "certo" });
    await expect(connectWhatsApp(ref.sql, B.orgId, { phoneNumberId: "1003", token: "errado-errado-errado-errado" })).rejects.toThrow(/Invalid OAuth/);
    await expect(connectWhatsApp(ref.sql, B.orgId, { phoneNumberId: "1003", token: "errado-errado-errado-errado" })).rejects.toBeInstanceOf(DomainError);
    expect(await loadConnection(ref.sql, B.orgId)).toBeNull();
  });

  it("o mesmo número não pode estar em dois estabelecimentos", async () => {
    stubMeta({ "1001": "token-a-bem-longo-123456" });
    await expect(connectWhatsApp(ref.sql, B.orgId, { phoneNumberId: "1001", token: "token-a-bem-longo-123456" })).rejects.toThrow(/outro estabelecimento/);
  });

  it("sem chave de criptografia no servidor, recusa com aviso", async () => {
    vi.stubEnv("WHATSAPP_ENCRYPTION_KEY", "");
    await expect(connectWhatsApp(ref.sql, B.orgId, { phoneNumberId: "1009", token: "x".repeat(30) })).rejects.toThrow(/habilitada/);
  });

  it("o papel do aplicativo vê o número mas nunca o token", async () => {
    const visivel = await asTenant(ref.sql, A.ownerId, A.orgId, (tx) => tx`select display_phone, verify_token from app.whatsapp_connections`);
    expect(visivel).toHaveLength(1);
    await expect(asTenant(ref.sql, A.ownerId, A.orgId, (tx) => tx`select token_enc from app.whatsapp_connections`)).rejects.toThrow(/permission denied/);
    // e um estabelecimento não enxerga a conexão do outro
    await expect(asTenant(ref.sql, B.ownerId, B.orgId, (tx) => tx`select display_phone from app.whatsapp_connections`)).resolves.toHaveLength(0);
  });
});

describe("pedido de conexão e acesso da equipe da Gê", () => {
  it("o salão pede com um toque; pedir de novo só atualiza; um salão não vê o pedido do outro", async () => {
    const C = await createOrg(ref.sql, "Studio Pedido");
    await asTenant(ref.sql, C.ownerId, C.orgId, (tx) => requestWhatsApp(tx, C.orgId, C.ownerId, "(11) 91111-2222"));
    await asTenant(ref.sql, C.ownerId, C.orgId, (tx) => requestWhatsApp(tx, C.orgId, C.ownerId, "(11) 93333-4444"));
    const meu = await asTenant(ref.sql, C.ownerId, C.orgId, (tx) => tx`select phone from app.whatsapp_requests`);
    expect(meu).toEqual([{ phone: "(11) 93333-4444" }]);
    expect(await asTenant(ref.sql, A.ownerId, A.orgId, (tx) => tx`select phone from app.whatsapp_requests`)).toHaveLength(0);
    // não dá para pedir em nome de outro estabelecimento
    await expect(asTenant(ref.sql, A.ownerId, A.orgId, (tx) => requestWhatsApp(tx, C.orgId, A.ownerId, "1"))).rejects.toThrow();
  });

  it("quando a equipe conecta, o pedido some", async () => {
    const C = (await ref.sql<{ id: string }[]>`select organization_id as id from app.whatsapp_requests limit 1`)[0]!;
    stubMeta({ "1500": "token-c-bem-longo-123456" });
    await connectWhatsApp(ref.sql, C.id, { phoneNumberId: "1500", token: "token-c-bem-longo-123456" });
    expect(await ref.sql`select 1 from app.whatsapp_requests where organization_id = ${C.id}`).toHaveLength(0);
  });

  it("administrador: por código de conta quando existir; e-mail só como alternativa (sem as variáveis, ninguém)", () => {
    const eu = { email: "a@x.com", userId: "AAAA-1111" };
    expect(isPlatformAdmin(eu, {})).toBe(false);
    expect(isPlatformAdmin(eu, { PLATFORM_ADMIN_EMAILS: "" })).toBe(false);
    expect(isPlatformAdmin({ ...eu, email: " A@X.com " }, { PLATFORM_ADMIN_EMAILS: "b@x.com, a@x.com" })).toBe(true);
    expect(isPlatformAdmin({ ...eu, email: "c@x.com" }, { PLATFORM_ADMIN_EMAILS: "b@x.com, a@x.com" })).toBe(false);
    // com códigos definidos, o e-mail deixa de valer: quem se cadastrar com o e-mail do administrador não entra
    const env = { PLATFORM_ADMIN_USER_IDS: "aaaa-1111, bbbb-2222", PLATFORM_ADMIN_EMAILS: "a@x.com" };
    expect(isPlatformAdmin(eu, env)).toBe(true);
    expect(isPlatformAdmin({ email: "a@x.com", userId: "CCCC-3333" }, env)).toBe(false);
  });
});

describe("envio pelo número de cada estabelecimento", () => {
  it("cada um sai pelo próprio número e token; sem conexão própria e sem número da plataforma, não envia", async () => {
    stubMeta({ "1001": "token-a-bem-longo-123456", "1002": "token-b-bem-longo-123456" });
    await connectWhatsApp(ref.sql, B.orgId, { phoneNumberId: "1002", token: "token-b-bem-longo-123456" });
    const C = await createOrg(ref.sql, "Studio C");
    const [ja, jb, jc] = [await horario(A, "5511911110001", 50), await horario(B, "5511911110002", 50), await horario(C, "5511911110003", 50)];
    chamadas.length = 0;
    const r = await dispatchDueMessages(ref.sql, []);
    const envios = chamadas.filter((c) => c.url.endsWith("/messages"));
    expect(envios.find((e) => e.body?.to === "5511911110001")).toMatchObject({ url: expect.stringContaining("/1001/messages"), auth: "Bearer token-a-bem-longo-123456" });
    expect(envios.find((e) => e.body?.to === "5511911110002")).toMatchObject({ url: expect.stringContaining("/1002/messages"), auth: "Bearer token-b-bem-longo-123456" });
    expect(envios.some((e) => e.body?.to === "5511911110003")).toBe(false);
    const status = async (id: string) => (await ref.sql`select status, last_error from app.message_jobs where appointment_id = ${id} and template = 'appointment_confirmation'`)[0]!;
    expect(await status(ja)).toMatchObject({ status: "sent" });
    expect(await status(jb)).toMatchObject({ status: "sent" });
    expect(await status(jc)).toMatchObject({ status: "skipped", last_error: "Canal não conectado" });
    expect(r.sent).toBeGreaterThanOrEqual(2);
  });

  it("estabelecimento sem conexão própria usa o número da plataforma, se houver", async () => {
    const D = await createOrg(ref.sql, "Studio D");
    const id = await horario(D, "5511911110004", 51);
    const usados: OutgoingMessage[] = [];
    await dispatchDueMessages(ref.sql, [{ channel: "whatsapp", send: async (m) => { usados.push(m); return { providerMessageId: "plat" }; } }]);
    expect(usados.some((m) => m.to === "5511911110004")).toBe(true);
    expect((await ref.sql`select status from app.message_jobs where appointment_id = ${id} and template = 'appointment_confirmation'`)[0]).toMatchObject({ status: "sent" });
  });

  it("conexão ilegível (chave trocada) falha só daquele estabelecimento e tenta de novo depois", async () => {
    stubMeta({ "1001": "token-a-bem-longo-123456" });
    const id = await horario(A, "5511911110005", 52);
    vi.stubEnv("WHATSAPP_ENCRYPTION_KEY", "chave-trocada-bem-longa-0000000");
    await dispatchDueMessages(ref.sql, []);
    const [job] = await ref.sql`select status, last_error, attempts from app.message_jobs where appointment_id = ${id} and template = 'appointment_confirmation'`;
    expect(job).toMatchObject({ status: "pending", attempts: 1 });
    expect(job!.last_error).toMatch(/WhatsApp deste estabelecimento/);
  });
});

describe("webhook: respostas chegam só no estabelecimento do número", () => {
  const SEG_PLAT = "segredo-da-plataforma";
  const assina = (raw: string, segredo: string) => "sha256=" + createHmac("sha256", segredo).update(raw).digest("hex");
  const entrega = (phoneId: string, from: string, id: string, text: string) => ({ entry: [{ changes: [{ value: { metadata: { phone_number_id: phoneId }, messages: [{ id, from, type: "text", text: { body: text } }] } }] }] });
  const post = (corpo: unknown, segredo: string) => {
    const raw = JSON.stringify(corpo);
    return webhook.POST(new Request("http://localhost/api/whatsapp/webhook", { method: "POST", headers: { "x-hub-signature-256": assina(raw, segredo) }, body: raw }));
  };
  let ids: { a: string; b: string };
  const MESMA = "5511966660001";

  beforeAll(async () => {
    // A mesma cliente (mesmo celular) tem horário nos dois estabelecimentos; as conversas abrem pelo lembrete.
    vi.stubEnv("WHATSAPP_ENCRYPTION_KEY", KEY);
    await disconnectWhatsApp(ref.sql, A.orgId); await disconnectWhatsApp(ref.sql, B.orgId);
    ids = { a: await horario(A, MESMA, 60), b: await horario(B, MESMA, 60) };
    await ref.sql`update app.message_jobs set status = 'pending', scheduled_for = now() where appointment_id in ${ref.sql([ids.a, ids.b])} and template = 'appointment_reminder'`;
    const sends: OutgoingMessage[] = [];
    await dispatchDueMessages(ref.sql, [{ channel: "whatsapp", send: async (m) => { sends.push(m); return { providerMessageId: `p${sends.length}` }; } }]);
    vi.unstubAllEnvs();
  });
  beforeEach(() => { vi.stubEnv("WHATSAPP_APP_SECRET", SEG_PLAT); vi.stubEnv("WHATSAPP_VERIFY_TOKEN", "verif-plat"); });

  it("a conversa certa recebe a resposta, e a do outro estabelecimento não muda", async () => {
    stubMeta({ "1001": "token-a-bem-longo-123456", "1002": "token-b-bem-longo-123456" });
    await connectWhatsApp(ref.sql, A.orgId, { phoneNumberId: "1001", token: "token-a-bem-longo-123456", appSecret: "segredo-do-app-a" });
    await connectWhatsApp(ref.sql, B.orgId, { phoneNumberId: "1002", token: "token-b-bem-longo-123456" });
    const threads = await ref.sql`select organization_id, stage from app.whatsapp_threads where appointment_id in ${ref.sql([ids.a, ids.b])}`;
    expect(threads).toHaveLength(2);
    const r = await post(entrega("1002", MESMA, "wamid.b1", "Confirmo"), SEG_PLAT); // B usa o app da plataforma
    expect(r.status).toBe(200);
    const [tb] = await ref.sql`select stage from app.whatsapp_threads where appointment_id = ${ids.b}`;
    const [ta] = await ref.sql`select stage from app.whatsapp_threads where appointment_id = ${ids.a}`;
    expect(tb!.stage).not.toBe("awaiting_confirmation");
    expect(ta!.stage).toBe("awaiting_confirmation");
  });

  it("o número com app próprio exige a assinatura do segredo dele (a da plataforma não vale, nem o contrário)", async () => {
    const corpo = entrega("1001", MESMA, "wamid.a1", "Confirmo");
    expect((await post(corpo, SEG_PLAT)).status).toBe(401);
    expect((await post(corpo, "segredo-do-app-a")).status).toBe(200);
    // segredo do estabelecimento A não autoriza falar pelo número do B
    expect((await post(entrega("1002", MESMA, "wamid.b2", "Confirmo"), "segredo-do-app-a")).status).toBe(401);
  });

  it("a verificação do endereço aceita o texto da plataforma ou o de qualquer estabelecimento, e só esses", async () => {
    const { verify_token } = (await ref.sql<{ verify_token: string }[]>`select verify_token from app.whatsapp_connections where organization_id = ${A.orgId}`)[0]!;
    const v = (t: string) => webhook.GET(new Request(`http://localhost/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=${t}&hub.challenge=ok123`));
    expect((await v(verify_token)).status).toBe(200);
    expect(await (await v("verif-plat")).text()).toBe("ok123");
    expect((await v("qualquer-coisa")).status).toBe(403);
    expect((await v("")).status).toBe(403);
  });

  it("recibo de entrega (sem mensagens) do número com app próprio também é aceito", async () => {
    const corpo = { entry: [{ changes: [{ value: { metadata: { phone_number_id: "1001" }, statuses: [{ id: "x", status: "delivered" }] } }] }] };
    expect((await post(corpo, "segredo-do-app-a")).status).toBe(200);
    expect((await post(corpo, "segredo-errado")).status).toBe(401);
  });
});

describe("situação dos modelos de mensagem (consulta à Meta e aviso pelo webhook)", () => {
  const SEG_PLAT = "segredo-da-plataforma-modelos";
  const assina = (raw: string, segredo: string) => "sha256=" + createHmac("sha256", segredo).update(raw).digest("hex");
  const post = (corpo: unknown, segredo: string) => {
    const raw = JSON.stringify(corpo);
    return webhook.POST(new Request("http://localhost/api/whatsapp/webhook", { method: "POST", headers: { "x-hub-signature-256": assina(raw, segredo) }, body: raw }));
  };
  const evento = (waba: string, name: string, event: string, reason = "NONE") => ({ object: "whatsapp_business_account", entry: [{ id: waba, time: 1, changes: [{
    field: "message_template_status_update", value: { event, message_template_id: 1, message_template_name: name, message_template_language: "pt_BR", reason },
  }] }] });
  const linha = async (org: string) => (await ref.sql<{ templates: Record<string, string>; template_reasons: Record<string, string>; templates_checked_at: Date | null }[]>`
    select templates, template_reasons, templates_checked_at from app.whatsapp_connections where organization_id = ${org}`)[0]!;
  let E: typeof A, F: typeof A;

  /** Lista de modelos da conta, como a Meta devolve (ou um erro). Guarda as consultas feitas. */
  function stubLista(token: string, resposta: { data?: unknown[]; erro?: { status: number; message: string } }) {
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
      const auth = ((init.headers ?? {}) as Record<string, string>).authorization ?? null;
      chamadas.push({ url, method: init.method ?? "GET", auth, body: null });
      if (auth !== `Bearer ${token}`) return { ok: false, status: 401, json: async () => ({ error: { message: "Invalid OAuth access token" } }) };
      if (resposta.erro) return { ok: false, status: resposta.erro.status, json: async () => ({ error: { message: resposta.erro!.message } }) };
      return { ok: true, status: 200, json: async () => ({ data: resposta.data ?? [] }) };
    }));
  }

  beforeAll(async () => {
    vi.stubEnv("WHATSAPP_ENCRYPTION_KEY", KEY);
    E = await createOrg(ref.sql, "Studio E");
    F = await createOrg(ref.sql, "Studio F");
    stubMeta({ "1700": "token-e-bem-longo-123456", "1800": "token-f-bem-longo-123456" });
    await connectWhatsApp(ref.sql, E.orgId, { phoneNumberId: "1700", wabaId: "5700", token: "token-e-bem-longo-123456" });
    await connectWhatsApp(ref.sql, F.orgId, { phoneNumberId: "1800", wabaId: "5800", token: "token-f-bem-longo-123456", appSecret: "segredo-do-app-f" });
    vi.unstubAllGlobals(); vi.unstubAllEnvs();
  });
  beforeEach(() => { vi.stubEnv("WHATSAPP_APP_SECRET", SEG_PLAT); });

  it("ao conectar, os modelos ficam em análise e ainda não foram conferidos", async () => {
    const r = await linha(E.orgId);
    expect(r.templates).toEqual({ ge_confirmacao: "PENDING", ge_lembrete: "PENDING", ge_cancelamento: "PENDING" });
    expect(r.templates_checked_at).toBeNull();
  });

  it("consulta na Meta com o token guardado da conexão e grava a situação e o motivo da recusa", async () => {
    stubLista("token-e-bem-longo-123456", { data: [
      { name: "ge_confirmacao", status: "APPROVED", language: "pt_BR" },
      { name: "ge_lembrete", status: "REJECTED", language: "pt_BR", rejected_reason: "INCORRECT_CATEGORY" },
      { name: "ge_cancelamento", status: "PENDING", language: "pt_BR" },
    ] });
    const r = await refreshTemplateStatuses(ref.sql, E.orgId);
    expect(r.templates).toEqual({ ge_confirmacao: "APPROVED", ge_lembrete: "REJECTED", ge_cancelamento: "PENDING" });
    expect(chamadas.at(-1)!.url).toContain("/5700/message_templates?");
    const row = await linha(E.orgId);
    expect(row.templates).toEqual(r.templates);
    expect(row.template_reasons).toEqual({ ge_lembrete: "INCORRECT_CATEGORY" });
    expect(row.templates_checked_at).not.toBeNull();
    // O salão vê a situação dos próprios modelos (sem o token); o outro salão não vê nada.
    const meu = await asTenant(ref.sql, E.ownerId, E.orgId, (tx) => tx`select templates, template_reasons from app.whatsapp_connections`);
    expect(meu).toEqual([{ templates: r.templates, template_reasons: { ge_lembrete: "INCORRECT_CATEGORY" } }]);
    expect(await asTenant(ref.sql, F.ownerId, F.orgId, (tx) => tx`select template_reasons from app.whatsapp_connections where organization_id = ${E.orgId}`)).toHaveLength(0);
  });

  it("erro da Meta: aviso legível e nada muda no que estava gravado", async () => {
    const antes = await linha(E.orgId);
    stubLista("token-e-bem-longo-123456", { erro: { status: 500, message: "Service temporarily unavailable" } });
    await expect(refreshTemplateStatuses(ref.sql, E.orgId)).rejects.toBeInstanceOf(DomainError);
    await expect(refreshTemplateStatuses(ref.sql, E.orgId)).rejects.toThrow(/Não consegui consultar a Meta agora \(Service temporarily unavailable\)/);
    expect(await linha(E.orgId)).toEqual(antes);
  });

  it("sem o ID da conta (WABA) não consulta; sem conexão, avisa", async () => {
    const G = await createOrg(ref.sql, "Studio G");
    vi.stubEnv("WHATSAPP_ENCRYPTION_KEY", KEY);
    stubMeta({ "1900": "token-g-bem-longo-123456" });
    await connectWhatsApp(ref.sql, G.orgId, { phoneNumberId: "1900", token: "token-g-bem-longo-123456" });
    chamadas.length = 0;
    await expect(refreshTemplateStatuses(ref.sql, G.orgId)).rejects.toThrow(/ID da conta/);
    expect(chamadas).toHaveLength(0);
    await disconnectWhatsApp(ref.sql, G.orgId);
    await expect(refreshTemplateStatuses(ref.sql, G.orgId)).rejects.toThrow(/não tem WhatsApp conectado/);
  });

  it("webhook: a Meta avisa que o modelo foi aprovado e a situação gravada muda (assinatura da plataforma)", async () => {
    const r = await post(evento("5700", "ge_cancelamento", "APPROVED"), SEG_PLAT);
    expect(r.status).toBe(200);
    expect((await linha(E.orgId)).templates.ge_cancelamento).toBe("APPROVED");
    // recusa com motivo; depois a correção aprovada apaga o motivo
    expect((await post(evento("5700", "ge_confirmacao", "REJECTED", "INVALID_FORMAT"), SEG_PLAT)).status).toBe(200);
    expect(await linha(E.orgId)).toMatchObject({ templates: { ge_confirmacao: "REJECTED" }, template_reasons: { ge_confirmacao: "INVALID_FORMAT", ge_lembrete: "INCORRECT_CATEGORY" } });
    expect((await post(evento("5700", "ge_lembrete", "APPROVED"), SEG_PLAT)).status).toBe(200);
    expect((await linha(E.orgId)).template_reasons).toEqual({ ge_confirmacao: "INVALID_FORMAT" });
  });

  it("webhook: conta com app próprio só aceita o segredo dela; assinatura errada não muda nada", async () => {
    // Assinado pela plataforma: a Meta recebe 200 (como qualquer aviso sem mensagem), mas a conta com app próprio não muda.
    expect((await post(evento("5800", "ge_lembrete", "APPROVED"), SEG_PLAT)).status).toBe(200);
    expect((await linha(F.orgId)).templates.ge_lembrete).toBe("PENDING");
    expect((await post(evento("5800", "ge_lembrete", "APPROVED"), "segredo-errado")).status).toBe(401);
    expect((await linha(F.orgId)).templates.ge_lembrete).toBe("PENDING");
    expect((await post(evento("5800", "ge_lembrete", "APPROVED"), "segredo-do-app-f")).status).toBe(200);
    expect((await linha(F.orgId)).templates.ge_lembrete).toBe("APPROVED");
    // o evento de uma conta não mexe na outra
    expect((await linha(E.orgId)).templates.ge_lembrete).toBe("APPROVED");
  });

  it("webhook: modelo que não é da Gê é ignorado; o evento não é exigido (a consulta basta)", async () => {
    const antes = await linha(E.orgId);
    expect((await post(evento("5700", "promo_natal", "APPROVED"), SEG_PLAT)).status).toBe(200);
    expect(await linha(E.orgId)).toEqual(antes);
  });
});
