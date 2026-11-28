#!/usr/bin/env bash
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
fail=0
ok() { printf "  ok    %s\n" "$1"; }
bad() { printf "  FAIL  %s\n        %s\n" "$1" "$2"; fail=1; }

command -v git >/dev/null && ok "git" || bad "git" "install git"
command -v curl >/dev/null && ok "curl" || bad "curl" "install curl"
command -v python3 >/dev/null && ok "python3 $(python3 -c 'import platform; print(platform.python_version())')" || bad "python3" "install Python 3"
if command -v docker >/dev/null && docker info >/dev/null 2>&1; then ok "docker daemon"; else bad "docker" "install Docker and start it (Windows: Docker Desktop with WSL2 integration)"; fi
docker compose version >/dev/null 2>&1 && ok "docker compose" || bad "docker compose" "install the Compose v2 plugin"
if command -v node >/dev/null && node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=18)?0:1)'; then
  ok "node $(node --version)"
else
  bad "node >= 22.18" "install Node 22.18+ (runs .ts files directly), e.g. nvm install 22"
fi
FORGE="$HOME/.foundry/bin/forge"; [[ -x $FORGE ]] || FORGE=forge
if "$FORGE" --version 2>/dev/null | grep -q "forge Version"; then ok "foundry ($FORGE)"; else bad "foundry" "curl -L https://foundry.paradigm.xyz | bash && foundryup"; fi
[[ -f contracts/lib/openzeppelin-contracts/package.json && -f contracts/lib/forge-std/src/Test.sol ]] && ok "git submodules" || printf "  info  submodules not fetched yet (make install does it)\n"
for p in 8645 4100; do
  if (exec 3<>/dev/tcp/127.0.0.1/$p) 2>/dev/null; then printf "  info  port %s already in use (fine if it is this project's network/dashboard)\n" "$p"; fi
done
[[ $fail -eq 0 ]] && echo "doctor: all set" || { echo "doctor: fix the items above"; exit 1; }
