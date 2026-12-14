#!/usr/bin/env python3
"""Releases assinadas do ThingFace (F2 T14.3; §10.2, item 14; R16): o manifesto, a conferência dele e os auxiliares
da montagem. Só a biblioteca padrão (Python 3.10 ou mais novo). Quem chama: assinar.sh, vm.sh e conferir.sh.

    release.py escrever <pasta> --cabecalho ARQ --chave PUB --chave-nome NOME (--teste | --producao)
    release.py conferir <pasta> --chave PUB [--producao]
    release.py sha256 <arquivo>
    release.py tar <saída.tar.gz> --prefixo P --mtime N [--excluir CAMINHO]... <origem[:destino]>...
    release.py sbom-cli <raiz do sdk> <saída .cdx.json> --sbom-py <tools/verificar/sbom.py>
    release.py imagem <imagem.docker.tar.gz>

O manifesto (`manifesto.txt`, formato 1) é o que se assina: um cabeçalho de linhas `# chave: valor` e uma linha
`<sha256>  <arquivo>` por artefato, no formato do `sha256sum` (que pula as linhas de comentário: `sha256sum --strict
-c manifesto.txt` confere os hashes sem este roteiro). A assinatura (`manifesto.txt.sigstore.json`) é do cosign e
quem a confere é o conferir.sh, ANTES deste `conferir`, que só lê o que já está assinado.

`conferir` reprova (saída 1) quando: o formato, um campo do cabeçalho ou uma linha está fora do esperado; a chave
declarada (chave-sha256) não é a chave dada; um arquivo listado falta, ou o SHA-256 dele diverge; a pasta tem arquivo
que o manifesto não lista; o SBOM do produto falta (T14.7: a release sem ele não confere), tem outro nome, não é
CycloneDX 1.6 do produto e da versão do manifesto, ou traz um componente de auditoria manual sem a data dela (T14.2); a imagem do servidor não traz a tag, o
commit (rótulo org.opencontainers.image.revision) e os digests do cabeçalho; ou, com --producao, a release é de teste.
"""

import argparse
import ast
import base64
import gzip
import hashlib
import importlib.util
import io
import json
import re
import sys
import tarfile
from pathlib import Path

FORMATO = "1"
MANIFESTO = "manifesto.txt"
ASSINATURA = "manifesto.txt.sigstore.json"
NOME_OK = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._@+-]*$")
LINHA = re.compile(r"^([0-9a-f]{64})  (\S+)$")
HEX40 = re.compile(r"^[0-9a-f]{40}$")
DIGEST = re.compile(r"^sha256:[0-9a-f]{64}$")
# o servidor é o thingface-server-cs (C#) desde a T13.6 do desligamento do Rust: a imagem de um serviço por release
PRODUTOS = {"sdk": "thingface-sdk", "cli": "thingface-sdk", "lib": "thingface-js", "servidor": "thingface-server-cs"}
# o SBOM de cada produto (T14.7): o arquivo e o componente raiz que ele descreve; a release sem ele não confere
SBOM_DO_PRODUTO = {"sdk": ("thingface-sdk.cdx.json", "thingface-sdk"), "cli": ("devui-cli.cdx.json", "devui-cli"),
                   "lib": ("thingface-js.cdx.json", "thingface-js"),
                   "servidor": ("thingface-server-cs.cdx.json", "thingface-server-cs")}
# a ordem do cabeçalho; os da imagem só no servidor
CAMPOS = ["thingface-release", "produto", "repositorio", "commit", "versao", "data-do-commit", "montado-em",
          "chave", "chave-sha256", "teste"]
CAMPOS_IMAGEM = ["imagem", "imagem-id", "imagem-config"]
DA_MONTAGEM = ["produto", "repositorio", "commit", "versao", "data-do-commit", "montado-em"]
AVISO_TESTE = "sim - assinada com a chave de TESTE; não vale como release de produção"
REVISAO = "org.opencontainers.image.revision"


class Falha(Exception):
    pass


def sha256(caminho):
    h = hashlib.sha256()
    with open(caminho, "rb") as f:
        for bloco in iter(lambda: f.read(1 << 20), b""):
            h.update(bloco)
    return h.hexdigest()


def digital_da_chave(pub):
    """SHA-256 do DER da chave pública (SubjectPublicKeyInfo) de um PEM."""
    texto = Path(pub).read_text(encoding="ascii")
    m = re.search(r"-----BEGIN PUBLIC KEY-----\s+(.+?)\s+-----END PUBLIC KEY-----", texto, re.S)
    if not m:
        raise Falha(f"{pub}: não é uma chave pública PEM")
    return hashlib.sha256(base64.b64decode("".join(m.group(1).split()))).hexdigest()


# ---------------------------------------------------------------- imagem do servidor (docker save | gzip)


def imagem(caminho):
    """Tag, digest da configuração, rótulo de revisão e os blobs de um `docker save` comprimido."""
    try:
        with tarfile.open(caminho, "r:gz") as t:
            nomes = set(t.getnames())
            man = json.load(t.extractfile("manifest.json"))
            if len(man) != 1:
                raise Falha(f"{caminho}: manifest.json com {len(man)} imagens (esperada uma)")
            cfg_nome = man[0]["Config"]
            cfg = t.extractfile(cfg_nome).read()
    except (tarfile.TarError, KeyError, OSError, ValueError) as e:
        raise Falha(f"{caminho}: não é um docker save legível ({e})")
    hexa = hashlib.sha256(cfg).hexdigest()
    if Path(cfg_nome).name != hexa:
        raise Falha(f"{caminho}: a configuração {cfg_nome} não tem o SHA-256 do nome ({hexa})")
    rotulos = (json.loads(cfg).get("config") or {}).get("Labels") or {}
    blobs = {"sha256:" + Path(n).name for n in nomes if n.startswith("blobs/sha256/")}
    return {"tags": man[0].get("RepoTags") or [], "config": "sha256:" + hexa, "revisao": rotulos.get(REVISAO, ""),
            "blobs": blobs}


def conferir_imagem(pasta, cab, artefatos):
    tars = [a for a in artefatos if a.endswith(".docker.tar.gz")]
    if len(tars) != 1:
        raise Falha(f"servidor: esperado um *.docker.tar.gz, há {len(tars)}")
    info = imagem(pasta / tars[0])
    if info["tags"] != [cab["imagem"]]:
        raise Falha(f"{tars[0]}: tags {info['tags']}, o manifesto diz {cab['imagem']}")
    if info["config"] != cab["imagem-config"]:
        raise Falha(f"{tars[0]}: configuração {info['config']}, o manifesto diz {cab['imagem-config']}")
    if cab["imagem-id"] not in info["blobs"] and cab["imagem-id"] != info["config"]:
        raise Falha(f"{tars[0]}: o imagem-id {cab['imagem-id']} não é nenhum blob do arquivo")
    if not info["revisao"] or not cab["commit"].startswith(info["revisao"]) or len(info["revisao"]) < 7:
        raise Falha(f"{tars[0]}: rótulo {REVISAO}={info['revisao']!r}, o commit é {cab['commit']}")
    return f"imagem {cab['imagem']}: configuração {info['config'][:19]}..., {REVISAO}={info['revisao']}"


# ---------------------------------------------------------------- manifesto


def ler_manifesto(caminho):
    cab, linhas = {}, []
    for n, bruta in enumerate(Path(caminho).read_text(encoding="utf-8").split("\n"), 1):
        if bruta == "":
            continue
        if bruta.startswith("#"):
            m = re.match(r"^# ([a-z0-9-]+): (.+)$", bruta)
            if not m:
                raise Falha(f"{MANIFESTO}:{n}: linha de cabeçalho fora do formato: {bruta!r}")
            if m.group(1) in cab:
                raise Falha(f"{MANIFESTO}:{n}: campo repetido: {m.group(1)}")
            cab[m.group(1)] = m.group(2)
            continue
        m = LINHA.match(bruta)
        if not m:
            raise Falha(f"{MANIFESTO}:{n}: linha fora do formato '<sha256>  <arquivo>': {bruta!r}")
        linhas.append((m.group(1), m.group(2)))
    return cab, linhas


def conferir_cabecalho(cab):
    esperados = CAMPOS + (CAMPOS_IMAGEM if cab.get("produto") == "servidor" else [])
    faltam = [c for c in esperados if c not in cab]
    sobram = [c for c in cab if c not in esperados]
    if faltam or sobram:
        raise Falha(f"cabeçalho: faltam {faltam}, sobram {sobram}")
    if cab["thingface-release"] != FORMATO:
        raise Falha(f"formato {cab['thingface-release']}; este roteiro lê o {FORMATO}")
    if PRODUTOS.get(cab["produto"]) != cab["repositorio"]:
        raise Falha(f"produto {cab['produto']} com repositório {cab['repositorio']}")
    if not HEX40.match(cab["commit"]):
        raise Falha(f"commit {cab['commit']!r}: são os 40 caracteres do SHA-1")
    if not re.match(r"^[0-9a-f]{64}$", cab["chave-sha256"]):
        raise Falha(f"chave-sha256 {cab['chave-sha256']!r}")
    if cab["teste"] != AVISO_TESTE and cab["teste"] != "não":
        raise Falha(f"teste: {cab['teste']!r} (é '{AVISO_TESTE}' ou 'não')")
    if cab["produto"] == "servidor":
        for c in ("imagem-id", "imagem-config"):
            if not DIGEST.match(cab[c]):
                raise Falha(f"{c} {cab[c]!r}")


def conferir_sbom(pasta, cab, artefatos):
    nome, raiz = SBOM_DO_PRODUTO[cab["produto"]]
    sboms = [a for a in artefatos if a.endswith(".cdx.json")]
    if len(sboms) != 1:
        raise Falha(f"esperado um SBOM (*.cdx.json), há {len(sboms)}: a release do {cab['produto']} leva o {nome} (T14.7)")
    if sboms[0] != nome:
        raise Falha(f"o SBOM se chama {sboms[0]}; o do {cab['produto']} é {nome}")
    try:
        bom = json.loads((pasta / sboms[0]).read_text(encoding="utf-8"))
    except ValueError as e:
        raise Falha(f"{sboms[0]}: JSON inválido ({e})")
    if bom.get("bomFormat") != "CycloneDX" or bom.get("specVersion") != "1.6":
        raise Falha(f"{sboms[0]}: não é CycloneDX 1.6")
    comp = (bom.get("metadata") or {}).get("component") or {}
    if comp.get("name") != raiz:
        raise Falha(f"{sboms[0]}: descreve {comp.get('name')!r}, não o {raiz}")
    if comp.get("version") != cab["versao"]:
        raise Falha(f"{sboms[0]}: versão {comp.get('version')!r}, o manifesto diz {cab['versao']}")
    if not str(bom.get("serialNumber", "")).startswith("urn:uuid:"):
        raise Falha(f"{sboms[0]}: sem serialNumber urn:uuid")
    for c in bom.get("components") or []:
        props = {p.get("name"): p.get("value") for p in c.get("properties") or []}
        if "thingface:auditoria" in props and not re.fullmatch(r"\d{4}-\d{2}-\d{2}",
                                                                props.get("thingface:auditoria-manual-em") or ""):
            raise Falha(f"{sboms[0]}: {c.get('bom-ref')} pede auditoria manual e não traz a data dela (T14.2)")
    return f"SBOM {sboms[0]}: CycloneDX 1.6, {comp.get('name')} {comp.get('version')}, " \
           f"{len(bom.get('components') or [])} componentes"


def arquivos_da_pasta(pasta):
    out = []
    for p in sorted(pasta.iterdir()):
        if p.name in (MANIFESTO, ASSINATURA):
            continue
        if p.is_symlink() or not p.is_file():
            raise Falha(f"{p.name}: só arquivos comuns na pasta da release (sem pastas nem links)")
        if not NOME_OK.match(p.name):
            raise Falha(f"{p.name}: nome fora de [A-Za-z0-9._@+-]")
        out.append(p.name)
    return out


def conferir(pasta, pub, producao):
    pasta = Path(pasta)
    cab, linhas = ler_manifesto(pasta / MANIFESTO)
    conferir_cabecalho(cab)
    ok = []
    dig = digital_da_chave(pub)
    if dig != cab["chave-sha256"]:
        raise Falha(f"o manifesto declara a chave {cab['chave-sha256'][:16]}..., a chave dada é {dig[:16]}...")
    nomes = [n for _, n in linhas]
    if not nomes:
        raise Falha("o manifesto não lista nenhum artefato")
    if len(nomes) != len(set(nomes)):
        raise Falha("arquivo repetido no manifesto")
    for n in nomes:
        if not NOME_OK.match(n):
            raise Falha(f"{n}: nome fora de [A-Za-z0-9._@+-]")
    presentes = arquivos_da_pasta(pasta)
    faltam = sorted(set(nomes) - set(presentes))
    sobram = sorted(set(presentes) - set(nomes))
    if faltam:
        sbom = [n for n in faltam if n.endswith(".cdx.json")]
        raise Falha(f"faltam na pasta: {faltam}" + (f" (entre eles o SBOM {sbom[0]}: a release sem ele não confere, T14.7)"
                                                  if sbom else ""))
    if sobram:
        raise Falha(f"a pasta tem arquivos que o manifesto não lista: {sobram}")
    for h, n in linhas:
        got = sha256(pasta / n)
        if got != h:
            raise Falha(f"{n}: SHA-256 diverge do manifesto ({got[:16]}... em vez de {h[:16]}...)")
        ok.append(f"{n}: SHA-256 confere ({(pasta / n).stat().st_size} B)")
    ok.append(conferir_sbom(pasta, cab, nomes))
    if cab["produto"] == "servidor":
        ok.append(conferir_imagem(pasta, cab, nomes))
    teste = cab["teste"] != "não"
    if teste and producao:
        raise Falha(f"release assinada com a chave de teste ({cab['chave']}): recusada com --producao")
    return cab, ok, teste


def escrever(pasta, cabecalho, pub, chave_nome, teste):
    pasta = Path(pasta)
    cab = {}
    for bruta in Path(cabecalho).read_text(encoding="utf-8").splitlines():
        if bruta.strip():
            k, _, v = bruta.partition(": ")
            cab[k] = v
    if set(cab) - set(DA_MONTAGEM + CAMPOS_IMAGEM) or [c for c in DA_MONTAGEM if c not in cab]:
        raise Falha(f"{cabecalho}: campos {sorted(cab)}; esperados {DA_MONTAGEM} (+ {CAMPOS_IMAGEM} no servidor)")
    if not NOME_OK.match(chave_nome):
        raise Falha(f"--chave-nome {chave_nome!r}")
    if teste != ("teste" in chave_nome):
        raise Falha(f"--chave-nome {chave_nome}: o nome da chave de teste tem 'teste', e só ela")
    cab.update({"thingface-release": FORMATO, "chave": chave_nome, "chave-sha256": digital_da_chave(pub),
                "teste": AVISO_TESTE if teste else "não"})
    conferir_cabecalho(cab)
    arqs = arquivos_da_pasta(pasta)
    ordem = CAMPOS + (CAMPOS_IMAGEM if cab["produto"] == "servidor" else [])
    texto = "".join(f"# {k}: {cab[k]}\n" for k in ordem) + "".join(f"{sha256(pasta / a)}  {a}\n" for a in arqs)
    (pasta / MANIFESTO).write_bytes(texto.encode("utf-8"))
    # o que vai ser assinado tem de passar na conferência antes
    return conferir(pasta, pub, producao=False)


# ---------------------------------------------------------------- montagem


def fazer_tar(saida, prefixo, mtime, itens, excluir):
    entradas = []
    excl = [Path(e).as_posix().rstrip("/") for e in excluir]

    def fora(rel):
        return any(rel == e or rel.startswith(e + "/") for e in excl)

    for item in itens:
        orig, _, dest = item.partition(":")
        dest = dest or orig
        p = Path(orig)
        if p.is_dir():
            for f in sorted(p.rglob("*")):
                rel = f.as_posix()
                if f.is_file() and not fora(rel):
                    entradas.append((f"{prefixo}/{dest}/{f.relative_to(p).as_posix()}", f))
        elif p.is_file():
            entradas.append((f"{prefixo}/{dest}", p))
        else:
            raise Falha(f"tar: {orig} não existe")
    entradas.sort()
    if len({a for a, _ in entradas}) != len(entradas):
        raise Falha("tar: nome repetido")
    with open(saida, "wb") as bruto, \
            gzip.GzipFile(filename="", mode="wb", fileobj=bruto, mtime=0, compresslevel=9) as gz, \
            tarfile.open(fileobj=gz, mode="w", format=tarfile.PAX_FORMAT) as t:
        for nome, f in entradas:
            ti = tarfile.TarInfo(nome)
            dados = f.read_bytes()
            ti.size, ti.mtime, ti.mode = len(dados), mtime, 0o644
            ti.uid = ti.gid = 0
            ti.uname = ti.gname = ""
            t.addfile(ti, io.BytesIO(dados))
    print(f"tar: {saida} ({len(entradas)} arquivos)")


def sbom_cli(raiz, saida, sbom_py):
    """O SBOM da CLI pelo bom() do sbom.py da T14.2: a CLI é só a biblioteca padrão, e isso se confere aqui."""
    spec = importlib.util.spec_from_file_location("sbom", sbom_py)
    sbom = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(sbom)
    raiz = Path(raiz)
    h = (raiz / "core/include/devui/devui_version.h").read_text(encoding="utf-8")
    versao = ".".join(re.search(rf"#define DEVUI_VERSION_{p}\s+(\d+)", h).group(1) for p in ("MAJOR", "MINOR", "PATCH"))
    m = re.search(r'^VERSION = "([^"]+)"', (raiz / "tools/devui.py").read_text(encoding="utf-8"), re.M)
    if not m or m.group(1) != versao:
        sbom.falta(f"tools/devui.py: VERSION {m.group(1) if m else '?'} != a do SDK {versao}")
    for arq in ("tools/devui.py", "tools/devui_pack.py"):
        arvore = ast.parse((raiz / arq).read_text(encoding="utf-8"))
        for no in ast.walk(arvore):
            mods = []
            if isinstance(no, ast.Import):
                mods = [a.name for a in no.names]
            elif isinstance(no, ast.ImportFrom) and no.level == 0 and no.module:
                mods = [no.module]
            for mod in mods:
                topo = mod.split(".")[0]
                if topo not in sys.stdlib_module_names and topo != "devui_pack":
                    sbom.falta(f"{arq}: importa {mod}, fora da biblioteca padrão (a CLI não leva dependência)")
    raiz_c = {"type": "application", "bom-ref": "devui-cli", "name": "devui-cli", "version": versao,
              "licenses": sbom.licenca("Apache-2.0"), "purl": f"pkg:generic/thingface/devui-cli@{versao}",
              "properties": [sbom.prop("arquivos", "tools/devui.py, tools/devui_pack.py"),
                             sbom.prop("plataforma", "Python 3, só a biblioteca padrão (conferido pelos imports)")]}
    corpo = sbom.bom(raiz_c, [], [{"ref": "devui-cli", "dependsOn": []}])
    Path(saida).write_text(json.dumps(corpo, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"SBOM cli: {saida} (0 componentes: só a biblioteca padrão)")
    for p in sbom.problemas:
        print(f"SEM FIXAÇÃO: {p}")
    return 1 if sbom.problemas else 0


def main(argv):
    ap = argparse.ArgumentParser(prog="release.py", description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("escrever")
    p.add_argument("pasta")
    p.add_argument("--cabecalho", required=True)
    p.add_argument("--chave", required=True)
    p.add_argument("--chave-nome", required=True)
    g = p.add_mutually_exclusive_group(required=True)
    g.add_argument("--teste", action="store_true")
    g.add_argument("--producao", action="store_true")
    p = sub.add_parser("conferir")
    p.add_argument("pasta")
    p.add_argument("--chave", required=True)
    p.add_argument("--producao", action="store_true")
    p = sub.add_parser("sha256")
    p.add_argument("arquivo")
    p = sub.add_parser("tar")
    p.add_argument("saida")
    p.add_argument("--prefixo", required=True)
    p.add_argument("--mtime", type=int, required=True)
    p.add_argument("--excluir", action="append", default=[])
    p.add_argument("itens", nargs="+")
    p = sub.add_parser("sbom-cli")
    p.add_argument("raiz")
    p.add_argument("saida")
    p.add_argument("--sbom-py", required=True)
    p = sub.add_parser("imagem")
    p.add_argument("arquivo")
    a = ap.parse_args(argv)
    try:
        if a.cmd == "sha256":
            print(sha256(a.arquivo))
        elif a.cmd == "tar":
            fazer_tar(a.saida, a.prefixo, a.mtime, a.itens, a.excluir)
        elif a.cmd == "sbom-cli":
            return sbom_cli(a.raiz, a.saida, a.sbom_py)
        elif a.cmd == "imagem":
            info = imagem(a.arquivo)
            print(json.dumps({k: v for k, v in info.items() if k != "blobs"}))
        elif a.cmd in ("escrever", "conferir"):
            if a.cmd == "escrever":
                cab, ok, teste = escrever(a.pasta, a.cabecalho, a.chave, a.chave_nome, a.teste)
                print(f"manifesto: {Path(a.pasta) / MANIFESTO}")
            else:
                cab, ok, teste = conferir(a.pasta, a.chave, a.producao)
            for linha in ok:
                print(f"  ok  {linha}")
            print(f"CONFERE: {cab['produto']} {cab['versao']} do {cab['repositorio']} {cab['commit']}, "
                  f"chave {cab['chave']} ({cab['chave-sha256'][:16]}...)")
            if teste:
                print(f"AVISO: {cab['teste']}")
    except Falha as e:
        print(f"REPROVADO: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
