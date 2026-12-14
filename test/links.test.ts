// F3 T14.7 (Q8, decision of 30/10; spec §12.1): the frame opens no window of its own. `window.open` and the links that
// would open a window or leave the frame go to the portal as `devui:link`, through the port.

import { test } from "node:test";
import assert from "node:assert/strict";
import { type LinkWindow, mediateLinks, type PortLike } from "../src/v1.ts";

type Click = { defaultPrevented: boolean; target: unknown; preventDefault(): void };

function janela(): { w: LinkWindow; clique: (a: Record<string, unknown> | null) => boolean; enviados: unknown[] } {
  let ouvinte: ((e: Click) => void) | undefined;
  const w: LinkWindow = {
    location: { href: "https://abc.conteudo.test/_t/cred/", host: "abc.conteudo.test" },
    open: () => "a janela de verdade",
    document: { addEventListener: (_t, fn) => (ouvinte = fn) },
  };
  const enviados: unknown[] = [];
  const porta: PortLike = { postMessage: (m) => enviados.push(m), addEventListener() {}, removeEventListener() {} };
  mediateLinks(w, () => Promise.resolve(porta));
  const clique = (a: Record<string, unknown> | null): boolean => {
    let impedido = false;
    const alvo = { closest: () => a };
    ouvinte?.({ defaultPrevented: false, target: alvo, preventDefault: () => (impedido = true) });
    return impedido;
  };
  return { w, clique, enviados };
}

const ancora = (href: string, attrs: Record<string, string> = {}) => ({
  href: new URL(href, "https://abc.conteudo.test/_t/cred/").href,
  getAttribute: (n: string) => attrs[n] ?? null,
  hasAttribute: (n: string) => n in attrs,
});

const pausa = () => new Promise((r) => setTimeout(r, 0));

test("window.open vira devui:link pela porta e devolve null; nunca abre a janela", async () => {
  const { w, enviados } = janela();
  assert.equal((w.open as (u: string) => unknown)("https://exemplo.com/manual?x=1"), null);
  assert.equal((w.open as (u: string) => unknown)("blob:null/123"), null);
  assert.equal((w.open as (u: string) => unknown)("about:blank"), null);
  assert.equal((w.open as () => unknown)(), null);
  await pausa();
  // só http(s): o blob: e o about:blank nem vão ao portal
  assert.deepEqual(enviados, [{ type: "devui:link", v: 1, url: "https://exemplo.com/manual?x=1" }]);
});

test("o clique num link que abriria janela ou sairia da moldura vai ao portal; o resto fica com o navegador", async () => {
  const { clique, enviados } = janela();
  assert.equal(clique(ancora("https://exemplo.com/a", { target: "_blank" })), true);
  assert.equal(clique(ancora("https://exemplo.com/b")), true); // outro host, mesmo sem target
  assert.equal(clique(ancora("/_t/cred/ajuda.html", { target: "_blank" })), true); // o portal recusa o rótulo
  assert.equal(clique(ancora("#secao")), false); // âncora da própria página
  assert.equal(clique(ancora("ajuda.html", { target: "_self" })), false);
  assert.equal(clique(ancora("https://exemplo.com/c", { download: "", target: "_blank" })), false);
  assert.equal(clique(ancora("mailto:a@b.c", { target: "_blank" })), false);
  assert.equal(clique(null), false);
  await pausa();
  assert.deepEqual(
    enviados.map((m) => (m as { url: string }).url),
    ["https://exemplo.com/a", "https://exemplo.com/b", "https://abc.conteudo.test/_t/cred/ajuda.html"],
  );
});

test("o <a> de um SVG (href é um SVGAnimatedString) vai ao portal com o endereço dele, resolvido pela página", async () => {
  const { clique, enviados } = janela();
  const svg = (href: string, attrs: Record<string, string> = {}) => ({
    href: { baseVal: href, animVal: href },
    getAttribute: (n: string) => attrs[n] ?? null,
    hasAttribute: (n: string) => n in attrs,
  });
  assert.equal(clique(svg("https://exemplo.com/grafico", { target: "_blank" })), true);
  assert.equal(clique(svg("detalhe.html", { target: "_blank" })), true);
  assert.equal(clique(svg("detalhe.html")), false);
  await pausa();
  assert.deepEqual(
    enviados.map((m) => (m as { url: string }).url),
    ["https://exemplo.com/grafico", "https://abc.conteudo.test/_t/cred/detalhe.html"],
  );
});

test("sem porta (fora da moldura do portal), o link se perde sem erro; instalado uma vez só", async () => {
  let n = 0;
  const w: LinkWindow = {
    location: { href: "https://abc.conteudo.test/", host: "abc.conteudo.test" },
    open: null,
    document: { addEventListener: () => n++ },
  };
  mediateLinks(w, () => Promise.resolve(null));
  mediateLinks(w, () => Promise.resolve(null));
  assert.equal(n, 1);
  assert.equal((w.open as (u: string) => unknown)("https://exemplo.com/"), null);
  await pausa();
  mediateLinks(undefined, () => Promise.resolve(null));
});
