# Deploy (Vercel + PostgreSQL)

## Banco de dados
Qualquer PostgreSQL 15+ serve. Os mais simples a partir da Vercel:
- **Neon** (Vercel → Storage → Create Database → Neon): cria `DATABASE_URL` e `DATABASE_URL_UNPOOLED` no projeto automaticamente.
- **Supabase** (integração da Vercel ou projeto próprio): use a connection string em `DATABASE_URL` (ou a integração, que cria `POSTGRES_URL`).

O usuário do banco precisa poder criar papéis e extensões (`btree_gist`, `pgcrypto`); os papéis "owner" do Neon e o `postgres` do Supabase podem.

## Migrações
Rodam **automaticamente no build de produção** da Vercel (`vercel.json` → `npm run db:migrate:vercel && npm run build`).
O passo `db:migrate:vercel` (`scripts/vercel-migrate.ts`) olha `VERCEL_ENV`:

- `production`: roda `npm run db:migrate` antes do `next build`. Se a migração falhar, o build falha e nada é publicado.
- `preview` e `development` (prévias de PR/branch e `vercel dev`): **não migra**. O log do build mostra
  `⏭ Migrações puladas: ambiente "preview" ...` e o build segue. Assim uma prévia nunca altera o banco de
  produção antes do merge, mesmo que as variáveis do banco estejam marcadas também para Preview.
- sem `VERCEL_ENV` (não deveria acontecer na Vercel): migra, como antes, para não deixar a produção sem migrações.

`npm run db:migrate` chamado direto (local, CI, scripts) continua migrando sempre, sem olhar `VERCEL_ENV`.
A conexão usada é a direta quando existir (`MIGRATION_DATABASE_URL` → `DATABASE_URL_UNPOOLED` →
`POSTGRES_URL_NON_POOLING` → `DATABASE_URL`). Cada migração é aplicada uma única vez e dentro de transação.

**Efeito colateral nas prévias:** se o PR traz uma migração nova e a prévia usa o banco de produção, a prévia
roda o código novo contra o schema antigo e pode quebrar (tabela ou coluna inexistente) até o merge. O caminho
certo é dar à Preview um **banco separado** (Neon: uma branch do banco; ou outro banco qualquer) com as variáveis
marcadas só para Preview, e migrá-lo à mão quando preciso: `DATABASE_URL="<url do banco de preview>" npm run db:migrate`.

## Variáveis de ambiente (Production)
| Variável | Valor |
|---|---|
| `DATABASE_URL` | criada pela integração do banco |
| `APP_URL` | URL pública, ex.: `https://ge.vercel.app` |
| `DEFAULT_TIMEZONE` | `America/Sao_Paulo` |
| `CRON_SECRET` | valor aleatório longo (a Vercel envia no cabeçalho do cron) |
| `MAKE_WAITLIST_WEBHOOK_URL` | endereço do webhook do Make que recebe cada pessoa nova da lista de espera (planilha e aviso por e-mail). É **secreto**: quem tem o endereço consegue enviar dados para o cenário. Só aceita `https` em `make.com`. Sem ela, nada é enviado e o cadastro na lista funciona igual |
| `RESEND_API_KEY` e `EMAIL_FROM` | e-mail transacional (recuperação de senha e confirmação de e-mail). Só valem se o provedor escolhido na F-02 for o Resend; `EMAIL_FROM` é um remetente de domínio verificado, como `Gê <nao-responda@seudominio.com.br>`. Sem elas, em produção, a tela "Esqueci minha senha" avisa que a recuperação por e-mail ainda não está ativa (nada é enviado) |
| `NEXT_PUBLIC_CONTACT_EMAIL` | opcional — e-mail real de contato |

## Plano Hobby (gratuito)
- Cron da Vercel só **uma vez por dia** (`5 12 * * *` no `vercel.json`, 12:05 UTC = 09:05 em Brasília). Para despachar a cada 5 min, o repositório tem o
  workflow `.github/workflows/mensagens.yml` (GitHub Actions, gratuito). Configure em GitHub → Settings →
  Secrets and variables → Actions o secret `CRON_SECRET` com **o mesmo valor** da Vercel (e, se o domínio
  mudar, a variável `APP_URL`). O GitHub pode atrasar execuções agendadas em alguns minutos em horários de pico.
- Uso comercial requer o plano Pro, segundo os termos da Vercel.

## Depois do primeiro deploy
1. Abra a URL, crie sua conta e faça o onboarding.
2. Não rode `db:seed-demo` em produção (é bloqueado por padrão). Para apresentar a Gê com a conta vitrine
   no ambiente publicado, rode uma vez, de forma consciente:
   `ALLOW_DEMO_SEED=1 NODE_ENV=production DATABASE_URL="..." VITRINE_PASSWORD="..." npm run db:seed-vitrine`
   (a organização fica marcada como demonstração e isolada das contas reais).
   Sem acesso à credencial do banco (as variáveis do Neon na Vercel são sensíveis), use a rota interna:
   defina `VITRINE_SEED_TOKEN` (32+ caracteres) em Production, publique e abra uma vez
   `https://SEU-DOMINIO/api/interno/vitrine?chave=<VITRINE_SEED_TOKEN>` — a resposta traz o login e
   uma senha nova. Depois troque ou apague `VITRINE_SEED_TOKEN` (sem ela, a rota responde 404).
3. Ative backups no provedor do banco antes de cadastrar clientes reais.

## Solução de problemas do banco
Rode o diagnóstico (local ou com a URL de produção): `DATABASE_URL="..." npm run db:check`.

| Mensagem | Causa | Solução |
|---|---|---|
| `unrecognized configuration parameter "channel_binding"` / `"pgbouncer"` | parâmetros de outros clientes na URL (padrão do Neon/Prisma) | **corrigido**: a aplicação remove esses parâmetros automaticamente |
| "Tabelas não encontradas" (`42P01`) | migrações não rodaram | só o build de **produção** roda `db:migrate`; numa prévia, use um banco já migrado (veja Migrações). Em produção, confira se o deploy usou o `vercel.json` atual |
| "não pode criar papéis (CREATEROLE)" | usuário sem permissão | use o usuário dono (Neon: owner; Supabase: `postgres`) |
| "O papel app_tenant já existe… outro usuário" | servidor compartilhado com outro projeto | rode o `GRANT` indicado na mensagem ou use um banco novo |
| "Usuário ou senha incorretos" (`28P01`) | URL copiada errada ou senha trocada | copie de novo a connection string |
| "Nenhuma URL do banco definida" | nenhum banco conectado **a este ambiente** | Storage → conecte o banco marcando Production **e** Preview; depois Redeploy. Deploys de *preview* (branches/PRs) só recebem variáveis marcadas como Preview |
| variáveis com prefixo (`STORAGE_DATABASE_URL`…) | prefixo escolhido ao conectar o banco | **suportado**: o app reconhece o prefixo automaticamente |

Validado localmente simulando o Neon: servidor PostgreSQL novo, dono **sem** superusuário, URL com
`channel_binding=require` — migração, diagnóstico, 24 testes de integração (incluindo isolamento entre
empresas) e o fluxo completo no navegador passaram.
