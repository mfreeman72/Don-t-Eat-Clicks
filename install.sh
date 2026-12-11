#!/usr/bin/env bash
# Links the Don't Eat Clicks extension into the current user's Cinnamon
# extensions directory. Cinnamon requires the directory name to match the
# extension's uuid, which is why the extension lives in its own subdirectory
# inside files/, the same layout the Cinnamon Spices website uses.

set -euo pipefail

UUID="dont-eat-clicks@mfreeman72"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/${UUID}/files/${UUID}"
DEST="${XDG_DATA_HOME:-$HOME/.local/share}/cinnamon/extensions/${UUID}"

if [ ! -f "${SRC}/metadata.json" ]; then
    echo "Cannot find ${SRC}/metadata.json" >&2
    exit 1
fi

mkdir -p "$(dirname "${DEST}")"

if [ -L "${DEST}" ]; then
    rm "${DEST}"
elif [ -e "${DEST}" ]; then
    echo "${DEST} already exists and is not a symlink; remove it first." >&2
    exit 1
fi

ln -s "${SRC}" "${DEST}"

echo "Installed ${UUID} -> ${SRC}"
echo
echo "Enable it in the Extensions settings (cinnamon-settings extensions),"
echo "then restart Cinnamon with Ctrl+Alt+Esc if it does not appear there yet."
