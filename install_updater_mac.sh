#!/bin/bash
set -e
DIR="$(cd "$(dirname "$0")" && pwd)"
HOST_SH="$DIR/updater/native_host.sh"
chmod +x "$HOST_SH" "$DIR/updater/native_host.py"

JSON_CONTENT=$(cat <<EOF
{
  "name": "com.ets.waybill_updater",
  "description": "ETS Extension Auto-Updater",
  "path": "$HOST_SH",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://pmibcgcafkcneebmpcmldkfgekeellim/"
  ]
}
EOF
)

TARGETS=(
  "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
  "$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts"
  "$HOME/Library/Application Support/Yandex/YandexBrowser/NativeMessagingHosts"
)

for T in "${TARGETS[@]}"; do
  mkdir -p "$T"
  printf "%s
" "$JSON_CONTENT" > "$T/com.ets.waybill_updater.json"
  echo "Registered: $T/com.ets.waybill_updater.json"
done

echo "Done! 1-click auto-updater is ready for Chrome, Edge and Yandex Browser on macOS."
