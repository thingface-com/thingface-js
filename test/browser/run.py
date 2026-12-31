#!/usr/bin/env python3
"""The attributes of the page (src/bind.ts) in a real browser: what the least of a document of test/dom.ts cannot say.

Opens the pages of test/browser/board.ts in the simulator's portal, on a computer with the mouse and on a phone with emulated
touch: a slider dragged and let go, a value that comes meanwhile, the button with its answer and its refusal, the board that
falls with a control in the person's hand, a group of radios, a text being typed, a page of two devices, and what the person does
before bind.js comes, also on a slow network, from the first moment the control is seen.
Usage: npm run browser   (needs Google Chrome, and Playwright for Python; not part of `npm test`)
       npm run browser -- celular   only the checks with that in the name
Exit code: 0 when all pass.
"""

import json
import os
import subprocess
import sys
import time
import traceback

from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
ONLY = sys.argv[1] if len(sys.argv) > 1 else ""
# The order of the events of a control, as the browser gives them, and each tf-error the page hears.
LISTEN = """() => {
  globalThis.seen = [];
  globalThis.errors = [];
  for (const k of ['pointerdown', 'pointerup', 'pointercancel', 'input', 'change', 'focusout'])
    document.addEventListener(k, (e) => seen.push([k, e.target.value]), true);
  document.addEventListener('tf-error', ({ target, detail: { code, reason, field, message } }) =>
    errors.push({ at: target.tagName, id: target.id, value: target.value, code, reason, field, message }));
}"""


class Boards:
    """The program of the boards: `boards("casa.state.temperatura = 20")`."""

    def __init__(self):
        self.p = subprocess.Popen(["node", os.path.join(HERE, "board.ts")], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf-8")
        self.urls = json.loads(self.p.stdout.readline())

    def __call__(self, js):
        self.p.stdin.write(js.replace("\n", " ") + "\n")
        self.p.stdin.flush()
        r = json.loads(self.p.stdout.readline())
        if "error" in r:
            raise RuntimeError(f"{js}: {r['error']}")
        return r["ok"]

    def close(self):
        self.p.stdin.close()
        self.p.wait(10)


def until(fn, want, what, ms=6000):
    end = time.monotonic() + ms / 1000
    while True:
        got = fn()
        if got == want:
            return
        if time.monotonic() > end:
            raise AssertionError(f"{what}: {got!r}, esperado {want!r}")
        page_wait(20)


def same(got, want, what):
    if got != want:
        raise AssertionError(f"{what}: {got!r}, esperado {want!r}")


page_wait = lambda ms: time.sleep(ms / 1000)


class Page:
    """A page in the simulator's portal, with the hand of the person: the mouse, or a finger."""

    def __init__(self, browser, options, url, touch, before=None):
        global page_wait
        self.context = browser.new_context(**options)
        self.context.set_default_timeout(6000)
        if before:
            before(self.context)
        self.page = self.context.new_page()
        page_wait = self.page.wait_for_timeout  # the events of Playwright go on meanwhile
        self.logs = []
        self.page.on("console", lambda m: self.logs.append(m.text))
        self.page.on("pageerror", lambda e: self.logs.append(f"erro: {e}"))
        self.page.goto(url, wait_until="domcontentloaded")  # a module may be held
        self.touch = touch
        self.cdp = self.context.new_cdp_session(self.page) if touch else None
        until(lambda: any("/_t/" in f.url for f in self.page.frames), True, "a moldura")
        self.f = next(f for f in self.page.frames if "/_t/" in f.url)
        self.f.wait_for_selector("[tf]", state="attached")
        self.f.evaluate(LISTEN)

    def js(self, s, *a):
        return self.f.evaluate(s, *a)

    def value(self, css):
        return self.f.eval_on_selector(css, "(e) => e.value")

    def text(self, css):
        return self.f.eval_on_selector(css, "(e) => e.textContent").replace("\u00a0", " ")

    def off(self, css):
        return self.f.eval_on_selector(css, "(e) => e.disabled")

    def ready(self, css):
        until(lambda: self.off(css), False, f"{css} livre")

    def errors(self):
        return self.js("() => errors.splice(0)")

    def seen(self):
        return self.js("() => seen.splice(0)")

    def at(self, css, part=0.5):
        """A point of a slider: the thumb's middle runs the width less its own 16 px."""
        self.f.locator(css).scroll_into_view_if_needed()
        b = self.f.locator(css).bounding_box()
        return b["x"] + 8 + (b["width"] - 16) * part, b["y"] + b["height"] / 2

    def _touch(self, kind, x=None, y=None):
        self.cdp.send("Input.dispatchTouchEvent", {"type": kind, "touchPoints": [] if x is None else [{"x": x, "y": y, "id": 1}]})

    def down(self, x, y):
        self.where = (x, y)
        if self.touch:
            return self._touch("touchStart", x, y)
        self.page.mouse.move(x, y)
        self.page.mouse.down()

    def move(self, x, y, steps=8):
        x0, y0 = self.where
        for i in range(1, steps + 1):
            p = x0 + (x - x0) * i / steps, y0 + (y - y0) * i / steps
            self._touch("touchMove", *p) if self.touch else self.page.mouse.move(*p)
            page_wait(16)
        self.where = (x, y)

    def up(self):
        self._touch("touchEnd") if self.touch else self.page.mouse.up()

    def press(self, css):
        self.f.tap(css) if self.touch else self.f.click(css)


LUZ = "[tf='lampada.intensidade']"
ABRIR = "[tf-action]"
GATE = "[tf='portao.aberto']"


def casa_arrasta(p, b):
    """a intensidade: arrastar, um valor que chega no meio, e soltar"""
    b("Object.assign(casa.state.lampada, { intensidade: 40 })")
    p.ready(LUZ)
    until(lambda: p.value(LUZ), "40", "o valor da placa")
    b("casa.state.temperatura = 27.4")
    until(lambda: p.text("[tf=temperatura]"), "27,4 °C", "a temperatura")
    b("log.length = 0")
    p.seen()
    p.down(*p.at(LUZ, 40 / 255))
    p.move(*p.at(LUZ, 0.6))
    mine = p.value(LUZ)
    assert 140 < int(mine) < 165, f"o dedo levou a {mine}"
    b("Object.assign(casa.state.lampada, { intensidade: 7 })")
    b("casa.state.temperatura = 30.1")
    until(lambda: p.text("[tf=temperatura]"), "30,1 °C", "o estado que chegou no meio do arraste")
    same(p.value(LUZ), mine, "o controle na mão da pessoa")
    same(b("log.length"), 0, "sem tf-live, nada vai antes de soltar")
    p.move(*p.at(LUZ, 0.8))
    mine = p.value(LUZ)
    p.up()
    until(lambda: b("casa.state.lampada.intensidade"), int(mine), "a placa")
    page_wait(300)
    same(p.value(LUZ), mine, "o controle solto")
    same(b("log.length"), 1, "um pedido só")
    b("slow(casa, 700)")
    p.down(*p.at(LUZ, 0.8))
    p.move(*p.at(LUZ, 0.3))
    p.up()
    mine = p.value(LUZ)
    b("casa.state.portao.aberto = !casa.state.portao.aberto")
    page_wait(400)
    same([p.value(LUZ), b("log.length")], [mine, 1], "solto, com um estado antes da resposta")
    until(lambda: b("log.length"), 2, "a placa")
    page_wait(200)
    same(p.value(LUZ), mine, "depois da resposta")
    b("slow(casa, 0)")
    order = [k for k, _ in p.seen() if k in ("pointerdown", "pointerup", "change")]
    print(f"    ordem dos eventos: {', '.join(order)}")
    same(order.count("change"), 2, "um change a cada vez")
    b("Object.assign(casa.state.lampada, { intensidade: 90 })")
    until(lambda: p.value(LUZ), "90", "solto, volta a acompanhar a placa")
    same(p.errors(), [], "tf-error")


def casa_no_mesmo_lugar(p, b):
    """a intensidade: pegar e soltar no mesmo lugar não prende o controle"""
    b("Object.assign(casa.state.lampada, { intensidade: 128 })")
    p.ready(LUZ)
    until(lambda: p.value(LUZ), "128", "o valor da placa")
    b("log.length = 0")
    p.down(*p.at(LUZ, 128 / 255))
    page_wait(200)
    p.up()
    page_wait(300)
    b("Object.assign(casa.state.lampada, { intensidade: 200 })")
    until(lambda: p.value(LUZ), "200", "o controle acompanha a placa")


def casa_portao(p, b):
    """o portão: resposta, demora, recusa com tf-error, e a action da placa"""
    b("casa.state.portao.aberto = false")
    p.ready(ABRIR)
    until(lambda: p.text(GATE), "Fechado", "o portão")
    b("log.length = 0")
    p.press(ABRIR)
    until(lambda: p.text(GATE), "Aberto", "o portão")
    until(lambda: p.off(ABRIR), False, "o botão, depois da resposta")
    same(b("log"), [["portao.abrir", 5]], "a chamada")
    b("(globalThis.open = casa.on.portao.abrir, casa.on.portao.abrir = (p) => p.later, 0)")
    p.press(ABRIR)
    until(lambda: p.off(ABRIR), True, "o botão, até a resposta")
    page_wait(300)
    same(p.off(ABRIR), True, "o botão, até a resposta")
    b("casa.done.portao.abrir.sem_energia()")
    p.ready(ABRIR)
    e = p.errors()
    same([(x["at"], x["code"], x.get("reason"), x.get("field")) for x in e], [("BUTTON", "refused", "sem_energia", None)], "tf-error")
    print(f"    mensagem: {e[0]['message']}")
    b("(casa.on.portao.abrir = globalThis.open, 0)")
    b("casa.ui.portao.abrir({ tempo: 5 })")
    until(lambda: p.text("#aviso"), "Portão aberto pelo botão, por 5 s", "o aviso")


def casa_cai(p, b):
    """a placa cai com a intensidade na mão, e volta"""
    b("Object.assign(casa.state.lampada, { intensidade: 40 })")
    p.ready(LUZ)
    until(lambda: p.value(LUZ), "40", "o valor da placa")
    b("log.length = 0")
    p.down(*p.at(LUZ, 40 / 255))
    p.move(*p.at(LUZ, 0.7))
    b("casa.sim.device.setOnline(false)")
    until(lambda: p.off(LUZ), True, "travado")
    same([p.value(LUZ), p.off(ABRIR)], ["40", True], "o valor da placa, e o botão")
    same([(x["at"], x["value"], x["code"]) for x in p.errors()], [("INPUT", "40", "offline")], "tf-error")
    p.move(*p.at(LUZ, 0.9))
    p.up()
    p.down(*p.at(LUZ, 0.9))
    same(p.value(LUZ), "40", "travado não se mexe")
    b("casa.sim.device.setOnline(true)")
    p.ready(LUZ)
    p.up()
    page_wait(300)
    b("Object.assign(casa.state.lampada, { intensidade: 60 })")
    until(lambda: p.value(LUZ), "60", "volta a acompanhar a placa")
    same([b("log"), p.errors()], [[], []], "nada do que estava na mão vai depois")
    p.down(*p.at(LUZ, 60 / 255))
    p.move(*p.at(LUZ, 0.5))
    p.up()
    until(lambda: b("log.length"), 1, "e o controle volta a mandar")
    b("(globalThis.open = casa.on.portao.abrir, casa.on.portao.abrir = (p) => p.later, 0)")
    p.ready(ABRIR)
    p.press(ABRIR)
    until(lambda: p.off(ABRIR), True, "o botão, até a resposta")
    page_wait(200)
    b("casa.sim.device.setOnline(false)")
    until(lambda: [(x["at"], x["code"]) for x in p.js("() => errors")], [("BUTTON", "offline")], "a placa caiu antes de responder", 2000)
    b("casa.sim.device.setOnline(true)")
    until(lambda: p.off(ABRIR), False, "o botão, com a placa de volta", 3000)
    b("casa.done.portao.abrir.ok()")  # the board ends it: too late for the page
    b("(casa.on.portao.abrir = globalThis.open, 0)")


def painel_radio(p, b):
    """o grupo de radio, com estado chegando, e a recusa"""
    b("painel.state.modo = 'frio'")
    p.ready("#quente")
    marked = lambda: p.js("() => [...document.querySelectorAll('[name=modo]:checked')].map((e) => e.id)")
    until(marked, ["frio"], "a escolha da placa")
    p.press("#quente")
    until(lambda: b("painel.state.modo"), "quente", "a placa")
    b("slow(painel, 900)")
    p.press("#auto")
    n = b("++painel.state.voltas")
    until(lambda: p.text("#voltas"), str(n), "um estado antes da resposta")
    same([marked(), b("painel.state.modo")], [["auto"], "quente"], "a escolha a caminho")
    p.press("#frio")  # another, with the first on its way
    until(lambda: b("painel.state.modo"), "auto", "a placa atende a primeira")
    page_wait(100)
    same(marked(), ["frio"], "e a segunda segue marcada")
    until(lambda: b("painel.state.modo"), "frio", "a placa atende a segunda")
    page_wait(300)
    same(marked(), ["frio"], "a última escolha")
    b("slow(painel, 0)")
    b("painel.state.modo = 'auto'")
    until(marked, ["auto"], "a troca da placa")
    b("(painel.on.set = (n) => n.travado, 0)")
    p.press("#frio")
    until(lambda: len(p.js("() => errors")), 1, "tf-error")
    same([(x["id"], x["code"], x["reason"]) for x in p.errors()], [("frio", "refused", "travado")], "tf-error")
    same(marked(), ["auto"], "recusado, a escolha da placa")
    b("(painel.on.set = undefined, 0)")
    b("painel.state.modo = 'frio'")
    until(marked, ["frio"], "a troca da placa")


def painel_texto(p, b):
    """o texto digitado enquanto chega estado"""
    b("Object.assign(painel.state, { nome: 'sala' })")
    p.ready("#nome")
    until(lambda: p.value("#nome"), "sala", "o texto da placa")
    p.press("#nome")
    p.f.locator("#nome").press("End")
    p.page.keyboard.type(" de")
    b("Object.assign(painel.state, { nome: 'outra', voltas: painel.state.voltas + 1 })")
    n = b("painel.state.voltas")
    until(lambda: p.text("#voltas"), str(n), "o estado que chegou no meio")
    p.page.keyboard.type(" estar")
    same(p.value("#nome"), "sala de estar", "o que a pessoa digita")
    p.page.keyboard.press("Enter")
    until(lambda: b("painel.state.nome"), "sala de estar", "Enter manda")
    p.page.keyboard.type("!")
    page_wait(500)
    same(p.value("#nome"), "sala de estar!", "e ela segue digitando, com o cursor no lugar")
    p.press("#voltas")
    p.js("() => document.activeElement.blur()")
    until(lambda: b("painel.state.nome"), "sala de estar!", "sair do campo manda")
    p.press("#nome")
    p.f.locator("#nome").press("End")
    p.page.keyboard.type("x")
    p.page.keyboard.press("Backspace")
    p.js("() => document.activeElement.blur()")
    b("painel.state.nome = 'quarto'")
    until(lambda: p.value("#nome"), "quarto", "desistiu: volta a acompanhar a placa")
    same(p.errors(), [], "tf-error")


def painel_controles(p, b):
    """tf-live, decimal, checkbox, select, e o botão num formulário"""
    b("Object.assign(painel.state, { brilho: 0, alvo: 20.5, ligado: false, modo: 'frio' })")
    p.ready("#brilho")
    until(lambda: [p.value("#alvo"), p.text("#alvo-agora"), p.value("#modos")], ["20.5", "20,5 °C", "frio"], "o estado")
    same(p.js("() => ['min', 'max', 'step'].map((k) => document.getElementById('alvo')[k])"), ["10", "35", "0.1"], "a faixa")
    b("log.length = 0")
    at = time.monotonic()
    p.down(*p.at("#brilho", 0))
    p.move(*p.at("#brilho", 1), steps=60)
    during = b("log.length")
    assert during >= 2, f"tf-live manda durante o movimento: {during}"
    p.up()
    until(lambda: b("painel.state.brilho"), 255, "o último valor")
    page_wait(500)
    total, most = b("log.length"), 1 + (time.monotonic() - at) * 3
    assert total <= most, f"tf-live: {total} pedidos, no máximo 3 por segundo ({most:.1f})"
    same(p.value("#brilho"), "255", "solto")
    p.press("#ligado")
    until(lambda: b("painel.state.ligado"), True, "o checkbox")
    p.f.select_option("#modos", "auto")
    until(lambda: [b("painel.state.modo"), p.value("#modos")], ["auto", "auto"], "o select")
    p.f.fill("#vezes", "4")
    b("log.length = 0")
    p.press("#piscar")
    until(lambda: b("log"), [["piscar", 4]], "o parâmetro de outro campo")
    p.f.fill("#vezes", "9")
    p.press("#piscar")
    until(lambda: len(p.js("() => errors")), 1, "tf-error")
    same([(x["id"], x["code"], x["field"]) for x in p.errors()], [("piscar", "invalid", "vezes")], "tf-error")
    p.f.focus("#alvo")
    p.page.keyboard.press("ArrowRight")
    until(lambda: b("painel.state.alvo"), 20.6, "o teclado no controle")
    same(p.js("() => typeof thing"), "object", "o formulário não recarregou a página")


def painel_rola(p, b):
    """rolar a página com o dedo que começou no controle"""
    b("Object.assign(painel.state, { alvo: 20 })")
    p.ready("#alvo")
    until(lambda: p.value("#alvo"), "20", "o valor da placa")
    b("log.length = 0")
    p.seen()
    x, y = p.at("#alvo", 0.9)
    p.down(x, y)
    p.move(x, y - 150, steps=12)
    p.up()
    page_wait(400)
    print(f"    rolou {p.js('() => scrollY')} px na moldura e {p.page.evaluate('() => scrollY')} px no portal; eventos: {', '.join(k for k, _ in p.seen())}")
    assert p.js("() => scrollY") + p.page.evaluate("() => scrollY") > 50, "a página não rolou"
    same([b("log"), p.value("#alvo")], [[], "20"], "nada foi pedido, e o controle é o da placa")
    b("Object.assign(painel.state, { alvo: 30 })")
    until(lambda: p.value("#alvo"), "30", "o controle acompanha a placa")


def app_dois(p, b):
    """dois dispositivos com esquemas diferentes, e um que não está ligado"""
    b("Object.assign(appCasa.state.lampada, { intensidade: 10 })")
    b("Object.assign(appPainel.state, { brilho: 20 })")
    p.ready("#luz")
    p.ready("#brilho")
    until(lambda: [p.value("#luz"), p.value("#brilho")], ["10", "20"], "cada um com o seu")
    same([p.off("#nada"), p.js("() => thing.caixa")], [True, None], "o que não está ligado")
    b("log.length = 0")
    p.down(*p.at("#luz", 10 / 255))
    p.move(*p.at("#luz", 0.5))
    p.up()
    until(lambda: b("log.length"), 1, "o pedido")
    until(lambda: b("appCasa.state.lampada.intensidade") > 100, True, "a casa")
    same(b("appPainel.state.brilho"), 20, "o painel não ouviu")
    p.press("#piscar")
    until(lambda: b("log.at(-1)"), ["piscar", 3], "a action do painel")
    b("appPainel.sim.device.setOnline(false)")
    until(lambda: [p.off("#brilho"), p.off("#piscar")], [True, True], "o painel caiu")
    same([p.off("#luz"), p.off("#abrir")], [False, False], "a casa segue")
    p.press("#abrir")
    until(lambda: p.text("#aberto"), "Aberto", "o portão")
    b("appPainel.sim.device.setOnline(true)")
    p.ready("#brilho")
    same(p.errors(), [], "tf-error")


def held(*files):
    """The files of the lib that wait for `let_go`: the first try of bind.js falls."""

    def before(context):
        context.held = {}
        tries = []

        def answer(route):
            name = route.request.url.split("/")[-1].split("?")[0]
            tries.append(name)
            if name == "bind.js" and tries.count(name) == 1:
                return route.abort()
            context.held[name] = route

        for f in files:
            context.route(f"**/_devui/{f}*", answer)

    return before


def let_go(p, file):
    until(lambda: file in p.context.held, True, f"o pedido do {file}")
    p.context.held.pop(file).continue_()


def casa_antes_do_bind(p, b):
    """a pessoa mexe antes de o bind.js chegar: travado, e nada se perde calado"""
    b("Object.assign(casa.state.lampada, { intensidade: 40 })")
    b("log.length = 0")
    until(lambda: p.off(LUZ), True, "travado desde o connect()")
    # the page hears the board already, and bind.js did not come
    until(lambda: (b("casa.ui.portao.abrir({ tempo: 5 })"), p.text("#aviso"))[1], "Portão aberto pelo botão, por 5 s", "o connect() terminou")
    same(p.off(ABRIR), True, "o botão")
    was = p.value(LUZ)
    p.down(*p.at(LUZ, 0.5))
    p.move(*p.at(LUZ, 0.9))
    p.up()
    p.js("() => document.querySelector('[tf-action]').click()")
    same([p.value(LUZ), p.seen().count(["input", was]), p.off(LUZ)], [was, 0, True], "o controle não se mexeu")
    let_go(p, "bind.js")
    until(lambda: [p.value(LUZ), p.off(LUZ), p.off(ABRIR)], ["40", False, False], "o bind.js chegou")
    page_wait(300)
    same([b("log"), p.errors()], [[], []], "nada foi pedido")
    p.down(*p.at(LUZ, 40 / 255))
    p.move(*p.at(LUZ, 0.8))
    p.up()
    until(lambda: b("log.length"), 1, "e agora vai")


casa_antes_do_bind.before = held("bind.js")


def painel_foco(p, b):
    """o foco que estava no campo travado volta a ele"""
    b("Object.assign(painel.state, { nome: 'sala' })")
    p.press("#nome")  # already there as the page's modules come
    same(p.js("() => document.activeElement.id"), "nome", "o foco, antes")
    let_go(p, "v1.js")
    until(lambda: p.off("#nome"), True, "travado")
    until(lambda: p.js("() => document.activeElement.id"), "", "o navegador tira o foco de um campo travado")
    let_go(p, "bind.js")
    p.ready("#nome")
    same([p.js("() => document.activeElement.id"), p.js("() => scrollY")], ["nome", 0], "o foco, depois")
    p.page.keyboard.press("End")
    p.page.keyboard.type(" 2")
    p.page.keyboard.press("Enter")
    until(lambda: b("painel.state.nome"), "sala 2", "o que a pessoa digitou")


painel_foco.before = held("v1.js", "bind.js")


def slow(s):
    """Each .js of the page comes `s` seconds late, and the frame shows at its `load`, as in the cloud's portal."""

    def before(context):
        context.route("**/*.js*", lambda route: (page_wait(s * 1000), route.continue_()) if "localhost" in route.request.url else route.continue_())
        context.add_init_script("""if (top === self) document.addEventListener('DOMContentLoaded', () => {
          const hide = (f) => { f.style.visibility = 'hidden'; f.addEventListener('load', () => f.src && (f.style.visibility = '')); };
          document.querySelectorAll('iframe').forEach(hide);
          new MutationObserver((l) => l.forEach((m) => m.addedNodes.forEach((n) => n.tagName === 'IFRAME' && hide(n))))
            .observe(document, { childList: true, subtree: true });
        });""")

    return before


def casa_rede_lenta(p, b):
    """a rede lenta, com a pessoa arrastando e tocando desde que vê o controle: ou travado, ou a placa recebe"""
    b("Object.assign(casa.state.lampada, { intensidade: 40 })")
    b("log.length = 0")
    p.js("() => { globalThis.touched = []; document.addEventListener('input', (e) => touched.push('casa'), true);"
         " document.addEventListener('click', (e) => e.target.closest('[tf-action]') && touched.push('portao.abrir'), true); }")
    until(lambda: p.page.evaluate("() => getComputedStyle(document.querySelector('iframe')).visibility"), "visible", "a moldura à vista", 20_000)
    tries, both, end = 0, set(), time.monotonic() + 20
    while len(both) < 2 and time.monotonic() < end:
        tries += 1
        p.down(*p.at(LUZ, 0.3))
        p.move(*p.at(LUZ, 0.6 + tries % 2 / 4), steps=4)  # another value each time: the same one is no change to the board
        p.up()
        x, y = p.at(ABRIR)
        p.down(x, y)
        p.up()
        moved = sorted(set(p.js("() => touched.splice(0)")))
        until(lambda: sorted({k for k, _ in b("log")}), moved, f"o que se mexeu na tentativa {tries}, e a placa")
        b("log.length = 0")
        if moved and not both:
            print(f"    travado em {tries - 1} tentativas, e a seguinte chegou à placa")
        both.update(moved)
    same(len(both), 2, "os dois controles se soltaram")
    same(p.errors(), [], "tf-error")


casa_rede_lenta.before = slow(0.6)

HOUSE = [casa_arrasta, casa_no_mesmo_lugar, casa_portao, casa_cai, casa_antes_do_bind, casa_rede_lenta]
PANEL = [painel_radio, painel_texto, painel_controles, painel_foco]


def main():
    b = Boards()
    bad = 0
    done = 0
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(channel="chrome")
            print(f"Chrome {browser.version}")
            for where, options, touch, extra in [
                ("computador", {"viewport": {"width": 1280, "height": 800}}, False, []),
                ("celular", pw.devices["Pixel 7"], True, [painel_rola]),
            ]:
                for fn in HOUSE + PANEL + extra + [app_dois]:
                    name = f"{where}: {fn.__doc__}"
                    if ONLY not in name:
                        continue
                    p = None
                    try:
                        done += 1
                        p = Page(browser, options, b.urls[fn.__name__.split("_")[0]], touch, getattr(fn, "before", None))
                        fn(p, b)
                        same([x for x in p.logs if x.startswith("erro:")], [], "erros na página")
                        print(f"ok    {name}")
                    except Exception as e:  # each check says what it saw, and the next one runs
                        bad += 1
                        print(f"FALHOU {name}\n    {e if isinstance(e, AssertionError) else ''.join(traceback.format_exception_only(e))[:1500]}")
                        if p:
                            print(f"    console: {p.logs[-5:]}")
                            shots = os.environ.get("SHOTS")
                            if shots:
                                p.page.screenshot(path=os.path.join(shots, f"{where}-{fn.__name__}.png"))
                    finally:
                        if p:
                            p.context.close()
                        b("[casa, painel, appCasa, appPainel].forEach((t) => (t.sim.device.setOnline(true), slow(t, 0), (t.on.set = undefined)))")
            browser.close()
    finally:
        b.close()
    print(f"{done - bad} de {done}")
    return 1 if bad or not done else 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.exit(main())
