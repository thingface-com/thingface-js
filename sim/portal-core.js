// The portal's side of the frame's contract (devui-1.md §12.1, "A moldura e o token"), as the simulator's portal page
// runs it; the tests run the same code. Each message must have the exact shape (a field more refuses it): what is out
// of shape gets no answer, as in the portal, and the refusal goes to the log with what was wrong.

import { badRoute } from "./portal-route.js";

const MAX_KEY = 256;
/** 64 KiB per user and device: keys and values as UTF-8 (the Free plan's `ui_storage_per_device`). */
export const STORAGE_MAX = 64 * 1024;
const CLOSED_CODES = [4401, 4403, 4409, 4410, 4429, 4451];
const OPS = { get: ["key"], delete: ["key"], set: ["key", "value"], keys: [] };
/** The longest address a UI may ask the portal to open (devui:link, Q8). */
export const MAX_LINK = 2048;
/** After the user answers a link's confirmation, the next ask waits this long: the answer's click activates the
 * portal's window for up to 5 s, and a UI that asks again at once would hold the user in a loop. */
export const LINK_PAUSE_MS = 5_000;

const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const validId = (id) => Number.isInteger(id) && id >= 0 && id <= 2 ** 31;
const bytes = (s) => new TextEncoder().encode(s).length;

/** What is wrong with the address of a devui:link (the portal's rule, Q8), or null when it may be shown. */
function badLink(url, labelOrigin) {
  if (typeof url !== "string") return "url não é texto";
  if (url.length > MAX_LINK) return `url com mais de ${MAX_LINK} caracteres`;
  let u;
  try {
    u = new URL(url);
  } catch {
    return "url não é um endereço absoluto";
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return `${u.protocol} não é http nem https`;
  if (u.username || u.password) return "endereço com usuário ou senha";
  // the trailing dot names the same host to the DNS
  if (u.hostname.replace(/\.+$/, "") === new URL(labelOrigin).hostname) return "o host da UI (na nuvem, nem os rótulos do domínio de conteúdo)";
  return null;
}

/** What is wrong with `m` against the exact fields `keys`, or null when it has exactly them. */
function shape(m, keys) {
  const extra = Object.keys(m).filter((k) => !keys.includes(k));
  const missing = keys.filter((k) => !(k in m));
  if (extra.length) return `campo a mais: ${extra.join(", ")}`;
  if (missing.length) return `falta: ${missing.join(", ")}`;
  return null;
}

/**
 * @param {{
 *   labelOrigin: string,
 *   token: () => Promise<{ token: string | null, locale?: string, theme?: string, time_zone?: string }>,
 *   store: { get(k: string): string | undefined, set(k: string, v: string): void, delete(k: string): void, keys(): string[] },
 *   log: (text: string, refused: boolean) => void,
 *   closed?: (code: number) => void,
 *   routes?: { open(post: (m: unknown) => void): void, receive(m: any): void },
 *   phone?: import("./portal-phone.js").PhoneHost,
 *   db?: (query: Record<string, unknown>) => Promise<{ status: number, body: unknown }>,
 *   link?: (url: string, answer: (open: boolean) => void) => void,
 *   active?: () => boolean | undefined,
 *   now?: () => number,
 *   MessageChannel?: typeof MessageChannel,
 * }} o
 */
export function createPortal(o) {
  const Channel = o.MessageChannel ?? globalThis.MessageChannel;
  const now = o.now ?? Date.now;
  const active = o.active ?? (() => globalThis.navigator?.userActivation?.isActive);
  // the link's confirmation: one at a time, and the pause after the user's answer
  let asking = false;
  let answeredAt = -Infinity;
  /** @type {MessagePort | null} */
  let held = null;
  /** Whether the person sees the frame, once someone said it: a host that never hides says nothing (§13r). */
  let shown;
  const tellVisible = () => held.postMessage({ type: "devui:visible", v: 1, visible: shown });

  function refuse(text) {
    o.log(text, true);
  }

  function onPort(port, ev) {
    const m = ev.data;
    if (!isObj(m) || typeof m.type !== "string") return refuse(`porta: mensagem sem type (${JSON.stringify(m)?.slice(0, 80)}): sem resposta`);
    if (m.type === "devui:token") {
      const bad = shape(m, ["type", "id"]) ?? (validId(m.id) ? null : "id não é inteiro de 0 a 2³¹");
      if (bad) return refuse(`devui:token fora da forma (${bad}): sem resposta (§12.1)`);
      o.token().then(
        (t) => port.postMessage({ type: "devui:token", id: m.id, token: t.token, locale: t.locale ?? null, theme: t.theme ?? null, time_zone: t.time_zone ?? null }),
        () => port.postMessage({ type: "devui:token", id: m.id, token: null, locale: null, theme: null, time_zone: null }),
      );
      o.log("token entregue à moldura", false);
      return;
    }
    if (m.type === "devui:db") {
      // o histórico do contrato (P95) o simulador tem, em memória, quando a página dele o oferece
      if (o.db && isObj(m.query) && m.query.op === "history" && m.scope === "device" && m.v === 1) {
        const answer = (status, body) => port.postMessage({ type: "devui:db", id: m.id, status, body });
        o.db(m.query).then((r) => answer(r.status, r.body), () => answer(503, { error: "indisponivel" }));
        o.log(`devui:db: histórico de ${m.query.contract}`, false);
        return;
      }
      // o banco simples (P82) é da nuvem: o simulador não tem um. A UI recebe na hora o que o portal responde com o
      // banco fora (503 indisponivel), em vez de esperar o prazo (T20.2 da P82)
      if (!validId(m.id)) return refuse("devui:db sem id válido (inteiro de 0 a 2³¹): sem resposta (§12.1)");
      port.postMessage({
        type: "devui:db",
        id: m.id,
        status: 503,
        body: { error: "indisponivel", why: "o simulador não tem o banco simples: ele é da nuvem (portal de verdade)" },
      });
      o.log("devui:db: o simulador não tem o banco simples; respondido indisponivel (503)", false);
      return;
    }
    if (m.type === "devui:files") {
      // os arquivos do dispositivo (spec §13n) são da nuvem, como o banco: a UI recebe na hora o 503 indisponivel
      if (!validId(m.id)) return refuse("devui:files sem id válido (inteiro de 0 a 2³¹): sem resposta (§12.1)");
      port.postMessage({
        type: "devui:files",
        id: m.id,
        status: 503,
        body: { error: "indisponivel", why: "o simulador não tem os arquivos do dispositivo: eles são da nuvem (portal de verdade)" },
      });
      o.log("devui:files: o simulador não tem os arquivos do dispositivo; respondido indisponivel (503)", false);
      return;
    }
    if (m.type === "devui:storage") {
      if (!validId(m.id)) return refuse("devui:storage sem id válido (inteiro de 0 a 2³¹): sem resposta (§12.1)");
      const answer = (r) => port.postMessage({ type: "devui:storage", id: m.id, ...r });
      if (m.v !== 1) {
        refuse(`devui:storage com v = ${JSON.stringify(m.v)}: a versão é 1 (VERSION)`);
        return answer({ ok: false, error: "VERSION" });
      }
      const fields = OPS[m.op];
      const bad = !fields ? `op ${JSON.stringify(m.op)} desconhecida (get, set, delete, keys)` :
        shape(m, ["type", "v", "id", "op", ...fields]) ??
        (fields.includes("key") && (typeof m.key !== "string" || m.key.length < 1 || m.key.length > MAX_KEY) ? "key não é texto de 1 a 256 caracteres" : null) ??
        (fields.includes("value") && typeof m.value !== "string" ? "value não é texto (a lib manda o JSON do valor)" : null);
      if (bad) {
        refuse(`devui:storage fora da forma (${bad}): INVALID (§12.1)`);
        return answer({ ok: false, error: "INVALID" });
      }
      if (m.op === "get") {
        const v = o.store.get(m.key);
        return answer({ ok: true, value: v === undefined ? null : v });
      }
      if (m.op === "keys") return answer({ ok: true, keys: o.store.keys() });
      if (m.op === "delete") {
        o.store.delete(m.key);
        return answer({ ok: true });
      }
      let used = bytes(m.key) + bytes(m.value);
      for (const k of o.store.keys()) if (k !== m.key) used += bytes(k) + bytes(o.store.get(k) ?? "");
      if (used > STORAGE_MAX) {
        o.log(`devui:storage: ${used} B passaria do teto de ${STORAGE_MAX} B (QUOTA)`, false);
        return answer({ ok: false, error: "QUOTA" });
      }
      o.store.set(m.key, m.value);
      return answer({ ok: true });
    }
    if (m.type === "devui:closed") {
      const bad = shape(m, ["type", "code"]) ?? (CLOSED_CODES.includes(m.code) ? null : `código ${m.code} fora de ${CLOSED_CODES.join(", ")}`);
      if (bad) return refuse(`devui:closed fora da forma (${bad}): ignorado (§12.1)`);
      o.log(`a moldura avisou: canal fechado com ${m.code}`, false);
      o.closed?.(m.code);
      return;
    }
    if (m.type === "devui:presence") {
      const bad = shape(m, ["type"]);
      if (bad) return refuse(`devui:presence fora da forma (${bad}): ignorado (§12.1)`);
      o.log("a moldura avisou: a presença do dispositivo mudou (o portal lê o estado de novo na hora)", false);
      return;
    }
    if (m.type === "devui:route") {
      const bad = badRoute(m);
      if (bad) return refuse(`devui:route fora da forma (${bad}): ignorado (§12.1)`);
      if (!o.routes) return o.log(`devui:route ${m.route}: esta página não guarda histórico; ignorado`, false);
      o.log(`devui:route ${m.mode} ${m.route}${m.title ? ` · ${m.title}` : ""}${m.icon ? ` · ${m.icon}` : ""} (n ${m.n})`, false);
      o.routes.receive(m);
      return;
    }
    if (m.type === "devui:phone") {
      if (!validId(m.id)) return refuse("devui:phone sem id válido (inteiro de 0 a 2³¹): sem resposta");
      if (!o.phone) return o.log(`devui:phone ${m.op}: esta página não tem celular; sem resposta`, false);
      o.phone.receive(m);
      return;
    }
    if (m.type === "devui:link") {
      const bad = shape(m, ["type", "v", "url"]) ?? (m.v === 1 ? null : `v = ${JSON.stringify(m.v)}, não 1`) ?? badLink(m.url, o.labelOrigin);
      if (bad) return refuse(`devui:link fora da forma ou da regra (${bad}): descartado, nada na tela (§12.1)`);
      // as the portal: one confirmation at a time, only right after a gesture of the user, and not in the pause
      if (asking) return o.log(`devui:link ${m.url}: já há uma confirmação na tela; descartado, não enfileirado`, false);
      if (active() === false) return o.log(`devui:link ${m.url}: sem gesto do usuário (timer, carga); descartado, como o bloqueador de janelas`, false);
      if (now() - answeredAt < LINK_PAUSE_MS) return o.log(`devui:link ${m.url}: na pausa de ${LINK_PAUSE_MS / 1000} s depois da resposta; descartado`, false);
      if (!o.link) return o.log(`devui:link ${m.url}: sem confirmação nesta página; descartado`, false);
      asking = true;
      o.log(`devui:link: a confirmação de ${m.url}`, false);
      o.link(new URL(m.url).href, (open) => {
        asking = false;
        answeredAt = now();
        o.log(open ? "devui:link: aberto numa aba nova, sem opener" : "devui:link: cancelado", false);
      });
      return;
    }
    refuse(`porta: mensagem ${JSON.stringify(m.type)} fora do contrato (devui:token, devui:storage, devui:closed, devui:presence, devui:route, devui:phone, devui:link): sem resposta`);
  }

  return {
    /** A new load of the frame: the next hello gets a new port. */
    reset() {
      held?.close();
      held = null;
    },
    /** The user's preferences changed (T22.4): `devui:user` with the three at once, through the frame's port only;
     * before the frame took its port, nothing (its token brings them). */
    user(p) {
      if (!held) return false;
      held.postMessage({ type: "devui:user", locale: p.locale ?? null, theme: p.theme ?? null, time_zone: p.time_zone ?? null });
      o.log(`devui:user entregue à moldura: ${p.locale} · ${p.theme} · ${p.time_zone}`, false);
      return true;
    },
    /** The frame out of sight, or in sight again (§13r): `devui:visible` through its port now, and at each hello. */
    visible(on) {
      shown = on;
      o.phone?.visible(on);
      if (held) tellVisible();
      o.log(`devui:visible: a interface está ${on ? "à vista" : "escondida"}`, false);
    },
    /** A `message` event of the portal's window; `frame` is the iframe's window. */
    onMessage(ev, frame) {
      if (ev.source !== frame) return; // another window's: not this frame's
      const m = ev.data;
      if (ev.origin !== "null" && ev.origin !== o.labelOrigin) {
        return refuse(`mensagem da moldura de outra origem (${ev.origin}): recusada`);
      }
      if (!isObj(m) || m.type !== "devui:hello") {
        return refuse(`mensagem da moldura fora do contrato (${JSON.stringify(m)?.slice(0, 80)}): a página só diz {"type":"devui:hello","v":1} à janela de cima (§12.1)`);
      }
      const bad = shape(m, ["type", "v"]) ?? (m.v === 1 ? null : `v = ${JSON.stringify(m.v)}, não 1`);
      if (bad) return refuse(`devui:hello fora da forma (${bad}): sem porta (§12.1)`);
      // a hello again (the page reloaded itself, or connected again): a new port, the old one closed, as the portal
      held?.close();
      const ch = new Channel();
      held = ch.port1;
      ch.port1.addEventListener("message", (e) => onPort(ch.port1, e));
      ch.port1.start();
      frame.postMessage({ type: "devui:port" }, ev.origin === "null" ? "*" : o.labelOrigin, [ch.port2]);
      o.log("devui:hello: porta entregue à moldura", false);
      // the announcement: this host keeps the page's route (the vault mode, not simulated, says it after devui:user)
      o.routes?.open((r) => ch.port1.postMessage(r));
      o.phone?.open((r) => ch.port1.postMessage(r));
      if (shown !== undefined) tellVisible();
    },
  };
}
