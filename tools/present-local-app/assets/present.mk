.PHONY: present
# Project-relative copy of the present-local-app scripts/ and assets/ (shared with the Mac).
PRESENT_KIT ?= tools/present-local-app
PRESENT_HOST_PORT ?= auto
present:
	@bash $(PRESENT_KIT)/scripts/open-on-mac.sh --session .present-session "$(PRESENT_HOST_PORT)"
