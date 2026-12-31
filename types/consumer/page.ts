// A page's TypeScript against @thingface/devui installed from its tarball (tools/types.ts): the hello world of scope
// §7.5, importing the URL the platform serves, mapped to the package by `paths` (tsconfig.json). Each line marked
// to expect an error must be one: with no types (an `any`), the mark is unused and tsc fails.
import { connect, DevuiError, type CloseReason, type Device, type Message, type State } from "/_devui/v1.js";

const $ = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;
const dev: Device = await connect();
let aceso = false;
const mostrar = (m: Message): void => {
  aceso = !!(m as { led?: boolean }).led;
  $("led").textContent = aceso ? "aceso" : "apagado";
};
if (dev.lastKnown) mostrar(dev.lastKnown.data);
dev.on("message", (data, meta) => {
  if (meta.state) mostrar(data);
});
dev.on("state", (st: State) => {
  $("estado").textContent = st;
  ($("botao") as HTMLButtonElement).disabled = st !== "online" || !dev.user.canSend;
});
$("botao").onclick = () => {
  dev.send({ led: !aceso }, { ack: "device" }).catch((e: unknown) => {
    if (e instanceof DevuiError) $("estado").textContent = e.code;
  });
};
const why: CloseReason | null = dev.closeReason;
console.log(why, dev.transport, dev.devices.length, dev.device("outro"));

// the module of a schema: what `casa.d.ts` declares is what comes (contrato-2.md)
interface CasaThing {
  readonly state: { temperatura: number | null };
  tf: Device;
  portao: { abrir(p: { tempo: number }): Promise<object> };
}
declare const casa: { readonly __thing?: CasaThing };
const thing = await connect(casa, { adapter: { state: (m) => m as object, set: (c: { luz: number }) => ({ v: c.luz }) } });
const grau: number | null = thing.state.temperatura;
await thing.portao.abrir({ tempo: 5 });
const { portao, caixa } = await connect({ portao: casa, caixa: casa });
await portao?.portao.abrir({ tempo: 5 });
console.log(grau, caixa?.tf.state);
// @ts-expect-error: no such action
void thing.portao.fechar();
// @ts-expect-error: a device that is not linked is null
void caixa.tf;
// what connect() gave before the schema is the same
const vazio: Device = await connect({});
const antes: Awaited<ReturnType<typeof connect>> = vazio;
console.log(antes.state);
// @ts-expect-error: the options are checked as before
void connect({ device: 5 });

// @ts-expect-error: not a state of the API
const nenhum: State = "sleeping";
// @ts-expect-error: the ack level is "relay" or "device"
void dev.send({}, { ack: "page" });
// @ts-expect-error: lastKnown is read-only
dev.lastKnown = null;
// @ts-expect-error: no such event
dev.on("presence", () => {});
console.log(nenhum);
