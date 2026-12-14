// The simulated device of the "Olá, LED" example: what the firmware would do with devui_send and devui_reply.
export default function (device) {
  let led = false;
  // the state as each tab opens, and to every tab when it changes (STATE: the page's lastKnown, D20)
  device.on("open", (s) => device.send({ led }, { state: true, session: s.session }));
  device.on("message", (data, meta) => {
    if (meta.request) return { led, uptime_s: Math.round(process.uptime()) };
    if (data && typeof data === "object" && "led" in data) {
      led = !!data.led;
      device.log(`LED ${led ? "aceso" : "apagado"} por ${meta.user.role} (sessão ${meta.session})`);
      device.send({ led }, { state: true });
    }
  });
}
