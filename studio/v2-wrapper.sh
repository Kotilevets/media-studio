#!/bin/sh
set -eu
export V2_NO_CLOUD=1
case "${1:---help}" in
  init|status|save|log|comments|restore|diff|help|--help|--version|-h|-v) exec /usr/local/libexec/v2-real "$@" ;;
  *) printf '%s\n' 'This media-studio v2 wrapper permits local commands only. login, push, clone and update are disabled.' >&2; exit 64 ;;
esac
