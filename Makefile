.DEFAULT_GOAL := help
.PHONY: help build demo demo-step present

help: ## Show this help
	@awk 'BEGIN {FS = ":.*## "} /^[a-zA-Z_-]+:.*## / {printf "  %-10s %s\n", $$1, $$2}' $(MAKEFILE_LIST)

node_modules: package.json package-lock.json
	npm ci
	@touch node_modules

build: node_modules ## Build the extension into build/ (npm run build)
	npm run build

demo: node_modules ## Serve the browser demo (slides + the real app over sample mail) on 127.0.0.1:5180
	OLLAMA_URL=$${OLLAMA_URL:-http://localhost:11434} npx vite --config demo/vite.config.ts --port 5180 --strictPort

demo-step: ## Run one scripted demo step against the presenter: make demo-step STEP=next (see demo/README.md)
	@bash demo/step.sh $(STEP)

# Project-relative copy of the present-local-app scripts/ and assets/ (shared with the Mac).
PRESENT_KIT ?= tools/present-local-app
PRESENT_HOST_PORT ?= auto
present: ## On the Mac: open the live presentation viewer (tunnel to the VM presenter)
	@bash $(PRESENT_KIT)/scripts/open-on-mac.sh --session .present-session "$(PRESENT_HOST_PORT)"
