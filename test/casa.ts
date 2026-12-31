// `web/index.html` and `web/front.js` of the proposal's §2, as they are there.

import { readFileSync } from "node:fs";

export const INDEX = `<span tf="temperatura"></span>
<input type="range" tf="lampada.intensidade">
<span tf="portao.aberto" tf-true="Aberto" tf-false="Fechado"></span>
<button tf-action="portao.abrir" tf-param-tempo="5">Abrir</button>
<p id="aviso"></p>
<script type="module" src="front.js"></script>`;
/** The end of each module `devui schema gen` writes (PAGE_HOLD of the SDK's tools/devui_contract.py, whose tests compare the two):
 * what locks the controls before the page's `load`. */
export const HOLD = readFileSync(new URL("./hold.js", import.meta.url), "utf8").replaceAll("\r\n", "\n");
export const FRONT = `import { connect } from '/_devui/v1.js';
import casa from './casa.js';           // gerado

const thing = await connect(casa);

thing.on.portao.abrir = ({ tempo }) => {
  aviso.textContent = \`Portão aberto pelo botão, por \${tempo} s\`;
};
`;
