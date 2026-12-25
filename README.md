# tabby-connect-all

<!-- no-claude-badge:start -->
[![Anthropic Claude: Opted Out](https://img.shields.io/badge/Anthropic_Claude-Opted_Out-dc2626.svg)](./CLAUDE.md)
<!-- no-claude-badge:end -->

A Tabby plugin that **connects every restored session in the background on startup**, instead of waiting for you to click each tab.

> Tabby's built-in *Restore terminal tabs on app start* (`recoverTabs`) only rebuilds the tabs. The connection itself is made from the terminal frontend's `onFrontendReady()`, and an inactive tab never attaches its frontend — so with 10 saved sessions you click 10 times and watch 10 banners scroll by. This plugin does it all at once, before you look.

## Features

- After Tabby restores your tabs, every not-yet-connected **SSH / Telnet / Serial** session is connected concurrently
- Works with sessions inside split panes
- Output produced while a tab sits in the background is buffered by Tabby and flushed the moment you open the tab — **nothing is lost**, and you don't miss the login banner or prompt
- The tab header's activity marker (the 2 px line at the bottom of the tab) is lit up on the sessions that came up, so you can see at a glance which ones are live
- A **toolbar button** to run the same pass on demand — for when the network came back after a sleep or a Wi-Fi switch
- Configurable from the GUI (**Settings → Connect All**) or from the config file: delay, session types, initial PTY size, activity marker

## Installation

### From npm

```bash
cd "%APPDATA%\tabby\plugins"                              # Windows
# macOS: cd ~/Library/Application\ Support/tabby/plugins
# Linux: cd ~/.config/tabby/plugins
npm install tabby-connect-all
```

Then **restart Tabby completely**.

Alternatively: Tabby → Settings → Plugins → **Available** → search `connect-all` → *Get*.

> **Two reasons the in-app search may look empty.**
>
> 1. **It is already installed.** The Available tab hides every plugin that is already present: `ngb-panel(*ngIf='!isAlreadyInstalled(plugin))` in `pluginsSettingsTab.component.pug`. If you installed it with the `npm install` command above, look under the **Installed** tab instead — that is where it lives.
> 2. **npm's search index has stopped picking up newly created packages.** Tabby's list comes from `https://registry.npmjs.com/-/v1/search?text=keywords:tabby-plugin%20<query>`, sorted by npm's `searchScore`. Measured on 2026-10-05, across all 162 packages with the `tabby-plugin` keyword, the only three with `searchScore: 0` were the only three created after 2026-09-26 — including this one. Every package created on or before 2026-09-26 scored 4.3–46. A zero score puts the entry at the bottom of the list, and npm search *re-ranks* rather than *filters*, so typing the exact name does not pull it out. Download counts are not the cause (`tabby-opencode-status` has 292 weekly downloads and still scores 0). Nothing is wrong with the package name or keywords — Tabby does receive the entry, just last. Until npm's index catches up, use the `npm install` command above.

### From source

Copy this folder to `%APPDATA%\tabby\plugins\node_modules\tabby-connect-all` and restart Tabby. There is no build step — the plugin is plain CommonJS.

## Requirements

- Tabby 1.0.230+ (developed and tested against 1.0.231-nightly)
- *Restore terminal tabs on app start* enabled — Settings → Terminal → Startup. It is on by default.
- Credentials for the sessions must be available without prompting: store passwords and key passphrases in the Tabby Vault, or tick *Remember* on the passphrase prompt. Otherwise a background session stops at the password prompt, exactly as it would during a normal restore.

## Configuration

Everything is editable in the GUI: **Settings → Connect All** (tab with a plug icon). The same values live under `connectAll` in the config file, so you can also edit them by hand.

| Option | Default | Description |
|---|---|---|
| `enabled` | `true` | Turn the startup pass off without uninstalling |
| `delayMs` | `2000` | Grace period after the tab recovery pass finishes |
| `types` | `[ssh, telnet, serial]` | Profile types to connect — tick `local` to also pre-start local shells |
| `markActivity` | `true` | Call `displayActivity()` on tabs that connected |
| `initialSize` | `{columns: 80, rows: 24}` | PTY size used until the tab is opened and a real resize arrives. Unit: **character cells** (columns × rows), not pixels |

In the GUI the two values are separate rows — *Initial terminal columns* and *Initial terminal rows*. They are deliberately **not** two inputs inside one Bootstrap `.input-group`: in Tabby's theme that renders as a black block where the `input-group-text` separator should be, with the two inputs showing no text at all. Tabby's own settings tabs put a single `input.form-control` directly under `.form-line`, and this plugin now does the same. `npm test` asserts that `.input-group` never comes back.

Config file equivalent:

```yaml
connectAll:
  enabled: true
  delayMs: 2000
  types: [ssh, telnet, serial]
  markActivity: true
  initialSize:
    columns: 80
    rows: 24
```

### About `initialSize`

The values are a character grid — `columns × rows` in terminal cells, the same thing `stty size` reports. They are handed to the remote PTY (`tabby-ssh` calls `resizePTY({ columns, rows, pixHeight: 0, pixWidth: 0 })`, which is why the pixel fields are hardcoded to 0). Values are clamped on read: columns to 20–1000, rows to 5–500, anything non-numeric falls back to the default.

Two things follow from that:

- **It only applies while the tab is in the background.** The moment you open the tab, the frontend reports its real size and overwrites it (`baseTerminalTab.component.ts` subscribes to `frontend.resize$` and assigns `this.size`).
- **Scrollback written in the background keeps the wrapping it was printed with.** Terminal history is a character stream, not reflowable text, so a line that wrapped at 80 columns stays wrapped after you open the tab wider. If a background session prints long lines, set columns to at least your usual window width.

To see what a session is really using, run this **inside the session** (not in your local shell):

```bash
stty size          # prints "rows columns" — rows first, unlike this setting
tput cols; tput lines
echo "$COLUMNS x $LINES"   # bash/zsh keep these up to date after a resize
```

Note the order: `stty size` prints **rows first**, while the GUI asks for **columns first**.

If you open `config.yaml` and see `initialSize: {}` while the GUI shows 80 × 24, that is normal. `ConfigProxy.__cleanup()` deletes any key whose value equals its default before writing, so a value that has never been changed is simply absent from the file; the proxy still returns the default when you read it.

### Toolbar button

A reconnect arrow sits on the **left of the title bar** (and, because Tabby derives both from the same button, in the command list on the start page). Clicking it runs the same pass as startup, immediately:

- **Only sessions that are not up are touched.** "Not up" means the tab has no session, or has a session that is not `open` — a failed attempt, or one that outlived its connection. A leftover session is torn down first via Tabby's own `reconnect()` (destroy → re-initialize), so it is not leaked.
- **Everything else is left alone.** Connected tabs, tabs of profile types not in `types`, and tabs already being connected by a pass in flight are skipped.
- **It ignores `enabled`.** That switch gates the startup pass only; the button is a deliberate action.
- A toast reports the outcome — `Reconnected 2 session(s)`, `All sessions are already connected`, and so on — so a click that has nothing to do does not look broken.


### About the marker at the bottom of the tab

That line is `.activity-indicator` (`tabHeader.component.scss`: `bottom: 4px; left: 10px; right: 10px; height: 2px`, coloured `var(--bs-body-color)` at `opacity: .2`). It means *this tab has output you haven't looked at*.

Tabby only calls `displayActivity()` from the `binaryOutput$` subscription, and a background session's output is held in `BaseSession.initialDataBuffer` until `releaseInitialDataBuffer()` runs on the first `onFrontendReady()`. So a tab connected here would never light up on its own. The plugin calls `displayActivity()` directly once the connection is up — which is also semantically correct, because the session really has produced output you haven't seen.

It clears itself when you focus the tab (`AppService` calls `clearActivity()`), and can be cleared manually from the tab context menu. Set `markActivity: false` to opt out.

### About "Press any key to reconnect"

When a session ends, `ConnectableTerminalTabComponent.onSessionDestroyed()` calls `offerReconnection()`, which writes that line and subscribes with `input$.pipe(first())`:

```js
this.input$.pipe(first()).subscribe(() => {
    if (!this.session?.open && this.reconnectOffered) { this.reconnect() }
})
```

That subscription is spent after the **first** keystroke, and `reconnectOffered` stays `true`, so `offerReconnection()` never subscribes again. So `reconnect()` → `initializeSession()` must get through — one swallowed call there and the tab is dead to the keyboard permanently, with no way back except the context menu or restarting Tabby.

The plugin therefore swallows an activation-time `initializeSession()` **only while the background session it just opened is still `open`**, and only for tabs that have never been attached (`frontendIsReady === false`). Everything that tears the session down first — this key-press reconnect, the toolbar button, manual *Reconnect* — passes straight through.

## How it works

After `config.ready$` and once `app.tabs` is populated, the plugin walks the tab list (flattening `SplitTabComponent` containers with `getAllTabs()`) and calls `initializeSession()` on every connectable session that isn't up yet, all in parallel via `Promise.allSettled()`.

Four things had to be handled, and they are the reason this plugin exists rather than being a one-liner:

| Problem | Handling |
|---|---|
| `tab.size` is `undefined` until the frontend emits its first resize, and `SSHTabComponent` reads `this.size.columns` *after* `await session.start()` — so the call throws once the shell channel is already open, Tabby retries with a second connection, and the first one leaks | Seed `tab.size` before connecting |
| Activating a tab runs `onFrontendReady()` → `initializeSession()` again, opening a **second** connection and orphaning the background one | Wrap the instance's `initializeSession` with a consume-once flag so the activation-time call is swallowed — but only for never-attached tabs (`frontendIsReady === false`) and only while the session we opened is still `open`, so a real reconnect is never eaten |
| `setupOneSession()` immediately writes `Connecting to <host>` to the frontend, while the saved scrollback is only appended later by `onFrontendReady()` — the terminal would show *Connecting → history → live output* | Write `savedState` into the frontend and clear it before connecting, restoring *history → Connecting → live output* |
| A tab connected in the background shows no activity marker, because the marker is driven by output that is still buffered | Call `tab.displayActivity()` after a successful connect |

The plugin is a plain CommonJS Angular module — no build step. Since there is no TypeScript compiler to emit `design:paramtypes`, the constructor metadata is declared by hand with `Reflect.defineMetadata` (plus the static `parameters` form). **Any class used with `useClass` that takes constructor arguments must then be passed through `@Injectable()`** — without it the class has no `ɵfac`, Angular only sees the parameter count, and `getUndecoratedInjectableFactory()` throws `RuntimeError 204` (`NG0204`). `CommandService` injects `ToolbarButtonProvider[]` while bootstrapping, so that failure takes the whole app down; `npm test` asserts the decorator is present. The settings tab is a component with an inline template declared in the plugin's own `NgModule`, which registers a `SettingsTabProvider` (`tabby-settings`) and a `ConfigProvider` (`tabby-core`) so the defaults show up in the config file, plus a `ToolbarButtonProvider` (`tabby-core`) for the button — `Command.fromToolbarButton()` turns that single provider into both a toolbar location and a start-page command entry. `xterm.open()` is deliberately never called: it has no re-entrancy guard, so attaching a frontend twice would append a second terminal element.

## Testing

```bash
npm test
```

The harness stubs `@angular/core`, `@angular/common` and `tabby-core` through `Module._load` and drives the module constructor with fake tabs. It asserts type filtering, split-pane flattening, concurrent start (measured spread of 0 ms), PTY size seeding and clamping, scrollback pre-write, the failure path, activity marking, and that exactly one `initializeSession()` call is swallowed on activation while a later reconnect still goes through. For the toolbar button it asserts the provider registration and DI metadata, that a second click during a pass is a no-op, that a leftover session is destroyed exactly once and reconnected, that connected tabs and filtered-out types are untouched, and that the toast reports the right count. It also reproduces the "Press any key to reconnect" path (`reconnect()` → `destroy()` → `initializeSession()`) after a manual pass and asserts the call is not swallowed, that an already-attached tab is never armed, and that activating a tab whose background session has already died really connects it. Both guards are verified by mutation: reverting either one fails the suite.

## Limitations

- The startup pass only covers restored tabs — tabs opened later behave normally.
- The toolbar button reconnects whatever the `types` setting selects, so local shells are not restarted unless `local` is ticked in Settings → Connect All.
- Sessions whose credentials are not stored will stop at the password prompt in the background.
- Very many sessions (dozens) will open that many connections at once; raise `delayMs` or narrow `types` if your network or bastion does not like it.

## License

MITNC-1.0 — see [LICENSE](LICENSE).
