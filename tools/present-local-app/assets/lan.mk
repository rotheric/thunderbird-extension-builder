.PHONY: lan present-vm
PRESENT_KIT ?= tools/present-local-app
lan:
	@bash $(PRESENT_KIT)/scripts/lan-on-mac.sh

present-vm:
	@test -s .lan-session || { echo 'Run make lan on the Mac first.' >&2; exit 1; }
	@PRESENT_ORIGIN_FILE=.lan-session PRESENT_SESSION_FILE=.present-session PRESENT_PORT=0 node $(PRESENT_KIT)/scripts/present.cjs http://localhost/
