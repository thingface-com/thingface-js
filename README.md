# thingface-js

ThingFace browser library: dependency-free TypeScript that lets a device's web UI talk to the device through the
cloud relay. The platform serves it at `/_devui/v1.js`. Scope, decisions and the F0 task list live in the private
`thingface-hub` repository.

The public API is `api/v1.d.ts` (`npm run api` checks the build against it; see "Frozen v1 API" below). When
the session stops for good, its state turns `closed` and `closeReason` says why: `revoked`, `unlinked`, `blocked`,
`logout`, `replaced`, `closed` (the page's own `close()`) or `session_limit` (the device already has as many tabs as
its plan allows; the lib does not retry it, and the page may say so and call `connect()` again later). The messages
of the portal's port (`devui:token`, `devui:storage`, and `devui:closed` with 4403, 4410, 4451 or 4401) are in §12.1
of the devui.1 spec, in `thingface-hub` (`docs/protocol/devui-1.md`). The lib sends `devui:closed` 4401 when the relay closes with
4401 (it still asks for a fresh token and reconnects), and when the ticket refuses a fresh token too with 401 (the
login expired: the lib closes with `logout`), so the frame reloads once and then says the session expired. It also
sends `{"type":"devui:presence"}`, with no data, each time the relay tells (EVENT or WELCOME) a presence of a device
other than the last one it told, so the host reads the device's state at once; never for the first WELCOME, nor for the
lib's own `reconnecting` or `closed`, and never in the local mode, which has no port (decision of 22/12/2026).

The vault mode (spec §12.1 and §13i of devui.1, proposal P79, F3 T8.3): for a device of a product with end-to-end
encryption, the portal's first message on the port is `devui:vault`, and from then on the lib asks no token and no
ticket: it opens its channel through the port (`devui:open`; `devui:opened`, `devui:frame` and `devui:close` back,
with the DATA in clear), and the portal's frame runs the handshake and encrypts. `send`, `on` and `request` do not
change, so a page built before it opens in the vault mode as it is. The frame's side is `src/vault.ts`
(Noise_XXpsk3_25519_AESGCM_SHA256, the MSG envelope, the attestation, the text of the PSK, and the tunnel between the
port and the relay), never imported by `v1.ts` nor inside its ceiling; the portal carries a byte-for-byte copy
(`portal/src/cofre/vault.ts` in `thingface-server-cs`, the C# server; before the Rust shutdown, in `thingface-server`). `test/vault.test.ts` runs `test/vectors/vault-1.vec` (a copy of the
hub's, `docs/protocol/vectors/vault-1.vec`) on both paths of X25519 (WebCrypto's and the JS one), and `npm run size` reports its size apart.

The page runs in an opaque origin (decision of 16/10, "UIs de placa sem cookies"): `document.cookie`, localStorage,
sessionStorage, IndexedDB and the Cache Storage throw, and a worker by URL fails. To keep something across visits,
use `s.storage`, all asynchronous: `get(key)` (the value, or `undefined`), `set(key, value)` (anything JSON takes),
`delete(key)` and `keys()`. The portal keeps it in its own browser storage, for this user and this device (this
pairing) only, up to 64 KiB, and clears it when the user leaves the device or logs out. The errors are `DevuiError`
codes: `UNAVAILABLE` (no portal's frame), `QUOTA`, `INVALID` (a key of 1 to 256 characters; a value JSON takes),
`RATE_LIMITED` and `TIMEOUT`.

```js
const dev = await connect();
const prefs = (await dev.storage.get('prefs')) ?? { unidade: 'C' };
await dev.storage.set('prefs', { ...prefs, unidade: 'F' });
```

The user's preferences (T22.4) are in `s.user`: `locale` (`pt-BR`, `en`), `theme` (`light` or `dark`, the one in
use, Automatic already resolved) and `timeZone`, the account's IANA time zone (`America/Sao_Paulo`). The portal gives
them with each token (`devui:token` with `locale`, `theme` and `time_zone`) and, when one of them changes with the UI
open (the user's choice, the system's theme in Automatic, another account in context), sends
`{"type":"devui:user","locale":…,"theme":…,"time_zone":…}` with the three at once, through the same port; the lib
takes it only from that port, never from the window nor from another port, and only in that exact shape (a field more
or less drops the whole message). A value out of shape, null or of another type keeps the one before, and the other
fields of the same message still count (a time zone is taken with the syntax of §13l.2 of the spec, parts split by
`/` each beginning with a letter, never an offset such as `+03:00`, up to 64 characters, and when
`Intl.DateTimeFormat` takes it; a token asked before a `devui:user` and answered after it does not take the user
back). In the vault mode the portal answers no token: it sends a `devui:user` by the vault's port right after the
`devui:vault`, and at each change, under the same rules. `s.on('user', fn)` is called with the new `s.user` only when one of the three changed (the first value after
null too, from the token as well), and never after `close()`. In the local mode (the board serves the page, spec
§13g) there is no portal: the board's `/_devui/env` brings the `locale` and the `time_zone` it got from its owner's
account (one out of shape is null), `theme` stays null (use `prefers-color-scheme`), and a board that never got them
leaves both null; the env is read again at each attempt, and `on('user')` fires when it changed. Null means the browser's:
pass `undefined` in their place. The lib only hands them over; formatting and painting are the page's.

```js
const dev = await connect();
const mostrar = (u) => {
  const f = new Intl.DateTimeFormat(u.locale ?? undefined, { timeZone: u.timeZone ?? undefined, dateStyle: 'short', timeStyle: 'short' });
  document.getElementById('agora').textContent = f.format(new Date());
  document.documentElement.dataset.theme = u.theme ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
};
mostrar(dev.user);
dev.on('user', mostrar);
// with the simple database: the account's days, in its time zone
const { groups } = await dev.db.table('leituras').aggregate({ groupBy: 'day', tz: dev.user.timeZone ?? 'UTC', calc: { n: { count: true } } });
```

The files the board sent to the cloud (spec §13n of devui.1; up to 100 MiB each, kept 30 days) are `s.files`, through
the portal and the user's session too: `list()` gives the files (the newest first, each with its `id`, `name`, `size`,
`state` and dates) and the plan's use; `download(id)` starts the browser's download (the portal starts it: the frame
cannot navigate to the storage); `url(id)` gives a fresh address of 5 minutes, to show, copy or open in another tab
(the page itself cannot fetch it); `delete(id)` is the owner's and
an administrator's. Each call is one `devui:files` on the port (`{op, file}`); a refusal is a `DbError`, as `s.db`'s
(`NOT_FOUND` for a file that expired, was deleted or is still arriving).

```js
const { files } = await dev.files.list();
button.onclick = () => dev.files.download(files[0].id);
```

The account's simple database (P82; spec §13k.4 of devui.1) is `s.db`, through the portal too, with the user's session:
`s.db.table(name)` for the device's records and `s.db.account.table(name)` for the owning account's, each with
`insert(record, { opId })`, `update(id, set)`, `updateWhere(filter, set)`, `delete(id)`, `deleteWhere(filter)`,
`find({ filter, sort, limit, cursor, tz })` and `aggregate({ filter, groupBy, tz, calc })`. Each call is one
`devui:db` on the port (`{scope, query}`: the request of §13k.4 without `scope`, which the portal's route gives); the
portal takes it to `POST /api/devices/<id>/db` (or `/db/account`) and gives back the cloud's answer. The cloud checks
the user's role and, for a guest, the table's marks. A refusal is a `DbError` (a `DevuiError`) with the cloud's
`error`, `field` and `why`, the HTTP `status` and `retryAfterMs`; its `code` is `INVALID`, `FORBIDDEN`, `NOT_FOUND`,
`QUOTA`, `TOO_LARGE`, `RATE_LIMITED`, `UNAVAILABLE` (no portal's frame, too) or `TIMEOUT` (10 s). A `Date` goes as
`{"$date"}`.

```js
await dev.db.table('creditos').insert({ valor: 500 });
const { groups } = await dev.db.table('creditos').aggregate({
  filter: { ts: { gte: '2026-10-01', lt: '2026-11-01' } }, tz: 'America/Sao_Paulo', calc: { total: { sum: 'valor' } },
});
```

An app's page (F3, spec §13d of devui.1: one UI of the account for several devices, each linked by its owner) gets
the same session, and its devices in `s.devices` (the aliases its token reached, in order) and `s.device(alias)`: a
`Device` of the same shape for each, with the user's role on that device (the lesser of the role in the app and the
ceiling its owner gave), its own state, `send`, `request`, `on('message')` and `lastKnown`. A reader's `send` fails
with `FORBIDDEN`; an alias the token did not reach gives `null`; a device left out at its limit of sessions stays
`offline`. The app's own session has no device to send to (`UNAVAILABLE`).

```js
const app = await connect();
const bomba = app.device('bomba');
bomba?.on('message', (m) => mostrar(m));
await bomba?.send({ liga: true });
```

The page's own route (`route`; proposal of 25/12/2026, spec §12.1): which screen of the UI is open, so the browser's
and the phone's back, the reload and a copied address work inside it. The host (the portal's page, the app) owns the
history; the page says where it went and hears where to go, and nothing reloads it.

```js
import * as tf from '/_devui/v1.js'; // never `import { route }`: it stops the whole page where the lib is older

mostrarTela(tf.route?.current ?? '');                     // before connect(); '' is the first screen
tf.route?.on(mostrarTela);                                // each change: go()'s own, and the user's back and forward
tf.route?.go('cameras/3', { title: 'Câmera 3', icon: 'icones/camera.png' }); // a new step ("push")
tf.route?.go('alarmes', { mode: 'back' });                // back to it, or "replace" when it is not behind
```

In the page's code a route has no `/` in front (`cameras/3`), and `''` is the first screen: the cloud and `devui pack`
refuse a bundle whose code has a quoted absolute path, and `go('/…')` or `current === '/…'` would be one. `go()` takes one
slash in front too, and it means the same (for a route put together at run time); `current` and `on()` never have it. On
the port (`devui:route`), in the frame's fragment (`route=`) and in the portal's address (`#r=/cameras/3`) the same route
has the slash.

A route has up to 255 characters of ASCII, with no `& # ? \`, quotes, `<`, `>` or space (each part through
`encodeURIComponent`; `go()` itself turns the `'` it leaves into `%27`); `go()` throws `INVALID` for one out of that. `title`
(up to 60 characters) and `icon` (the exact name of a PNG of the bundle) are for the app's shortcut; one out of shape is
none. **A route only shows a screen: it never acts on the device**, since someone else's link may open it, and it carries
no secret. A page that uses it makes no history of its own (`location.hash =`, `pushState`). With a host that keeps no
history (one of before, the board's own page) the route lives in the page's memory.

On the port, `devui:route` goes both ways (`src/route.ts`): the host's first one, after the port (in the vault mode, after
`devui:vault` and `devui:user`), says it keeps a history; before it the lib posts nothing, and what the page did
meanwhile goes as one `replace` (only a name for the screen gives way to the route the host announces).
`sim/portal-route.js` is the host's side in a browser, which the simulator uses, and
`test/route.test.ts` runs the two against each other in random orders.

Whether the person sees the page (`visible`; proposal of 26/12/2026, spec §13r): the app may load a favorite's UI before
the tap and keep it alive, out of sight, and the browser does not know it (`document.hidden` stays `false`).
`visible.current` is `false` when the host said the page is out of sight or `document.hidden` is `true`, and
`visible.on(fn)` calls `fn` with the new value at each change and gives back what turns it off.

```js
import * as tf from '/_devui/v1.js'; // never `import { visible }`: it stops the whole page where the lib is older

const mostrar = (visivel) => (visivel ? video.play() : video.pause());
mostrar(tf.visible?.current ?? true);
tf.visible?.on(mostrar);
```

Out of sight, the page goes on receiving the state and may ask for data, to be ready at the tap; it **pauses** video,
audio, camera, a continuous animation and the repeated reading nobody sees, and takes them up again when shown. And
**loading the page never acts on the device**: it may load with no tap at all.

On the port it is `{"type":"devui:visible","v":1,"visible":true|false}`, from the host only (`src/visible.ts`). The host
that hides pages sends it after each `devui:port` and at each change. A new port starts in sight until its host says
otherwise, so a page never stays paused by the word of a port that is gone. With no message (the portal, the board's own
page) it follows `document.hidden` alone, and with no `document` it is `true`. The channel stays open out of sight: the
5 min that close it are of `document.hidden`.

The npm package `@thingface/devui` carries the types of `api/v1.d.ts` only, with no code and no dependencies (`types/`):
`npm run types`, after the build, makes it in `dist/types`, checks it with `npm pack --dry-run` and installs its tarball
in an empty project, where a page is checked against it. It is not published from here.

## Simulator (`sim/`, F3 T14.6)

`sim/` is the cloud and the device on the developer's machine, with no board: a bundle runs against it through the same
contract the portal gives it (`/_devui/env`, the frame's port with `devui:token` and `devui:storage`, the ticket, the
WebSocket of devui-web.1, sessions and roles), with the lib of this repository. The relay's side checks each frame of
the tab in the order of §3.4 of the spec (`sim/wire.ts`) and refuses what is out of the protocol with the relay's code
and a sentence saying why (in the log, in red); the portal's side (`sim/portal-core.js`) refuses a port message out of
its exact shape. No dependency at run time (its WebSocket server is `sim/ws.ts`).

```sh
npm run sim -- sim/example --device sim/example/device.mjs   # from the repository: the lib built from src/
# open http://127.0.0.1:8787/
```

The portal's page is at `http://127.0.0.1:<port>/` and the label's origin at `http://localhost:<port>/`; the lib takes
`http://localhost` and `http://127.0.0.1` portals in the env for that (https only for any other host), and the cloud's
env lists only https portals. `sim/example/` is the "Olá, LED" page of the scope with a request and `s.storage`, and its
device's script. `test/sim.test.ts` runs that page against the simulator (the acceptance) and frames out of the
protocol (the control). `npm run sim-pack`, after `npm run build`, makes the npm package `@thingface/devui-sim` in
`dist/sim` (with `bin` `devui-sim` and the built lib), checks it with `npm pack --dry-run`, installs its tarball in an
empty project and runs it there; it is not published from here. Its use is in `sim/README.md`.

## Frozen v1 API

Since 16/10/2026 (F1 T14.7, decision of the product's owner) the v1 API, `api/v1.d.ts`, is frozen. Nothing in it is
removed, nor changes its signature or its meaning; only compatible additions go in: a new export, a new member, a new
overload of `on`, a new value in one of the four open unions, `CloseReason`, `Code`, `State` and `Role` (the page
already takes a code it does not know, `E<number>`; a page that switches over one of them keeps a `default`; decision
of 16/10), and a new member of an interface
the page hands to the lib (`ConnectOptions`, and whatever it reaches) only when it is optional. A break needs a v2,
served at `/_devui/v2.js` with its migration path, while `/_devui/v1.js` stays.

The lock is `npm run api` (in CI, after `npm run build`): `tools/api-compat.ts` cuts `api/v1.d.ts` and the build's
`dist/v1.d.ts` into items (each export, each member of an interface or class), comments out and whitespace collapsed
outside string literals, and fails on an item removed or changed (a parameter, a type, `readonly`, a generic, the
value of a constant or of an enum), a union narrowed, or a new required member of an interface the page builds and
hands to the lib, wherever it reaches it (a parameter, a member of one, `Readonly<X>`, `X | null`, an alias); an
addition passes, and is listed. `npm run api -- --accept` copies the build to `api/v1.d.ts` only when nothing breaks,
which records the additions so they are locked too (the package of the types, `npm run types`, takes only an
`api/v1.d.ts` equal to the build). The lock reads text: a meaning changed under the same text (a code sent at
another moment, a default changed) is not seen by it, and is the review's and the tests' (`test/freeze.test.ts`
plants each break and each addition on a copy of `api/v1.d.ts`).
