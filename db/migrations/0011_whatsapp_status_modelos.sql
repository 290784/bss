-- Situação dos modelos de mensagem acompanhada depois da conexão (consulta à Meta e evento message_template_status_update).
-- templates continua { "ge_confirmacao": "APPROVED", ... }; o motivo de recusa, quando a Meta informa, fica em template_reasons.
alter table app.whatsapp_connections
  add column template_reasons jsonb not null default '{}'::jsonb,
  add column templates_checked_at timestamptz;

-- Colunas sem segredo: o salão também enxerga a situação dos próprios modelos.
grant select (template_reasons, templates_checked_at) on app.whatsapp_connections to app_tenant;
