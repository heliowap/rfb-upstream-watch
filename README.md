# rfb-upstream-watch

Vigia os repositórios públicos da Receita Federal no GitHub e abre uma issue de revisão num
tracker privado quando um deles muda.

| Repositório vigiado                               |
| ------------------------------------------------- |
| `ReceitaFederal/calculadora-rtc-regime-regular`   |
| `ReceitaFederal/calculadora-rtc-simples-nacional` |
| `ReceitaFederal/calculadora-rtc-gerador-danfse`   |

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
