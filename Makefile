.DEFAULT_GOAL := help
.PHONY: help build demo demo-step present

help: ## Show this help
	@awk 'BEGIN {FS = ":.*## "} /^[a-zA-Z_-]+:.*## / {printf "  %-10s %s\n", $$1, $$2}' $(MAKEFILE_LIST)

# The checkout is shared between the Mac and a Linux VM; native packages (rolldown, esbuild) are installed for one platform.
# node_modules/.platform records which one; on a mismatch node_modules is reinstalled for this machine.
PLATFORM_STAMP := node_modules/.platform
CURRENT_PLATFORM := $(shell node -e "console.log(process.platform+'-'+process.arch)")
ifneq ($(shell cat $(PLATFORM_STAMP) 2>/dev/null),$(CURRENT_PLATFORM))
.PHONY: node_modules
endif

node_modules: package.json package-lock.json
	@if [ -f $(PLATFORM_STAMP) ]; then echo "Platform changed ($$(cat $(PLATFORM_STAMP)) -> $(CURRENT_PLATFORM)), reinstalling node_modules..."; fi
	npm ci
	@echo "$(CURRENT_PLATFORM)" > $(PLATFORM_STAMP)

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
