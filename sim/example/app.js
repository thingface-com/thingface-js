// The "Olá, LED" page of the scope (§7.5), with a request and s.storage: it runs the same against the simulator and
// against the cloud.
import { connect } from "/_devui/v1.js";

const $ = (id) => document.getElementById(id);
const dev = await connect();
let aceso = false;
const mostrar = (m) => {
  if (m && typeof m === "object" && "led" in m) {
    aceso = !!m.led;
    $("led").textContent = aceso ? "aceso" : "apagado";
  }
};
const habilitar = () => {
  $("botao").disabled = dev.state !== "online" || !dev.user.canSend;
  $("ler").disabled = dev.state !== "online" || !dev.user.canSend;
};
if (dev.lastKnown) mostrar(dev.lastKnown.data); // opens with data even with the device offline
dev.on("message", mostrar);
dev.on("state", (st) => {
  $("estado").textContent = st;
  habilitar();
});
$("estado").textContent = dev.state;
$("papel").textContent = dev.user.role;
habilitar();

// the user's locale, theme and time zone (T22.4): from the portal, or from the board in the local mode; null there
// without them, and the browser's take their place; on("user") when the user changes one of them
const preferencias = (u) => {
  const f = new Intl.DateTimeFormat(u.locale ?? undefined, { timeZone: u.timeZone ?? undefined, dateStyle: "short", timeStyle: "medium" });
  $("hora").textContent = f.format(new Date());
  $("fuso").textContent = f.resolvedOptions().timeZone;
  document.documentElement?.setAttribute?.("data-theme", u.theme ?? "dark");
};
preferencias(dev.user);
dev.on("user", preferencias);

let vezes = 0;
try {
  vezes = (await dev.storage.get("vezes")) ?? 0;
} catch {
  // no portal's frame (the F0's path): nothing kept
}
$("vezes").textContent = String(vezes);

$("botao").onclick = async () => {
  try {
    await dev.send({ led: !aceso }, { ack: "device" }); // absolute state, never a toggle (D8)
    vezes += 1;
    $("vezes").textContent = String(vezes);
    await dev.storage.set("vezes", vezes).catch(() => {});
  } catch (e) {
    $("resposta").textContent = `falhou: ${e.code}`;
  }
};
$("ler").onclick = async () => {
  try {
    const r = await dev.request({ ler: "led" });
    $("resposta").textContent = `o dispositivo respondeu: ${JSON.stringify(r)}`;
  } catch (e) {
    $("resposta").textContent = `falhou: ${e.code}`;
  }
};
