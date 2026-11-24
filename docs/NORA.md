# Integração com a Nora Finance (BRS)

## Situação (23/11/2026)

O Prof. Jean pediu ao Luigi (Nora) um ambiente de testes para o grupo. Ainda sem acesso. O protótipo
funciona sem a Nora: `TestBRS` (ERC-20, 2 casas = centavos) + mock local do emissor reproduzem o fluxo
do white paper (§9.2):

1. a operadora fecha o período e a fatura → o gateway pede um **on-ramp Pix** ao emissor;
2. o cliente paga o Pix → o emissor recebe os reais (reserva +);
3. um **minter autorizado** chama `TestBRS.mintForPix(vault, valor, idPix, (subId, período))`; o id
   end-to-end do Pix (32 caracteres) vira `bytes32` e só pode ser mintado uma vez;
4. o cofre credita o período no mesmo bloco; depois da janela de disputa, divide;
5. quem recebe BRS chama `redeem` → o emissor paga Pix para conta em nome do titular (reserva −).

Código: `services/src/offchain.ts` — interface `NoraClient`, implementações `MockNora` (ativa) e
`NoraSandbox` (stub, `NORA_MODE=sandbox`, `NORA_BASE_URL`, `NORA_API_KEY`).

## O que precisamos da Nora (para o sandbox)

1. Credenciais de **teste** (API key de sandbox) e documentação da API REST de parceiros.
2. Endpoint de criação de cobrança/on-ramp Pix com referência nossa (subId/período) e, no sandbox, um
   jeito de **simular o pagamento** do Pix.
3. **Webhook** de Pix recebido / BRS mintado, com o id end-to-end do Pix e assinatura do webhook.
4. Onde o BRS de teste é mintado: rede de teste pública (qual? endereço do contrato?) ou possibilidade
   de mintar para um endereço nosso. No white paper pedimos deploy nativo na nossa rede Besu; para a
   disciplina basta qualquer testnet.
5. Endpoint de **resgate** (burn → Pix de saída) e de consulta de reservas/supply de teste.
6. Limitações do sandbox (valores, frequência, KYB de teste) e se podemos citar a Nora no vídeo.

## Plano quando chegar o acesso

- Implementar `NoraSandbox` com os endpoints reais (createOnRamp, webhook, redeem).
- Se o BRS de teste estiver numa testnet pública: manter `TestBRS` na rede Besu e usar o sandbox como
  fonte do evento “Pix recebido + mint confirmado”, reconciliando pelo id do Pix (a reconciliação já compara
  ledger do emissor × cadeia).
- Prazo: entrega PD3 em 29/11 — se o acesso não vier até ~27/11, o vídeo apresenta o mock e a Nora como
  parceria **em negociação** (cenário).

## Rascunho de resposta ao Luigi

> Oi, Luigi! Obrigado pela disponibilidade, e obrigado, Prof. Jean, pela ponte.
>
> Somos o grupo do LeaseChain (INE5458/UFSC): contratos de assinatura de veículos B2B numa rede
> permissionada (Hyperledger Besu/QBFT), em que o pagamento mensal é liquidado em BRS e repartido
> automaticamente entre a operadora, o fundo de recebíveis que financia a frota e a plataforma.
> Já temos um protótipo funcionando com um token de teste próprio que simula o fluxo da Nora.
>
> Gostaríamos de testar, só em sandbox e sem recursos reais:
> 1. criação de cobrança Pix (on-ramp) com uma referência nossa, e simulação do pagamento;
> 2. o webhook de Pix recebido/BRS mintado (com o id end-to-end do Pix);
> 3. o resgate (burn → Pix de saída) e a consulta de supply/reservas de teste.
>
> Precisaríamos de credenciais de teste, da documentação da API de parceiros e de saber em qual rede o
> BRS de teste é emitido. Nosso prazo de entrega é domingo, 29/11; se não der tempo, apresentamos a
> integração como próxima etapa e seguimos depois da disciplina, se fizer sentido para vocês.
>
> Também queremos confirmar se podemos mencionar a Nora no vídeo da apresentação.
>
> Obrigado!
> Carlos Eduardo Botelho e grupo (Luis Felipe Feyh, Pedro Magri, Lucas Ladwig)
