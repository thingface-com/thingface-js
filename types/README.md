# @thingface/devui

TypeScript types of the ThingFace browser library (devui-web.1). The library itself is not here: the platform serves
it at `/_devui/v1.js`, on the device's own origin, and the page's CSP blocks any other copy. This package has only
`v1.d.ts`, with no code and no dependencies; it is the frozen API of `api/v1.d.ts` in `thingface-js` (after the freeze,
only additions).

```sh
npm install --save-dev @thingface/devui
```

Map the URL the page imports to these types in `tsconfig.json`:

```json
{
  "compilerOptions": {
    "paths": { "/_devui/v1.js": ["./node_modules/@thingface/devui/v1.d.ts"] }
  }
}
```

```ts
import { connect, type Device } from "/_devui/v1.js";

const dev: Device = await connect();
dev.on("message", (data) => console.log(data));
await dev.send({ led: true });
```

A bundler must leave `/_devui/v1.js` as an external import (Vite: `build.rollupOptions.external`). Only the types are
needed elsewhere: `import type { Device, State } from "@thingface/devui"`.

Apache-2.0 (LICENSE, NOTICE).
