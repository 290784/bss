/**
 * Situação dos modelos de mensagem do WhatsApp (ge_confirmacao, ge_lembrete, ge_cancelamento) em linguagem de gente.
 * Os códigos vêm da Meta (APPROVED, PENDING, REJECTED…) ou da própria Gê (EXISTS, ERROR, NOT_FOUND).
 * Sem dependência de servidor: usado na tela da equipe (/admin/whatsapp) e nas configurações do salão.
 */

export type TemplateTone = "success" | "warning" | "danger" | "neutral";

export const TEMPLATE_LABEL: Record<string, string> = { ge_confirmacao: "Confirmação", ge_lembrete: "Lembrete", ge_cancelamento: "Cancelamento" };

const STATUS: Record<string, { label: string; tone: TemplateTone }> = {
  APPROVED: { label: "Aprovado", tone: "success" },
  PENDING: { label: "Em análise pela Meta", tone: "warning" },
  IN_APPEAL: { label: "Em recurso na Meta", tone: "warning" },
  REJECTED: { label: "Recusado", tone: "danger" },
  PAUSED: { label: "Pausado pela Meta", tone: "danger" },
  DISABLED: { label: "Desativado pela Meta", tone: "danger" },
  FLAGGED: { label: "Com alerta da Meta", tone: "warning" },
  PENDING_DELETION: { label: "Sendo excluído", tone: "danger" },
  DELETED: { label: "Excluído", tone: "danger" },
  LIMIT_EXCEEDED: { label: "Limite de modelos atingido", tone: "danger" },
  EXISTS: { label: "Já existia na conta", tone: "neutral" },
  NOT_FOUND: { label: "Não encontrado na Meta", tone: "danger" },
  ERROR: { label: "Não foi criado", tone: "danger" },
};

const REASONS: Record<string, string> = {
  ABUSIVE_CONTENT: "a Meta considerou o conteúdo impróprio",
  INCORRECT_CATEGORY: "a Meta discordou da categoria do modelo",
  INVALID_FORMAT: "formato do modelo inválido",
  SCAM: "a Meta suspeitou de golpe",
  TAG_CONTENT_MISMATCH: "o texto não combina com a categoria",
  PROMOTIONAL: "a Meta entendeu o texto como propaganda",
};

/** Texto e cor de um código de situação. Código desconhecido aparece como veio, em tom neutro. */
export function templateStatusView(status: string, reason?: string | null) {
  const s = STATUS[status] ?? { label: status, tone: "neutral" as const };
  const why = reason && reason !== "NONE" ? REASONS[reason] ?? reason.toLowerCase().replace(/_/g, " ") : null;
  return { label: s.label, tone: s.tone, reason: why };
}

/** Situação geral: as mensagens automáticas já podem sair? */
export function templatesSummary(templates: Record<string, string>) {
  const values = Object.values(templates);
  if (values.length === 0) return { ready: false, text: "Os modelos de mensagem ainda não foram criados." };
  if (values.every((v) => v === "APPROVED")) return { ready: true, text: "Modelos aprovados: as mensagens automáticas já saem." };
  if (values.some((v) => (STATUS[v]?.tone ?? "neutral") === "danger"))
    return { ready: false, text: "Algum modelo foi recusado ou não está disponível: essas mensagens não saem até ser resolvido." };
  return { ready: false, text: "A Meta ainda está analisando os modelos (de poucas horas a 2 dias). Até lá, confirmação e lembrete não saem." };
}

/** A Meta ainda pode mudar a situação (vale consultar de novo ao abrir a tela). */
export const isTemplateStatusFinal = (status: string) => status === "APPROVED" || status === "REJECTED" || status === "DISABLED";
