// The types by the package's name, as code that never imports the lib itself (a helper of the page, a test), under
// NodeNext (tsconfig.node.json): the package's `exports` has only the `types` condition.
import type { ConnectOptions, Device, Role, State } from "@thingface/devui";

export const podeEnviar = (d: Device): boolean => d.state === "online" && d.user.canSend;
export const opcoes: ConnectOptions = { device: "abcdefghij", maxFrame: 1024 };
export const papeis: Role[] = ["owner", "operator", "reader"];
// @ts-expect-error: not a role of the API
export const intruso: Role = "admin";
export const estados: State[] = ["connecting", "online", "offline", "reconnecting", "closed"];
