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

The binary contract (P95; `docs/protocol/contrato-1.md` of the hub): a device whose firmware uses a contract sends only the
values, and the page reads them with the module `devui contract gen` makes. `s.contract(contract)` gives the state as an
object, `s.history(fields, range, fn)` the history the cloud kept, joined with what comes live. Both are in `contract.js`, a
file apart that `v1.js` loads at the first use (`src/contract.ts`; ceiling of its own in `npm run size`).

```js
import contract from './thermostat_contract.js'; // { name, versions: { "2": { hash, fields: [[name, type, to, extra]], … } } }

const state = dev.contract?.(contract); // undefined where the lib is older
state?.on('state', (s, meta) => mostrar(s.temperature, s.heat.relay, meta.live)); // always the whole object
state?.on('outdated', () => avisar('página desatualizada'));

const off = dev.history?.('temperature', { last: '8h' }, (points, { gap, error }) => desenhar(points));
```

- `state.current` is computed at each read: a `countdown` and a `countup` go on from the arrival. With `meta.live` false it is
  the state the cloud kept (`lastKnown`): shown, but no change is applied before a whole state of this connection.
- `state.behind`: a message was lost. The lib asks for the whole state 1.5 s later and then every 3 s: who may send, with
  the 1-byte message `0xDF`, which the SDK keeps for itself; who may not, with the frame `WANT_STATE` (0x76) to the relay.
  In the vault mode the relay has no state to give, and the tunnel (`src/vault.ts`) keeps that frame: it does the handshake again
  in the same channel, and the board says the whole state to who comes in. At most once every 10 s, twice as long each time while no
  whole state comes (up to 320 s), and not while a request waits for its answer (up to 30 s), which the board would drop.
- `state.outdated`: the device uses a version, or a content, the page does not have. The lib first asks the cloud for it, once
  at `/_devui/contract/<first 8 hex of the hash>-<version>.json` (the shape of the module, one version, with its `name` and
  `version`; the whole hash, the name and the number have to match), never on the board's own page. Only a 404, or a content
  that does not match, makes it `outdated`: with no answer (the network, a 5xx) the lib says nothing and asks again after
  2, 4, 8… s, up to a minute. While `outdated` holds, `state.current` is null: what was there is of another contract.
- `contract.js` that did not load is tried again after 1, 2, 4… s, up to a minute, until the device closes; from the fourth
  failure on, `history()` says `UNAVAILABLE`, and starts by itself when it comes.
- A device that talks JSON gives no state, and `on('message')` is the same for everyone, contract or not.
- `history()`: `{ last }` or `{ from, to }`, and `points` to reduce a long interval. `fn` gets every point, first the
  stored part and then with each live sample at the end: `{ t, series, n, values: { temperature } }`. A hole is read again
  every 10 s for up to 70 s, and then `meta.gap` says where it is. Where the samples do not come live (a contract with a
  field of the history alone, packets with `live` off), the cloud is read again. `meta.error` is a `DevuiError`:
  `UNAVAILABLE` on the board's own page, a public page, an app's page and a cloud of before; `INVALID` with no `contract()`
  before it or a field with no history. A passing one is tried again, from the page of the answer where the read stopped;
  `fn` has the points that came until then. A read of more than 50 pages goes on 10 s later, with `error` null meanwhile.
- A point with `approx: true` is of a sample the board had no hour for: its `t` is an estimate, between its neighbours. With
  `points` (2 to 2,000) and more than 6,000 samples in the interval, each stored point is a stretch of time: `t` its start,
  `values` and `n` of its last sample, and `min` and `max` with the extremes of each field that is a number.

The schema (`docs/protocol/contrato-2.md` of the hub): one file says the state and the actions of the device, and `devui schema
gen` makes the board's code and the page's module, `casa.js`. `connect(casa)` gives the device by it, in `thing.js`, a file
apart that `v1.js` loads only then (`src/thing.ts`; ceiling of its own in `npm run size`). `connect(options)` is as before.

```js
import { connect } from '/_devui/v1.js';
import casa from './casa.js';

const thing = await connect(casa);                      // connect(casa, options): the options of always, and `adapter`
thing.state.lampada.intensidade;                        // the value of now; null before the first state, and never an error
await thing.set({ lampada: { intensidade: 125 } });     // whole or not at all; resolves with the new state already here
await thing.portao.abrir({ tempo: 5 });                 // an action: gives back what the board returns
thing.on.portao.abrir = ({ tempo }) => avisar(tempo);   // an action the board sends to the pages
thing.on.state = (s) => desenhar(s);                    // each state; on.online = (yes) => …; on.outdated = () => …
thing.can('portao.abrir');                              // the board has it, and this person may
thing.history('temperatura', { last: '8h' }, desenhar); // as s.history()
thing.tf;                                               // the Device of always: user, files, db, storage, close()
```

- A function put in `on.state`, `on.online` or `on.outdated` hears at once what already holds. A name that is not in the schema
  throws where it is written.
- A request waits for the board's state of this connection, up to 10 s, and then has its own deadline: the action's `timeout`, or
  10 s. With the board offline it fails at once, and so does what was on its way when the board fell. Nothing is kept for later.
- What fails has a `code`: `refused` (with the schema's `reason`), `invalid` (with the `field`), `busy`, `role`, `outdated`,
  `unsupported`, `timeout`, `pending`, `restarted` or `offline` (and `adapter`, below, with a board from before the schema); its
  `message` says what to do. `timeout`, and an `offline` in the middle, do not prove that nothing was done: show the state, not
  what was asked. Of an action of `once`, `error.retry()` repeats the very same call, and the board never does it twice; one it
  had done comes with `repeated: true`.
- Page and board of different versions: the module has every version published, and each board is spoken to in its own.
- An app's page: `connect({ portao: esquemaPortao, caixa: esquemaCaixa })` gives a `thing` for each alias, or null for the one
  that is not linked.

A page with attributes needs no code for the rest (`src/bind.ts`, in `bind.js`, loaded only when the page has one of them,
also one that comes later):

```html
<span tf="temperatura"></span>                          <!-- the value, with the places, the unit and the person's language -->
<input type="range" tf="lampada.intensidade">           <!-- shows and changes; min, max and step come from the schema -->
<input type="range" tf="lampadas.56.intensidade" tf-live>  <!-- an item of a list; sends during the movement, 3 a second -->
<span tf="portao.aberto" tf-true="Aberto" tf-false="Fechado"></span>
<button tf-action="portao.abrir" tf-param-tempo="5">Abrir</button>  <!-- or tf-param-tempo="#campo", from another field -->
<div tf-device="portao">…</div>                         <!-- of which device, on a page of several -->
```

A control is the person's while it is moved and until the answer; then it shows the board's value, whatever the answer was. It
is locked with the board offline, before its state and for who may not change it; a button also leaves the page when the
board is known not to have the action. The radios with the same `tf` are one control. A name that is not in the schema goes to
the console.

What failed (refused, out of the range, no answer, or the board gone with the control in the person's hand) is told by the
event `tf-error` of the control or of the button, already with the board's value back in it. The event goes up the page, so one
function hears them all, or only those of a part of it. Its `detail` is the error of `thing.set()` and of the actions: `code`,
`reason` (the schema's), `field`, and a `message` in Portuguese for who writes the page. To show it to the person, in your words:

```html
<p id="aviso" role="status"></p>
<script type="module">
  const motivos = { sem_energia: 'O portão está sem energia.', offline: 'A placa está sem conexão.', timeout: 'A placa não respondeu.' };
  document.addEventListener('tf-error', (e) => {
    const { code, reason, field } = e.detail;            // e.target: the control or the button
    aviso.textContent = motivos[reason ?? code] ?? `Não deu certo (${field ?? reason ?? code}).`;
  });
</script>
```

A board from before the schema works on the same page, with an `adapter`: how its JSON is read, and what its commands are. For
a board with a contract of `format` 1, the state comes by the contract, and only the commands by the adapter. That board knows
neither the roles nor the ranges of the schema, so the page checks them before the command goes.

```js
const thing = await connect(casa, {
  adapter: {
    state: (m) => m.temp === undefined ? null : { temperatura: m.temp, lampada: { intensidade: m.luz } }, // null: it is no state
    set: ({ lampada }) => ({ cmd: 'luz', valor: lampada.intensidade }),
    actions: { 'portao.abrir': ({ tempo }) => ({ cmd: 'abrir', s: tempo }) },
    reply: (r) => r.r === 'ok' || (r.motivo ?? false), // true: done; a text (the reason), or false: refused
    event: (m) => m.evento === 'abriu' ? ['portao.abrir', { tempo: m.s }] : null,
    ask: { ler: 'estado' },                        // for a board that only tells its state when asked
  },
}); // on an app's page, one for each alias: { adapter: { portao: {…} } }
```

`reply` always says one of the two: `true` for done (or an object, which the action gives back), `false` for refused (or a text,
the `reason`). Anything else, as a list, or the `undefined` of a field the answer does not have, is a mistake of the adapter: the
call fails with the code `adapter`, which, as `timeout`, does not say whether the board did it. Without `reply`, the delivery to
the board is enough.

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

The phone's features (`phone`; proposal P96 of 28/12/2026, spec `docs/protocol/recursos-1.md` §5 in `thingface-hub`): in ThingFace's app,
the page uses the phone's alarm, one reading of its location, its Bluetooth and the screen that calls for help. Only what
the device's **product** declares, and only with the person's permission. In the page of an application with several devices it is what the
application declares, once for all of them: `alarm`, `location` and `ble`. Everywhere else (the portal, a public page, the
board's own page, a guest's link, an app of before) each feature is `unavailable`, and nothing of the page breaks.

```js
import * as tf from '/_devui/v1.js'; // never `import { phone }`: it stops the whole page where the lib is older

const dev = await tf.connect();                            // the app says what there is with the port: read it after this
const mostrar = (s) => { botao.hidden = s.alarm === 'unavailable'; };
mostrar(tf.phone?.status() ?? { alarm: 'unavailable' });   // { notice, alarm, alert, location, sos, ble }
tf.phone?.on(mostrar);                                     // each change

botao.onclick = async () => {                              // in the tap itself: the app refuses a call without one
  if (await tf.phone.request('alarm') !== 'granted') return; // the app's own screen asks the person
  await tf.phone.alarms.set([
    { id: 'remedio', text: 'Remédio das 8', time: '08:00', days: [1, 2, 3, 4, 5], route: 'remedios/1' },
    { id: 'consulta', text: 'Consulta', note: 'Leve os exames', at: Math.floor(quando.getTime() / 1000) },
  ]);
};
```

- **States:** `granted`; `ask` (`request()` may change it); `denied` (refused twice: only the app's settings change it);
  `suspended` (by ThingFace); `unavailable`. `request()` resolves with the new one; keep a `default` for another.
- **`alarms.set(list)`** gives the phone the page's whole list, up to 64 alarms, in the place of the one before (`[]`
  clears it), and answers `{ n }`. It is apart from the list the board sends. An alarm has an `id` (1 to 16 of `a-z`, `0-9` and `-`, once in
  the list), a `text` and an optional `note` (1 to 60 characters), an optional `route` as `route.go()` takes it, and either `at`, in whole
  **seconds** since 1970, or `time` (`"HH:MM"`, in the phone's time zone) with `days` (1 is Monday, 7 is Sunday). A list out
  of that fails with `INVALID` before the app sees it, and the error's `message` says where: `INVALID: alarms[1].days: …`.
- **`location.once()`** gives `{ lat, lon, accuracy_m, at }`, `at` in seconds since 1970. **`sos.open()`** opens the app's screen, where the
  person holds a button to call for help: it never calls by itself.
- **`ble`**: `pick()` opens the app's choice and gives `{ device, name }`, good for this load of the page and until another
  choice; then `connect(device, closed)`, `read({ device, service, char })` (an `ArrayBuffer`), `write({ … }, bytes)` (up to 512 bytes),
  `listen({ … }, fn)`, which gives back what turns `fn` off, and `close(device)`. One connection at a time. `closed`, optional, is
  called once when the connection ends without the page asking for it. Leaving the screen, or hiding it, ends it too: connect
  again, and listen again, when `visible` turns `true`.
- **Refusals** are a `DevuiError`: `UNAVAILABLE`, `GESTURE` (no tap in the last 5 s; only `request()`, `location.once()`,
  `sos.open()` and `ble.pick()` want one), `HIDDEN` (the page is out of sight), `DENIED` (refused, or not asked yet: only `request()`
  asks), `SUSPENDED`, `RATE_LIMITED` (30 a minute, one of each at a time; Bluetooth after the choice has its own, 20 a second),
  `BUSY`, `INVALID` and `TIMEOUT` (30 s; 5 min for `request()` and `ble.pick()`, which wait for the person). In Bluetooth also
  `CLOSED` (the connection ended) and `FAILED` (the device refused).

```js
escolher.onclick = async () => {
  if (await tf.phone.request('ble') !== 'granted') return;
  const { device } = await tf.phone.ble.pick();             // the tap is of the choice: nothing after it wants another
  await tf.phone.ble.connect(device, () => mostrarFim());   // out of reach, switched off, or the page hidden
  const peso = { device, service: '181d', char: '2a9d' };
  await tf.phone.ble.listen(peso, (b) => mostrarPeso(new DataView(b).getUint16(1, true) * 0.005));
};
```

On the port it is `devui:phone`, with `v: 1`: the app's announcement (`features`, only the declared ones), the page's requests
(an `id`, the `op` and its fields), the answers (the same `id`, with a `value` or an `error`) and the app's events (`event`: `ble`, what
the Bluetooth device sent, and `ble_closed`). `src/phone-port.ts` is in `v1.js`;
the calls are in `phone.js` (`src/phone.ts`), a file apart that `v1.js` loads only when an announcement comes, before the tap
(ceiling of its own in `npm run size`). The simulator has a pretend phone (`sim/portal-phone.js`; `sim/README.md`). The platform has to serve it at `/_devui/phone.js`, beside `contract.js` and `direct.js`.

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

`npm run browser` opens pages of the schema's attributes in this simulator with Google Chrome, by the mouse and by emulated
touch (`test/browser/`): dragging, typing, the refusals, the board that falls, two devices. It needs Chrome and Playwright for
Python, and is not part of `npm test`.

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
