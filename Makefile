# The same commands as every repo built from repo-starter, plus the router's own.

-include .env
export

.PHONY: help up down dev test lint format smoke bench seed demo estimate

help: ## List the commands
	@grep -E '^[a-z]+:.*## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*## "}; {printf "  make %-9s %s\n", $$1, $$2}'

up: ## Build the image and run the offline demo in it (traces in work/demo.db)
	mkdir -p work
	docker compose run --rm --build router

down: ## Remove the containers and the built image
	docker compose down --rmi local

dev: ## Run the offline demo on this machine (Node 26)
	$(MAKE) demo

test: ## Type check, then all tests with coverage
	pnpm typecheck
	pnpm test:coverage

lint: ## ESLint and Prettier, plus the Definition of Done check
	pnpm lint
	./scripts/check-dod.sh

format: ## Apply Prettier and ESLint fixes
	pnpm format

smoke: ## Build the image and run every command in it against the offline demo
	./scripts/smoke.sh

estimate: ## What the sample suite would cost, routed and always-Opus, without calling a model
	pnpm router estimate --suite examples/suite.json

bench: ## The README's number: the sample suite routed vs always Opus, on real models (costs money)
	pnpm router bench --suite examples/suite.json --out docs/bench.md

seed: ## Fill work/demo.db with demo traces to browse with runs, show, view and replay
	pnpm router bench --config examples/demo/router.json --pricing examples/demo/pricing.json \
		--suite examples/demo/suite.json --db work/demo.db

demo: seed ## The offline demo: bench, then write the routed run's trace page
	pnpm -s router view $$(pnpm -s router runs --db work/demo.db | grep '(routed)' | head -1 | cut -c1-8) \
		--db work/demo.db --out work/demo-trace.html
