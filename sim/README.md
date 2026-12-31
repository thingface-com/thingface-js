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

## The binary contract

A device whose firmware uses a binary contract: `device.contract(contract)`, with the module `devui contract gen` made for
the page, gives the SDK's `publish()`.

```js
import contract from "./thermostat_contract.js";
export default function (device) {
  const c = device.contract(contract); // the newest version; { version: 2 } for another
  setInterval(() => c.publish({ temperature: 20 + Math.random(), heat: { relay: false } }), 500);
}
```

The page reads it with `s.contract(contract)`, by the rates of the contract, and `s.history(…)` has the samples since the
simulator started. The question of a page that lost a message (`0xDF`, `WANT_STATE`) is answered with the whole state, and
a version the page lacks opens at `/_devui/contract/`. Not simulated: `tolerance`, `urgent`, packets, remote rates and the
time of keeping.

## The schema

A device whose firmware uses a schema: `device.thing(casa)`, with the page's own module (`casa.js`, by `devui schema gen`), gives
the program's `thing`, with the names of the firmware.

```js
import casa from "./casa.js";
export default function (device) {
  const thing = device.thing(casa); // the newest version; { version: 1 } for another
  thing.on.portao.abrir = (p) => (energia ? p.ok : p.sem_energia); // p.tempo, p.role, p.reply, p.later; nothing: ok
  thing.on.changed = (state) => console.log(state.lampada.intensidade);
  setInterval(() => (thing.state.temperatura = 20 + Math.random()), 500); // the variables: what changes goes by itself
  setTimeout(() => thing.ui.portao.abrir({ tempo: 5 }), 10_000); // an action to the pages
}
```

`thing.on.set` checks a change before it holds, `thing.done.<group>.<action>` ends an action that answered `p.later`, and
`thing.restart()` starts the board again (another start for `once`). With no script at all, `npx devui-sim ./ui --schema
./ui/casa.js` gives a board that takes every change and answers ok to every action. Not simulated: the deadline of a request in
the program's queue, and the rest as above.

With no `--device`, the device answers each request with `{ echo: <what came> }`.

## Options

| Option | Default | |
|---|---|---|
| `[folder]` | `.` | the bundle's folder, with `index.html` |
| `--device <file>` | echo | the device's script |
| `--schema <file>` | | a board with no script, by the module of the schema (`casa.js`) |
| `--port <n>` | 8787 | the portal is at `http://127.0.0.1:<n>/`, the bundle at `http://localhost:<n>/_t/<credential>/` |
| `--role <role>` | `owner` | `owner`, `operator` or `reader` (a reader cannot send: `FORBIDDEN`) |
| `--offline` | | the device starts offline |
| `--max-frame <B>`, `--max-msg <B>` | 1024, 4096 | the device's `MAX_RX_FRAME` and `MAX_RX_MSG`: the lib splits by the first and refuses past the second (`TOO_LARGE`) |
| `--sessions <n>` | 4 | how many tabs the device takes; past it, sends fail with `OFFLINE` |
| `--phone <features>` | none | the pretend phone: `alarm,location=granted` (with no state, `ask`) |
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

## The pretend phone

A page that uses `phone` (`tf.phone?.request('alarm')`) works here with no phone. To start there is none, as in the portal: every
feature is `unavailable`. Say what the product would declare, in the panel ("celular") or as it starts:

```sh
npx devui-sim ./ui --phone alarm,location,ble          # each one waits for the person (ask)
npx devui-sim ./ui --phone alarm=granted,sos=suspended
```

- **Permit and refuse:** `request()` opens the question over the page, with "Permitir" and "Negar", in the place of the
  app's own screen. The second refusal is for good (`denied`); the panel changes it back, as the app's settings.
- **Suspend:** choose `suspended` in the panel. The page hears it in `phone.on()`, and the phone loses its alarms.
- **Ring:** the panel lists the alarms on the phone, the page's and the board's, each with "tocar", "parar" and "soneca" (10 min).
  They ring only by the button, never by the clock.
- **The app's refusals** are the same: `GESTURE` with no tap in the last seconds (`request()`, `location.once()`, `sos.open()` and
  `ble.pick()`), `HIDDEN` with the page out of sight, `DENIED` before the permission, `RATE_LIMITED` past 30 a minute or with one of the
  same in course, and past 20 a second in the Bluetooth of the device already picked.
- `location.once()` gives a fixed point in São Paulo; `sos.open()` opens nothing.
- **The Bluetooth device** keeps what is written to a characteristic, gives it back in `read()` and to who listens, and takes
  any service, declared or not. "derrubar o Bluetooth" ends the connection as a device out of reach does (the page's `closed` is
  called, and what comes next is `CLOSED`), and hiding the page ends it too; with "o aparelho recusa" checked, everything is `FAILED`.

### What the board sends, and what it hears

The device's script has the SDK's calls, and hears what happens on the phone, as the firmware does with `DEVUI_OPT_PHONE`:

```js
device.notify("O portão abriu", { kind: 1 });                    // a notice; devui_notify
device.notify("Vazamento na cozinha", { kind: 2, level: "alert" }); // an alert: it rings until somebody stops it
device.alarms.set([{ id: "remedio", text: "Remédio das 8", time: "08:00", days: [1, 2, 3, 4, 5] }], { tag: "v1" });
device.on("phone", ({ kind, ref, at, user }) => {
  // kind: 1 an alarm of the board rang, 2 stopped, 3 snoozed (`at`: when it rings again, in ms); ref: the alarm's id
  //       4 an alert was stopped; 5 somebody called for help, 6 the call ended
});
```

- **`notify()`** gives `ok`, `offline`, `not_supported` (the product does not declare it, or it is suspended) or `over_quota`. `ok` says that
  it was sent, not that somebody got it: with the feature still in `ask` it is lost, and the log says so. The panel shows each one
  with the screen it opens (the option `route`, with the slash in front or without it, as on the board); a new one takes the place of the
  last of the same `kind`.
- **The limits** are the cloud's: 5 notices at once, 10 an hour and 50 a day; 3 alerts an hour and 10 a day. The first one above
  them is lost, in red in the log (4429), and the next ones give `over_quota` until the wait ends.
- **`alarms.set(list, { tag })`** gives `{ status, sent, version, n, tag, phones }`, and `alarms.get()` the list in force. With the same `tag` and
  the same number of alarms nothing is sent. Up to 60 lists an hour (`status: "limit"`). The list is apart from the page's, and
  waits in the cloud until the person permits alarms.
- **The board does not hear** of the page's own alarms, nor of anything while it is offline.
- A text, a kind, an id or a route out of the rules throws, and the message says where.

From a script or a test, while the portal's page is open (from the module, `sim.setPhone(…)`, `sim.alarm("ring", "remedio")`,
`sim.alert("stop", 2)`, `sim.notice("open", 1)`, `sim.sos(true)` and `sim.phone`):

```sh
curl -X POST http://127.0.0.1:8787/_sim/control -H 'content-type: application/json' \
  -d '{"op":"phone","features":{"alarm":"granted","ble":null}}'      # null: no longer declared
curl -X POST http://127.0.0.1:8787/_sim/control -H 'content-type: application/json' \
  -d '{"op":"alarm","action":"ring","id":"remedio"}'                 # ring, stop or snooze; "source": "ui" or "device"
curl -X POST http://127.0.0.1:8787/_sim/control -H 'content-type: application/json' \
  -d '{"op":"alert","action":"stop","kind":2}'                       # or open; {"op":"notice"}: open or dismiss
```

Not simulated: more than one phone, the limit of 200 notices a day of each person, the phrases of the vault mode (`kinds`), and the
screens of the call for help: "pedir" and "encerrar" in the panel only tell the board.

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
