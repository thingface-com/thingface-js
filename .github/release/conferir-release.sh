#!/bin/bash
# A conferência de uma release assinada antes de ela ir para um registry (F3 T14.12), no workflow de publicação de
# cada repositório (.github/release/conferir-release.sh). O original é o thingface-hub/tools/release/registries/
# conferir-release.sh, e o release.py ao lado é cópia do thingface-hub/tools/release/release.py: o
# conferir_workflows.py do hub reprova a cópia que divergir.
#
#   conferir-release.sh <pasta da release> <produto> <versão> <commit esperado> <arquivo>...
#
# 1. a chave pública é a deste repositório (release.pub, ao lado deste script) e não é a de teste;
# 2. cosign verify-blob do manifesto.txt (o cosign 3.1.3 do conferir.sh do hub, fixado pelo SHA-256; $COSIGN aponta
#    outro já conferido), sem log de transparência e sem rede: a âncora é a chave, como no CONFERIR.md;
# 3. release.py conferir --producao: o formato, a chave declarada, o SHA-256 de cada arquivo, nada a mais na pasta, o
#    SBOM do produto e a recusa da release de teste;
# 4. o produto, a versão e o commit do cabeçalho são os pedidos, e cada <arquivo> está no manifesto.
#
# Saída 0 confere e escreve em $GITHUB_OUTPUT (se houver) versao, commit e manifesto (o SHA-256 do manifesto.txt);
# 1 reprova; 2 erro de uso. Não escreve na pasta da release.
set -euo pipefail
AQUI=$(cd "$(dirname "$0")" && pwd)
[ $# -ge 5 ] || { echo "uso: conferir-release.sh <pasta> <produto> <versão> <commit> <arquivo>..." >&2; exit 2; }
pasta=$1 produto=$2 versao=$3 commit=$4
shift 4
PUB=${TF_RELEASE_PUB:-$AQUI/release.pub}
PY=${PYTHON:-python3}
command -v "$PY" >/dev/null 2>&1 || PY=python
falha() { echo "conferir-release: REPROVA: $*" >&2; exit 1; }
nativo() { if command -v cygpath >/dev/null 2>&1; then cygpath -w "$1"; else echo "$1"; fi; }
sem_rede() { local tuf r=0; tuf=$(mktemp -d); HTTPS_PROXY=http://127.0.0.1:9 HTTP_PROXY=http://127.0.0.1:9 NO_PROXY= TUF_ROOT=$tuf "$@" || r=$?; rm -rf "$tuf"; return $r; }

[ -f "$pasta/manifesto.txt" ] || falha "$pasta não tem manifesto.txt"
[ -f "$PUB" ] || falha "falta a chave pública $PUB (a de produção entra com a chave física, A8)"
case "$(basename "$PUB")" in *teste*) falha "a chave $(basename "$PUB") é a de teste: release de teste não vai para registry" ;; esac

# 2. a assinatura
COSIGN_VERSAO=3.1.3 # 06/08/2026, o mesmo do conferir.sh do hub (R16)
COSIGN_SHA=4629c757b7618056f8ddd7e2625ae9fdd94c0372a65049520bc7d9df9efc7f71 # cosign-linux-amd64
if [ -z "${COSIGN:-}" ]; then
    [ "$(uname -sm)" = "Linux x86_64" ] || falha "sem \$COSIGN, só no Linux x86_64 (o runner do GitHub)"
    d=$(mktemp -d)
    curl -fsSL --retry 3 -o "$d/cosign" \
        "https://github.com/sigstore/cosign/releases/download/v$COSIGN_VERSAO/cosign-linux-amd64"
    echo "$COSIGN_SHA  $d/cosign" | sha256sum --strict -c - >/dev/null || falha "o cosign baixado não tem o SHA-256 fixado"
    chmod +x "$d/cosign"
    COSIGN=$d/cosign
fi
saida=$(sem_rede "$COSIGN" verify-blob --key "$(nativo "$PUB")" --bundle "$(nativo "$pasta/manifesto.txt.sigstore.json")" \
    --insecure-ignore-tlog=true "$(nativo "$pasta/manifesto.txt")" 2>&1) || falha "a assinatura do manifesto não confere: $saida"
echo "  ok  assinatura do manifesto.txt pela chave $(basename "$PUB")"

# 3. o manifesto, os arquivos, o SBOM e a recusa da release de teste
"$PY" -I -X utf8 "$(nativo "$AQUI/release.py")" conferir "$(nativo "$pasta")" --chave "$(nativo "$PUB")" --producao ||
    falha "release.py conferir --producao reprovou"

# 4. o que este workflow pediu
campo() { sed -n "s/^# $1: //p" "$pasta/manifesto.txt" | tr -d '\r'; }
[ "$(campo produto)" = "$produto" ] || falha "produto $(campo produto), pedido $produto"
[ "$(campo versao)" = "$versao" ] || falha "versão $(campo versao), pedida $versao"
[ "$(campo commit)" = "$commit" ] || falha "commit $(campo commit), o da tag é $commit"
for a in "$@"; do
    grep -v '^#' "$pasta/manifesto.txt" | awk -v f="$a" '$2 == f { achou = 1 } END { exit !achou }' ||
        falha "$a não está no manifesto"
done
m=$(sha256sum "$pasta/manifesto.txt" | cut -d' ' -f1)
echo "  ok  $produto $versao, commit $commit, manifesto $m: $*"
if [ -n "${GITHUB_OUTPUT:-}" ]; then
    { echo "versao=$versao"; echo "commit=$commit"; echo "manifesto=$m"; } >>"$GITHUB_OUTPUT"
fi
