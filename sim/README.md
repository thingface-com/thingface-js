# @thingface/devui-sim

Run your device's web UI (the bundle) on your machine, with no board and no cloud. The simulator is the cloud and the
device: it serves your bundle the way the cloud does, with the very library the platform serves at `/_devui/v1.js`, and
gives the page the same contract the portal gives it (the frame's port, the token, the ticket, the WebSocket of
`devui-web.1`). Each frame the page sends is checked against the protocol, and what is out of it is refused with the
relay's code and a sentence saying what was wrong.

```sh
npx devui-sim ./ui --device ./ui/device.mjs
# open http://127.0.0.1:8787/
```

The page on the left is your bundle, in a frame, as in the portal; the panel on the right is the device: take it
offline, change the user's role (owner, operator, reader), cut the cloud's connection, send a message to the page, and
read the log (in red, what the simulator refused). Saving a file of the bundle reloads the frame.

## The device's script

The device is a module whose default export gets the simulated device: what the firmware would do with `devui_send`
and `devui_reply`.

```js
// device.mjs
export default function (device) {
  let led = false;
  device.on("open", (s) => device.send({ led }, { state: true, session: s.session })); // a tab opened
  device.on("message", (data, meta) => {
    if (meta.request) return { led };          // the answer to s.request()
    led = !!data.led;
    device.send({ led }, { state: true });     // to every tab; STATE: the page's lastKnown
  });
}
```

- `device.on("message", (data, meta) => …)`: `data` is an object (JSON text), a string or an `ArrayBuffer`; `meta` has
  `session`, `request`, `user` (`{ id, role }`) and `reply(data)`. Returning a value from a request's handler answers
  it too. A request with no answer ends in `TIMEOUT` on the page.
- `device.on("open" | "close", (s) => …)`: a tab's session opened or closed (`s.session`, `s.user`).
- `device.send(data, { state, session })`: to every tab, or to one session; `state: true` marks it as the device's
  state (the cloud keeps the last one and hands it to the next tab, `lastKnown`).
- `device.setOnline(false)`: the device leaves the cloud (the page sees `offline`; its sends fail with `OFFLINE`).
- `device.log(...)`: a line in the log.

With no `--device`, the device answers each request with `{ echo: <what came> }`.

## Options

| Option | Default | |
|---|---|---|
| `[folder]` | `.` | the bundle's folder, with `index.html` |
| `--device <file>` | echo | the device's script |
| `--port <n>` | 8787 | the portal is at `http://127.0.0.1:<n>/`, the bundle at `http://localhost:<n>/_t/<credential>/` |
| `--role <role>` | `owner` | `owner`, `operator` or `reader` (a reader cannot send: `FORBIDDEN`) |
| `--offline` | | the device starts offline |
| `--max-frame <B>`, `--max-msg <B>` | 1024, 4096 | the device's `MAX_RX_FRAME` and `MAX_RX_MSG`: the lib splits by the first and refuses past the second (`TOO_LARGE`) |
| `--sessions <n>` | 4 | how many tabs the device takes; past it, sends fail with `OFFLINE` |
| `--no-reload` | | a changed bundle sends only the `update` event, without reloading the frame |

## The user's preferences

The token brings `locale`, `theme` and `time_zone` (`pt-BR`, `dark` and `America/Sao_Paulo` to start). Change them in
the panel ("preferências do usuário", «trocar»), or from a script or a test while the portal's page is open:

```sh
curl -X POST http://127.0.0.1:8787/_sim/control -H 'content-type: application/json' \
  -d '{"op":"user","time_zone":"Europe/Lisbon","locale":"en","theme":"light"}'
```

Only the fields given change. The portal's page then sends the frame `{"type":"devui:user",…}` with the three at once,
through the frame's port, as the portal does, and the page's `s.on('user')` fires (`s.user.timeZone`); the next token
brings them too. The values are not checked here, so a time zone out of shape (`"Nowhere/Land"`) shows the lib keeping
the one before. From the module, `sim.setUser({ time_zone: "Asia/Tokyo" })` does the same (`sim.user` reads them).

## The page's route

A page that uses `route` (`tf.route?.go('cameras/3')`) gets the browser's back, forward and reload: the simulator's
portal keeps its route in the address, there with a `/` in front (`http://127.0.0.1:8787/#r=/cameras/3`), and the log
shows each `devui:route`. As in the cloud, a `push` with no gesture of the user, right after a back or past 10 in 10 s
becomes a `replace`, and the log says so.

## The page out of sight

The app may keep a page loaded and out of sight, and says so with `devui:visible`; the library gives it in `visible`
(`tf.visible?.current`, `tf.visible?.on(fn)`). Uncheck "a pessoa vê a interface" in the panel to hide it, and check it to
show it. The frame only gets dim, so you can see that the video and the animations pause. Until the first use of the
box the simulator says nothing, as the portal; from then on it says it at each change and at each load of the frame, as
the app.

## As in the cloud

- The bundle runs in an opaque origin (CSP `sandbox` without `allow-same-origin`): cookies, `localStorage`,
  `sessionStorage` and IndexedDB throw. Keep things with `s.storage`; the portal keeps them (here, in the portal page's
  browser storage), up to 64 KiB.
- The bundle's files open only under the credential's prefix (`/_t/<credential>/`): use relative paths (`app.js`,
  not `/app.js`). An absolute path gets 404, and the log says why.
- The page opens no window of its own (the frame's `sandbox` has no `allow-popups`, as in the cloud since 30/10):
  `window.open` and links with `target=_blank` or to another site go, through the library, to the portal, which asks
  the user and opens them in a new tab. Only right after a click of the user, one at a time; a page without the
  library opens no link at all.
- Import the library by its absolute path, `/_devui/v1.js`, never from a CDN or bundled in.
- ThingFace's style sheets and fonts open at `/_devui/lib/thingface-ui@1/` (the newest version 1) and at an exact version
  (`thingface-ui@1.0.1`), as in the cloud, and take no room in the bundle.

Not simulated: the page of an app with several devices, the plan's quotas, the bundle's signature, and real accounts.
Opened outside the portal, at `http://localhost:<port>/_t/<credential>/#t=sim`, the page uses the development secret of
the test environment (no portal: `s.storage` gives `UNAVAILABLE`).

Apache-2.0 (LICENSE, NOTICE).
