import { describe, expect, it, vi } from "vitest";
import { fetchMetaTemplateStatuses, parseTemplateStatusUpdates } from "@/server/modules/whatsapp-meta";
import { isTemplateStatusFinal, templateStatusView, templatesSummary } from "@/lib/whatsapp-template-status";

/** Situação dos modelos de mensagem: consulta à Meta, evento do webhook e o texto que aparece na tela. */

const resposta = (json: unknown, ok = true, status = 200) => ({ ok, status, json: async () => json }) as unknown as Response;

describe("consulta à Meta (message_templates da conta)", () => {
  it("lê a situação dos 3 modelos, com o motivo da recusa, usando o token da conexão", async () => {
    const f = vi.fn(async () => resposta({ data: [
      { name: "ge_confirmacao", status: "APPROVED", language: "pt_BR", rejected_reason: "NONE" },
      { name: "ge_lembrete", status: "REJECTED", language: "pt_BR", rejected_reason: "INCORRECT_CATEGORY" },
      { name: "ge_lembrete", status: "APPROVED", language: "en_US" }, // outro idioma: ignorado
      { name: "outro_modelo", status: "APPROVED", language: "pt_BR" }, // não é da Gê: ignorado
      { name: "ge_cancelamento", status: "PENDING", language: "pt_BR" },
    ] }));
    const r = await fetchMetaTemplateStatuses("5001", "tok-123", "pt_BR", f as unknown as typeof fetch);
    expect(r).toEqual({
      ge_confirmacao: { status: "APPROVED", reason: null },
      ge_lembrete: { status: "REJECTED", reason: "INCORRECT_CATEGORY" },
      ge_cancelamento: { status: "PENDING", reason: null },
    });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/^https:\/\/graph\.facebook\.com\/v[\d.]+\/5001\/message_templates\?fields=name,status,language,rejected_reason/);
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer tok-123");
  });

  it("segue a paginação da Graph API e marca o que não encontrou", async () => {
    const f = vi.fn()
      .mockResolvedValueOnce(resposta({ data: [{ name: "ge_confirmacao", status: "APPROVED", language: "pt_BR" }], paging: { next: "https://graph.facebook.com/v21.0/5001/message_templates?after=abc" } }))
      .mockResolvedValueOnce(resposta({ data: [{ name: "ge_lembrete", status: "PAUSED", language: "pt_BR" }], paging: { next: "https://outro-site.example/roubo" } }));
    const r = await fetchMetaTemplateStatuses("5001", "tok", "pt_BR", f as unknown as typeof fetch);
    expect(f).toHaveBeenCalledTimes(2); // o endereço de fora da Graph API não é seguido
    expect(r.ge_lembrete!.status).toBe("PAUSED");
    expect(r.ge_cancelamento).toEqual({ status: "NOT_FOUND", reason: null });
  });

  it("erro da Meta vira Error com a mensagem dela", async () => {
    const f = vi.fn(async () => resposta({ error: { message: "Invalid OAuth access token" } }, false, 401));
    await expect(fetchMetaTemplateStatuses("5001", "tok", "pt_BR", f as unknown as typeof fetch)).rejects.toThrow(/Invalid OAuth/);
  });
});

describe("evento message_template_status_update", () => {
  const evento = (event: string, name = "ge_confirmacao", reason = "NONE", language = "pt_BR") => ({ object: "whatsapp_business_account", entry: [{ id: "5001", time: 1, changes: [{
    field: "message_template_status_update", value: { event, message_template_id: 99, message_template_name: name, message_template_language: language, reason },
  }] }] });

  it("extrai conta, modelo, situação e motivo", () => {
    expect(parseTemplateStatusUpdates(evento("APPROVED"))).toEqual([{ wabaId: "5001", name: "ge_confirmacao", language: "pt_BR", status: "APPROVED", reason: null }]);
    expect(parseTemplateStatusUpdates(evento("REJECTED", "ge_lembrete", "INVALID_FORMAT"))[0]).toMatchObject({ status: "REJECTED", reason: "INVALID_FORMAT" });
  });
  it("modelo devolvido (REINSTATED) volta a valer como aprovado", () => {
    expect(parseTemplateStatusUpdates(evento("REINSTATED"))[0]!.status).toBe("APPROVED");
  });
  it("ignora modelos que não são da Gê, mensagens comuns e corpo estranho", () => {
    expect(parseTemplateStatusUpdates(evento("APPROVED", "promo_natal"))).toEqual([]);
    expect(parseTemplateStatusUpdates({ entry: [{ changes: [{ field: "messages", value: { messages: [] } }] }] })).toEqual([]);
    expect(parseTemplateStatusUpdates(null)).toEqual([]);
    expect(parseTemplateStatusUpdates({ entry: [{ changes: [{ field: "message_template_status_update", value: { event: "APPROVED", message_template_name: "ge_lembrete" } }] }] })).toEqual([]); // sem id da conta
  });
});

describe("texto para quem não é técnico", () => {
  it("aprovado, em análise e recusado com o motivo", () => {
    expect(templateStatusView("APPROVED")).toEqual({ label: "Aprovado", tone: "success", reason: null });
    expect(templateStatusView("PENDING")).toMatchObject({ label: "Em análise pela Meta", tone: "warning" });
    expect(templateStatusView("REJECTED", "INCORRECT_CATEGORY")).toEqual({ label: "Recusado", tone: "danger", reason: "a Meta discordou da categoria do modelo" });
    expect(templateStatusView("REJECTED", "NONE").reason).toBeNull();
    expect(templateStatusView("REJECTED", "NEW_REASON_X").reason).toBe("new reason x");
    expect(templateStatusView("ALGO_NOVO")).toEqual({ label: "ALGO_NOVO", tone: "neutral", reason: null });
  });
  it("resumo diz se as mensagens já saem", () => {
    expect(templatesSummary({ ge_confirmacao: "APPROVED", ge_lembrete: "APPROVED" }).ready).toBe(true);
    expect(templatesSummary({ ge_confirmacao: "APPROVED", ge_lembrete: "PENDING" }).text).toMatch(/analisando/);
    expect(templatesSummary({ ge_confirmacao: "REJECTED", ge_lembrete: "PENDING" }).text).toMatch(/recusado/);
    expect(templatesSummary({}).ready).toBe(false);
  });
  it("só aprovado, recusado e desativado são definitivos (o resto é consultado de novo ao abrir a tela)", () => {
    expect(["APPROVED", "REJECTED", "DISABLED"].every(isTemplateStatusFinal)).toBe(true);
    expect(["PENDING", "PAUSED", "EXISTS", "NOT_FOUND", "ERROR"].some(isTemplateStatusFinal)).toBe(false);
  });
});
