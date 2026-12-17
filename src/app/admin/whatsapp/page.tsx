import type { Metadata } from "next";
import { requirePlatformAdmin } from "@/server/admin";
import { getSql, withSystem } from "@/server/db";
import { Badge, Card, CardHeader, PageHeader } from "@/components/ui/primitives";
import { ToastProvider } from "@/components/ui/toast";
import { formatInTz } from "@/lib/time";
import { DomainError } from "@/server/errors";
import { refreshTemplateStatuses } from "@/server/modules/whatsapp-connection";
import { isTemplateStatusFinal, TEMPLATE_LABEL, templateStatusView, templatesSummary } from "@/lib/whatsapp-template-status";
import { AdminConnectForm, AdminDisconnect, AdminRefreshTemplates } from "./connect-form";

type Conectado = {
  organization_id: string; name: string; slug: string; display_phone: string | null; waba_id: string | null; verify_token: string;
  templates: Record<string, string>; template_reasons: Record<string, string>; templates_checked_at: Date | null;
};

/**
 * Ao abrir a tela, consulta a Meta para quem ainda tem modelo que pode mudar (em análise, pausado…). Em paralelo, com
 * prazo curto; se a Meta falhar, a página abre com o que estava gravado e mostra o aviso ao lado do estabelecimento.
 */
async function refreshOpen(rows: Conectado[]) {
  const errors = new Map<string, string>();
  const stale = rows.filter((c) => c.waba_id && (Object.keys(c.templates).length === 0 || !Object.values(c.templates).every(isTemplateStatusFinal)));
  await Promise.all(stale.map(async (c) => {
    try {
      const r = await refreshTemplateStatuses(getSql(), c.organization_id);
      Object.assign(c, { templates: r.templates, template_reasons: r.reasons, templates_checked_at: r.checkedAt });
    } catch (e) {
      errors.set(c.organization_id, e instanceof DomainError ? e.message : "Não consegui consultar a Meta agora.");
    }
  }));
  return errors;
}

export const metadata: Metadata = { title: "WhatsApp dos clientes", robots: { index: false } };
export const dynamic = "force-dynamic";

/** Equipe da Gê: pedidos de conexão de WhatsApp e quem já está conectado. Acesso só por PLATFORM_ADMIN_EMAILS. */
export default async function AdminWhatsAppPage() {
  await requirePlatformAdmin();
  const { pedidos, conectados } = await withSystem(async (tx) => ({
    pedidos: await tx<{ organization_id: string; name: string; slug: string; phone: string; requested_at: Date; owner_email: string | null }[]>`
      select r.organization_id, o.name, o.slug, r.phone, r.requested_at,
        (select u.email from app.memberships m join app.users u on u.id = m.user_id where m.organization_id = o.id and m.role = 'owner' and m.status = 'active' order by m.created_at limit 1) as owner_email
      from app.whatsapp_requests r join app.organizations o on o.id = r.organization_id order by r.requested_at`,
    conectados: await tx<Conectado[]>`
      select c.organization_id, o.name, o.slug, c.display_phone, c.waba_id, c.templates, c.template_reasons, c.templates_checked_at, c.verify_token
      from app.whatsapp_connections c join app.organizations o on o.id = c.organization_id order by c.connected_at desc`,
  }));
  const refreshErrors = await refreshOpen(conectados);
  const when = (d: Date) => formatInTz(d, "America/Sao_Paulo", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  return (
    <ToastProvider>
      <main data-app className="mx-auto max-w-3xl px-4 py-8 sm:px-6">
        <PageHeader art="chat" title="WhatsApp dos clientes" description="Pedidos de conexão e números já conectados. Na chamada com o cliente, cole os dados da Meta aqui." />
        <div className="flex flex-col gap-6">
          <Card>
            <CardHeader title={`Pedidos (${pedidos.length})`} description="O cliente tocou em “Quero conectar meu WhatsApp”" />
            <ul className="divide-y divide-line/70 px-5 pb-4 sm:px-6">
              {pedidos.length === 0 && <li className="py-4 text-sm text-muted">Nenhum pedido no momento.</li>}
              {pedidos.map((p) => (
                <li key={p.organization_id} className="py-4">
                  <div className="font-semibold">{p.name} <span className="text-xs font-normal text-muted">/{p.slug}</span></div>
                  <div className="text-xs text-muted">WhatsApp: {p.phone} · {p.owner_email ?? "sem e-mail"} · pediu em {formatInTz(p.requested_at, "America/Sao_Paulo", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}</div>
                  <details className="mt-3 rounded-xl border border-line p-3"><summary className="cursor-pointer text-sm font-semibold">Conectar agora</summary><div className="mt-3"><AdminConnectForm org={p.slug} /></div></details>
                </li>
              ))}
            </ul>
          </Card>
          <Card>
            <CardHeader title={`Conectados (${conectados.length})`} />
            <ul className="divide-y divide-line/70 px-5 pb-4 sm:px-6">
              {conectados.length === 0 && <li className="py-4 text-sm text-muted">Ninguém conectado ainda.</li>}
              {conectados.map((c) => (
                <li key={c.organization_id} className="flex items-start justify-between gap-3 py-3 text-sm">
                  <div className="min-w-0">
                    <div className="font-semibold">{c.name}</div>
                    <div className="text-xs text-muted">{c.display_phone ?? "—"}</div>
                    {Object.keys(c.templates).length > 0 ? (
                      <ul className="mt-2 flex flex-col gap-1">
                        {Object.entries(c.templates).map(([k, v]) => {
                          const st = templateStatusView(v, c.template_reasons?.[k]);
                          return (
                            <li key={k} className="flex flex-wrap items-center gap-1.5 text-xs">
                              <Badge variant={st.tone}>{TEMPLATE_LABEL[k] ?? k}: {st.label}</Badge>
                              {st.reason && <span className="text-muted">Motivo: {st.reason}</span>}
                            </li>
                          );
                        })}
                      </ul>
                    ) : <div className="mt-1 text-xs text-muted">Sem modelos (conectado sem o ID da conta).</div>}
                    <p className="mt-2 text-xs text-ink-soft">{templatesSummary(c.templates).text}</p>
                    <div className="mt-1 text-[11px] text-muted">
                      {c.templates_checked_at ? `Conferido na Meta em ${when(c.templates_checked_at)}` : "Ainda não conferido na Meta"}
                      {!c.waba_id && " · sem ID da conta (WABA): não dá para consultar"}
                    </div>
                    {refreshErrors.has(c.organization_id) && <p role="alert" className="mt-1 text-xs text-st-noshow">{refreshErrors.get(c.organization_id)}</p>}
                    <div className="mt-1 font-mono text-[11px] text-muted">Webhook: /api/whatsapp/webhook · verificação: {c.verify_token}</div>
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-1">
                    {c.waba_id && <AdminRefreshTemplates orgId={c.organization_id} />}
                    <AdminDisconnect orgId={c.organization_id} />
                  </div>
                </li>
              ))}
            </ul>
          </Card>
          <Card>
            <CardHeader title="Conectar outro estabelecimento" description="Sem pedido prévio: informe o código do link do salão" />
            <div className="px-5 pt-3 pb-5 sm:px-6"><AdminConnectForm /></div>
          </Card>
        </div>
      </main>
    </ToastProvider>
  );
}
