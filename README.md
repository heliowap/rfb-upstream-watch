# rfb-upstream-watch

Vigia os repositórios públicos da Receita Federal no GitHub e os arquivos publicados em duas
páginas do Portal Nacional da NFS-e, e abre uma issue de revisão num tracker privado quando um
deles muda.

| Repositório vigiado                               |
| ------------------------------------------------- |
| `ReceitaFederal/calculadora-rtc-regime-regular`   |
| `ReceitaFederal/calculadora-rtc-simples-nacional` |
| `ReceitaFederal/calculadora-rtc-gerador-danfse`   |

| Página vigiada                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------- |
| [Notas técnicas e anexos da reforma tributária](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/rtc)              |
| [Documentação atual (leiautes de produção)](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/documentacao-atual) |

## Como funciona

[`pins.json`](pins.json) guarda, por repositório, o commit já revisado (`reviewed`) e, enquanto
uma revisão está aberta, o commit que ela cobre e o número da issue (`pending`).

O workflow [`watch.yml`](.github/workflows/watch.yml) roda nos dias úteis às 09:17 UTC e
compara cada repositório com o `pins.json`:

| Estado                                      | O que o vigia faz                                                                   |
| ------------------------------------------- | ----------------------------------------------------------------------------------- |
| Sem `pending`, nada mudou                   | Nada                                                                                |
| Sem `pending`, o repositório mudou          | Abre uma issue `needs-triage` e grava `pending`                                     |
| `pending` com a issue aberta, mudou de novo | Atualiza o título e a descrição da mesma issue, comenta e move `pending.head`       |
| `pending` com a issue fechada               | Move `reviewed` para `pending.head` e apaga `pending`; se mudou de novo, abre outra |

Fechar a issue é o único passo humano: a execução seguinte grava a revisão aqui, num commit do
`github-actions[bot]`. Há no máximo uma issue aberta por repositório vigiado.

A issue lista os commits novos e os arquivos alterados por tipo: tabelas em SQL, XSD, notas
técnicas, casos de teste e código. Se o histórico foi reescrito, ela avisa e lista os commits
mais recentes.

### Páginas do Portal Nacional

Para cada página, `pins.json` guarda em `reviewed` o endereço de cada arquivo publicado (PDF,
planilha, ZIP, XSD) e o SHA-256 do conteúdo baixado por `@@download/file`. O endereço puro
devolve uma página HTML que muda a cada visita. O estado de cada página segue a tabela acima,
com o conjunto de arquivos no lugar do commit: há no máximo uma issue aberta por página, que
lista os arquivos novos, retirados e alterados no mesmo endereço.

Um arquivo que deixa de carregar com erro 4xx fica registrado com o status, por exemplo
`HTTP 401` para os arquivos da Produção Restrita que exigem acesso. Erro 5xx ou de rede não muda
nada: a página é conferida de novo na execução seguinte. A linha de base de `reviewed` é o
conteúdo das páginas em 14/12/2026. O vigia só guarda endereços públicos e resumos dos arquivos.

## Agendamento

O GitHub desativa o agendamento de um repositório público depois de 60 dias sem atividade. Quando
o último commit tem 45 dias ou mais, o vigia grava a data em [`keepalive.txt`](keepalive.txt) e
faz um commit. Se mesmo assim o agendamento for desativado, reative em Actions → Vigia →
Enable workflow, ou com `gh workflow enable watch.yml`.

## Segredos

| Segredo        | Conteúdo                                                                                  |
| -------------- | ----------------------------------------------------------------------------------------- |
| `TARGET_REPO`  | `dono/nome` do tracker que recebe as issues                                               |
| `TARGET_TOKEN` | Token fine-grained com acesso só a esse repositório e permissão Issues: leitura e escrita |

Sem eles, o vigia só falha quando precisa abrir ou ler uma issue, com uma mensagem que diz o que
falta. O nome do tracker nunca aparece no log. O token expira: crie outro e troque o segredo
antes da data de expiração.

## Rodar localmente

Precisa só do Node 22, sem dependências.

```sh
node --test          # testes, com a API do GitHub simulada
node watch.mjs       # simulação: mostra o que faria, sem escrever nada
```

`GITHUB_TOKEN` é opcional e só aumenta o limite de chamadas à API.
