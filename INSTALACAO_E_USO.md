# SGPI–PAPI v1.4.0-alpha.1 — Instalação e uso

> **Atualização v1.5:** o sistema agora tem login com perfis (administração, gestão da escola, professor). Veja a seção "Acesso e segurança" no fim deste documento. Os itens abaixo que citam o caso fictício referem-se ao modo de teste (usado pela equipe técnica) — **a versão de uso não carrega casos fictícios**. Texto original desta seção: Ainda não há login, perfis de acesso nem criptografia
> (ver `PENDENCIAS_V1_4.md`). Não cadastre estudantes reais.

## 1. Requisito único

**Node.js 22.13 ou superior (recomendado: 24 LTS)** — https://nodejs.org

Não é preciso `npm install`, Rust nem internet: a interface já vem compilada (`dist-local/`) e o
banco SQLite é o embutido no próprio Node.js.

Para conferir: abra o Prompt de Comando e digite `node --version` (deve mostrar v22.13 ou maior).

## 2. Como abrir

**Windows:** dê dois cliques em **`INICIAR_SGPI.bat`**.
**macOS / Linux:** execute `./iniciar-sgpi.sh` no terminal.
**Alternativa (qualquer sistema):** `node server/servidor.mjs`

O navegador abre em **http://127.0.0.1:4173/**. Mantenha a janela preta aberta enquanto usa o sistema;
para encerrar, feche-a (ou Ctrl+C).

- Os dados ficam na pasta **`dados/`** (banco `gestao-inclusao.db`, arquivos originais, exportações e backups).
- Porta ocupada? `node server/servidor.mjs --port=4180`
- O servidor só aceita conexões do próprio computador (127.0.0.1) e exige um token de sessão gerado a cada execução.

## 3. Motor de IA

| Situação | Comportamento |
|---|---|
| **Sem** `OPENAI_API_KEY` (padrão) | **Motor local determinístico**: lê `.txt`, `.md` e `.docx`; extrai frase a frase; cruza evidências por temas pedagógicos; propõe análises, contradições e objetivos conservadores. Não lê PDF/imagens. |
| **Com** `OPENAI_API_KEY` | Usa a IA externa com as mesmas regras metodológicas do backend Rust (extração não é análise, sem diagnóstico, etc.). Lê também PDF. |

Para usar a IA no Windows: `set OPENAI_API_KEY=sua_chave` e depois `node server\servidor.mjs` na mesma janela.
Em ambos os casos, **tudo continua como proposta até validação humana**.

## 4. Roteiro de teste com o caso fictício (≈ 15 minutos)

O **Painel** mostra o percurso do estudante (19 etapas) e cada etapa é clicável.

1. **Painel → "Carregar caso fictício de demonstração"** — cria consultoria, escola, o estudante *Lucas Teste Fictício*, logos, foto e 6 documentos-fonte.
2. **Documentos → "Extrair todos os pendentes"**.
3. **Revisão da extração** — revise; "Validar itens revisados" valida em lote **exceto hipóteses/inferências**, que exigem decisão individual (descarte a hipótese da avaliadora).
4. **Análise e contradições → "Cruzar evidências"** — confira potencialidades/barreiras/necessidades e a **contradição família × escola** sobre leitura; registre o esclarecimento; valide as propostas. Observe que o relatório clínico (TDAH fictício) **não** vira barreira.
5. **Estudo de Caso** → montar → validar seções → validar.
6. **API Analítica** → montar → validar seções → validar → exportar Word/PDF.
7. **Planejamento PEI** → "Preencher com linha de base fictícia" → registrar → "Propor objetivo" → aprovar. Use também "Localizar objetivos anteriores validados".
8. **Apoios (motor de decisão)** → "Executar motor de decisão" → revise fundamentação (P/B/N-__), intensidade, indicador, critério de redução e salvaguardas → valide.
9. **PEI e PAC** → adicione um item ao PAC → montar → validar seções → "Validar PEI" → exportar.
10. **PAEE** → preencha *responsável, forma de oferta, local, frequência e duração* → montar → validar → exportar. (Sem esses dados a validação é bloqueada.)
11. **Guia do Estudante** → montar → validar → exportar.
12. **Provas Adaptadas** → "Preencher com prova fictícia" → registrar → **"Adaptar com o motor de decisão"**. Veja no item 1 (habilidade de leitura) que a *leitura mediada* **não** é aplicada automaticamente, e no item 3 (produção escrita) que o *registro alternativo* também não — salvaguardas da habilidade avaliada. Valide e exporte a **prova do estudante** e o **registro de adaptação**.
13. **Material Acessível** → "Preencher com texto fictício" → registrar → adaptar → preencha definições do glossário → validar → exportar.
14. **Acompanhamento** → registre desempenho com nível de apoio; **Revisão do PEI** → registre a revisão.
15. **Auditoria** → veja a trilha de validações, decisões e exportações. **Configurações** → "Criar cópia de segurança".

Arquivos para importação manual (menu Documentos) estão em **`exemplos/`**.

## 5. Regras que o sistema impõe

- Item extraído só vira evidência após validação humana; hipóteses não entram em lote.
- Diagnóstico clínico nunca gera barreira; contradições são preservadas até o esclarecimento.
- API só após Estudo de Caso validado; motor de decisão, Guia, Provas e Materiais só após API validada.
- Remontagens **nunca** sobrescrevem seções validadas ou editadas pelo profissional (Estudo de Caso, API, PEI, PAEE, Guia, itens de prova, materiais).
- Provas: nenhuma alternativa é removida; apoios que alterariam a habilidade avaliada ficam bloqueados para decisão profissional.
- Materiais: nenhum conteúdo é suprimido; o sistema não inventa definições (glossário é preenchido pelo professor).
- Documentos não validados saem com a marca **RASCUNHO**.

## 6. Aplicativo desktop (Tauri) — para desenvolvimento

O código Tauri continua no projeto (`src-tauri/`). Em uma máquina Windows com internet, Rust e Node:

```
npm install
npm run preflight
npm run build
cargo check --manifest-path src-tauri/Cargo.toml
npm run tauri:build
```

Ou execute `BUILD_WINDOWS.ps1`. **Este build não pôde ser executado no ambiente desta entrega** (sem acesso ao npm/crates.io) — ver pendências.

## 7. Testes (desenvolvedores)

- Pré-voo: `node scripts/preflight.mjs`
- Unitários: `npm install` e `node scripts/run-unit-tests.mjs`; depois `python tests/unit/check_exports.py`
- Aceite ponta a ponta: `pip install playwright pypdf python-docx && playwright install chromium`, depois `./scripts/run-acceptance.sh`
- Recompilar a interface local: `npm install` e `node scripts/build-local.mjs`


## Acesso e segurança (v1.5)

- **Primeiro acesso:** cria o login da administração (consultoria). Senhas: mínimo 8 caracteres com letras e números; guardadas com *scrypt* (nunca em texto aberto).
- **Perfis:**
  - **Administração:** todas as escolas, cadastro de escolas, configurações (IA, logo, cópia de segurança) e todos os usuários.
  - **Gestão da escola (direção/coordenação):** todo o sistema, somente da própria escola; cria logins da própria escola.
  - **Professor(a):** Painel, Planejamento (Planejamento PEI, Plano curricular, PEI e PAC, Apoios, PAEE), Módulos (Guia, Provas, Material, BNCC) e Acompanhamento (Acompanhamento, Revisão do PEI), somente da própria escola.
- **Sessão:** cookie protegido, encerra após 8 horas sem uso; 5 senhas erradas bloqueiam o login por 5 minutos.
- **Auditoria:** cada registro traz o usuário (preenchido pelo servidor).
- **Recuperação da administração:** `REDEFINIR_SENHA.bat` (gera senha temporária, só no próprio computador).
- **Modo de teste:** casos fictícios e botões "Preencher com…" só aparecem com `SGPI_TEST_MODE=1` (testes automáticos).
