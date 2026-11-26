UUID := $(shell python3 -c "import json;print(json.load(open('metadata.json'))['uuid'])")
INSTALL_DIR := $(HOME)/.local/share/gnome-shell/extensions/$(UUID)

.PHONY: pack install uninstall clean

pack: $(UUID).shell-extension.zip

$(UUID).shell-extension.zip: extension.js metadata.json schemas/*.gschema.xml LICENSE
	gnome-extensions pack --force --extra-source=LICENSE .

install: pack
	gnome-extensions install --force $(UUID).shell-extension.zip
	@echo "Log out and back in (Wayland), then: gnome-extensions enable $(UUID)"

uninstall:
	gnome-extensions uninstall $(UUID)

clean:
	rm -f *.shell-extension.zip schemas/gschemas.compiled
