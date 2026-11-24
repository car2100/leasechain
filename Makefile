FORGE ?= $(HOME)/.foundry/bin/forge
ANVIL ?= $(HOME)/.foundry/bin/anvil

.PHONY: install build test network up down deploy redeploy demo dashboard reconcile scenarios anvil anvil-demo clean-chain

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
	docker compose -f network/docker-compose.yml up -d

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
