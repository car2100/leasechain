# Integração com a Nora Finance (BRS)

## Situação (27/11/2026)

- O Prof. Jean apresentou o grupo ao Luigi (Nora). O Luigi liberou o sandbox (somente teste, sem recurso real) e pediu foco no fluxo **Pix → mint** e na **consulta de status**.
- Organização `INE5458` criada no painel da Nora (app.nora.finance), ambiente **Sandbox**, com API key de teste guardada só no `.env`.
- 27/11: a Nora provisionou o whitelister da organização na Base Sepolia (`0xf8bd626b13aa5d9b05d2127c1fc179a216b9aff2`), com a carteira `0xE56A12dd637b29D93136e2b376aC9B94543c570d` como dona. A carteira foi registrada como destino dos mints (limite R$ 50.000/dia). Para ativá-la, a própria carteira assina o `grant` no whitelister (gás em ETH de teste da Base Sepolia) e o txHash vai para `POST /v2/wallets/:id/submit`.
- 27/11: grant assinado (tx `0x550ee6a65cb917b2529beccbb5a5b6a11a46e615c18c58f76f99c1a7ef3247bb` na Base Sepolia; gás pago com ETH de teste do faucet da Coinbase). Carteira `active`/`synced`. A demo completa e o pagamento em dobro rodaram contra o sandbox real: cada Pix virou um intent concluído, com mint de BRS de teste na Base Sepolia, e a reconciliação fechou com `BACKING_OK`.

## Como o protótipo usa o sandbox

`NORA_MODE=sandbox` troca o emissor simulado pelo adaptador `NoraSandbox` (`services/src/offchain.ts`). Os passos da demo continuam os mesmos.

1. A operadora fecha o período; o gateway cria a cobrança na Nora: `POST /v2/intents/onramp` com o valor da fatura, a carteira de destino do LeaseChain na Base Sepolia e uma `clientReference` única (`lc-<deploy>-<contrato>-<período>-…`).
2. No sandbox ninguém paga: a Nora simula o Pix e o intent avança sozinho (`awaiting_fiat_payment → fiat_received → minting → completed`). O gateway consulta `GET /v2/intents/:id` a cada 3–10 s.
3. Com o intent `completed`, o gateway procura na Base Sepolia a transferência de BRS de teste para a carteira (contrato `0x0000884179F857221EFC49C21BCb94af93CEB125`, 6 casas).
4. O relay credita o mesmo valor no cofre da rede LeaseChain com `TestBRS.mintForPix`, usando o `txid` do Pix como chave. Um Pix só pode ser creditado uma vez (`DuplicatePix`).
5. A reconciliação compara três fontes: intents concluídos na Nora, créditos na rede LeaseChain e o saldo de BRS da carteira na Base Sepolia (`BACKING_OK` / `BACKING_SHORT`).

Na rede LeaseChain o `TestBRS` passa a ser um espelho 1:1 do BRS de teste mantido na Base Sepolia. O deploy nativo do BRS na rede Besu continua sendo a meta do white paper (§9).

Os casos de falha da demo continuam valendo: em `pay1`, a Nora conclui o mint, mas o relay até o cofre falha (simulado) e a reconciliação detecta `PIX_NOT_MINTED`; o reenvio é rejeitado por `DuplicatePix`; no pagamento em dobro, cada Pix é um intent separado na Nora.

Resgate (burn → Pix de saída) ainda não usa a API da Nora: o pagamento do resgate continua simulado localmente.

## Configuração

No `.env` (fora do git):

```
NORA_MODE=sandbox
NORA_BASE_URL=https://sandbox.api.nora.finance
NORA_API_KEY=sk_test_...
```

Opcionais: `NORA_WALLET` (endereço da carteira de destino; sem ele, a carteira é derivada da seed no índice `NORA_WALLET_INDEX`), `NORA_CHAIN` (`base`, `ethereum` ou `polygon`; padrão `base`), `NORA_CHAIN_RPC` (vazio desliga a consulta on-chain), `NORA_WALLET_INDEX` (padrão 20), `NORA_TIMEOUT_SECONDS` (padrão 300).

Verificação rápida:

```bash
cd services
node src/cli.ts nora                          # API, carteira, saldo de BRS na Base Sepolia, últimos intents
node src/cli.ts nora register-wallet 5000000  # registra a carteira de destino (limite em centavos)
node src/cli.ts nora grant                    # assina o grant no whitelister e envia o txHash para a Nora
```

Depois de trocar o modo, faça um deploy novo (`make redeploy` ou "New deployment" no painel) para não misturar registros do emissor simulado com os do sandbox.

## Rodar o modo sandbox em outro computador (colegas do grupo)

O modo padrão (`mock`) não precisa de conta nenhuma. Para usar a Nora de verdade:

1. O Carlos convida o seu e-mail em app.nora.finance → Team → Invite member (organização INE5458, ambiente Sandbox).
2. Aceite o convite, vá em API Keys → Create API key e libere o seu IP público em "IP access".
3. `cp .env.example .env` e preencha `NORA_MODE=sandbox` e `NORA_API_KEY`. Mantenha `NORA_WALLET=0xE56A12dd637b29D93136e2b376aC9B94543c570d`, a carteira do grupo já autorizada.
4. `cd services && node src/cli.ts nora` deve mostrar a carteira `active synced`. Depois `make redeploy` e `make demo`.

Ninguém precisa da seed do Carlos: a carteira só recebe os mints, e o adaptador usa apenas o endereço. A seed só é necessária para registrar carteiras novas ou assinar outro grant.

## Limites conhecidos do sandbox

- Valor mínimo de R$ 5,00. O painel avisa que valores de R$ 5 a R$ 10 disparam cenários de teste (a lista ainda não foi documentada).
- A resposta do intent não traz o id end-to-end do Pix nem o hash do mint; usamos `pixPayment.txid` e localizamos o mint pela transferência na Base Sepolia.
- A API key aceita só os IPs cadastrados e expira em 7 dias (03/12/2026).
