FORGE ?= $(firstword $(wildcard $(HOME)/.foundry/bin/forge) forge)
ANVIL ?= $(firstword $(wildcard $(HOME)/.foundry/bin/anvil) anvil)
RPC_CHECK = curl -sf -X POST -H "content-type: application/json" --data '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}' http://127.0.0.1:8645

.PHONY: doctor setup install build test network up down deploy redeploy demo dashboard reconcile scenarios anvil anvil-demo clean-chain

doctor:
	./scripts/doctor.sh

setup: doctor install up deploy
	@echo "ready: make dashboard  (http://127.0.0.1:4100)  or  make demo"

install:
	git submodule update --init --recursive
	cd services && npm ci

build:
	cd contracts && $(FORGE) build

test:
	cd contracts && $(FORGE) test

network:
	./network/setup.sh

up: network
	UID_GID=$$(id -u):$$(id -g) docker compose -f network/docker-compose.yml up -d
	@printf "waiting for QBFT blocks on 127.0.0.1:8645 "; \
	for i in $$(seq 1 90); do \
	  $(RPC_CHECK) | grep -q '"result":"0x[1-9a-f]' && { echo " ready"; exit 0; }; printf "."; sleep 2; \
	done; echo " timed out: docker compose -f network/docker-compose.yml logs rpc"; exit 1

down:
	docker compose -f network/docker-compose.yml stop

deploy: build
	cd services && node src/cli.ts deploy

redeploy: build
	cd services && node src/cli.ts deploy --force

demo:
	cd services && node src/cli.ts demo

dashboard:
	cd services && node src/server.ts

reconcile:
	cd services && node src/cli.ts reconcile --fix

scenarios:
	python3 scenarios/unit_economics.py

anvil:
	$(ANVIL) --port 8545 --gas-price 0 --base-fee 0 --block-time 1

anvil-demo: build
	cd services && RPC_URL=http://127.0.0.1:8545 NETWORK=anvil node src/cli.ts deploy --force && RPC_URL=http://127.0.0.1:8545 NETWORK=anvil node src/cli.ts demo

clean-chain:
	docker compose -f network/docker-compose.yml down
	rm -rf network/nodes network/generated network/genesis.json network/nodes-allowlist.toml network/.env deployments/besu.json services/data/besu-*
