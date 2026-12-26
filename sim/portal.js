// The simulator's portal page in the browser: mounts the frame, answers it through portal-core.js, and draws the
// device's panel from the server's events (/_sim/events).
import { createPortal } from "/portal-core.js";
import { createRouteHost } from "/portal-route.js";

const $ = (id) => document.getElementById(id);
const post = (body) =>
  fetch("/_sim/control", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    .then(async (r) => {
      if (!r.ok) alert((await r.json().catch(() => ({}))).error ?? r.status);
    });

export function start(frameUrl, labelOrigin) {
  let frame = $("moldura");
  // the portal keeps s.storage in its own browser storage (here, localStorage of the portal's origin)
  const PREFIX = "devui-sim:";
  const store = {
    get: (k) => localStorage.getItem(PREFIX + k) ?? undefined,
    set: (k, v) => localStorage.setItem(PREFIX + k, v),
    delete: (k) => localStorage.removeItem(PREFIX + k),
    keys: () => Object.keys(localStorage).filter((k) => k.startsWith(PREFIX)).map((k) => k.slice(PREFIX.length)).sort(),
  };
  // the page's route, in this page's history and address, as the portal's page of a device
  const routes = createRouteHost({ url: true, log: (text) => post({ op: "portal", text, refused: false }) });
  let reloadedAt = 0;
  const portal = createPortal({
    labelOrigin,
    store,
    routes,
    token: () => fetch("/_sim/token", { method: "POST" }).then((r) => r.json()),
    log: (text, refused) => post({ op: "portal", text, refused }),
    // devui:link (Q8): the confirmation, as the portal's; «Abrir» opens it without opener nor referrer, and takes no
    // click in its first second (a double click begun on the UI must not land on it)
    link: (url, answer) => {
      const d = $("link");
      $("link-host").textContent = new URL(url).hostname;
      $("link-url").textContent = url;
      $("link-sim").disabled = true;
      const t = setTimeout(() => ($("link-sim").disabled = false), 1000);
      const end = (open) => {
        clearTimeout(t);
        d.onclose = null;
        if (d.open) d.close();
        if (open) window.open(url, "_blank", "noopener,noreferrer");
        answer(open);
      };
      $("link-sim").onclick = () => end(true);
      $("link-nao").onclick = () => end(false);
      d.onclose = () => end(false);
      d.showModal();
    },
    closed: (code) => {
      // 4401: the portal reloads the frame once; a second one within 60 s is "session expired" (DP38 (8))
      if (code === 4401 && Date.now() - reloadedAt > 60_000) mount();
    },
  });
  const mount = () => {
    reloadedAt = Date.now();
    portal.reset();
    // a new element, never a new src: a frame that navigates leaves a step of its own in the browser's history
    const f = frame.cloneNode();
    const route = routes.fragment();
    f.src = frameUrl + (route ? `#${route}` : "");
    frame.replaceWith(f);
    frame = f;
  };
  window.addEventListener("message", (ev) => portal.onMessage(ev, frame.contentWindow));
  mount();

  $("alternar").onclick = () => post({ op: "online", on: $("presenca").dataset.on !== "1" });
  $("queda").onclick = () => post({ op: "drop" });
  $("recarregar").onclick = mount;
  $("avista").onchange = (e) => {
    frame.classList.toggle("escondida", !e.target.checked);
    portal.visible(e.target.checked);
  };
  $("papel").onchange = (e) => post({ op: "role", role: e.target.value });
  $("enviar").onclick = () => post({ op: "send", text: $("texto").value, state: $("estado").checked });

  const ev = new EventSource("/_sim/events");
  ev.addEventListener("status", (e) => {
    const s = JSON.parse(e.data);
    const p = $("presenca");
    p.textContent = s.online ? "dispositivo online" : "dispositivo offline";
    p.className = `pill ${s.online ? "on" : "off"}`;
    p.dataset.on = s.online ? "1" : "0";
    $("alternar").textContent = s.online ? "derrubar o dispositivo" : "ligar o dispositivo";
    $("papel").value = s.role;
    if (document.activeElement?.closest?.("#prefs") == null) {
      $("idioma").value = s.user.locale;
      $("tema").value = s.user.theme;
      $("fuso").value = s.user.time_zone;
    }
    $("abas").textContent = `${s.tabs.length} aba(s) · quadro ${s.maxFrame} B · mensagem ${s.maxMsg} B`;
  });
  ev.addEventListener("log", (e) => {
    const l = JSON.parse(e.data);
    const div = document.createElement("div");
    div.className = `k-${l.kind}`;
    const t = new Date(l.at).toTimeString().slice(0, 8);
    div.textContent = `${t} ${l.code !== undefined ? `[${l.code}] ` : ""}${l.text}`;
    const box = $("log");
    const end = box.scrollTop + box.clientHeight >= box.scrollHeight - 4;
    box.append(div);
    while (box.childElementCount > 500) box.firstElementChild.remove();
    if (end) box.scrollTop = box.scrollHeight;
  });
  // the user's preferences changed (the panel or POST /_sim/control {"op":"user",…}): devui:user to the frame (T22.4)
  ev.addEventListener("user", (e) => portal.user(JSON.parse(e.data)));
  $("preferencias").onclick = () => post({ op: "user", locale: $("idioma").value, theme: $("tema").value, time_zone: $("fuso").value });
  ev.addEventListener("reload", mount);
  ev.addEventListener("remount", mount);
}
