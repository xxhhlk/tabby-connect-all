/*
 * tabby-connect-all — connect every restored session in the background on startup.
 *
 * Why this is needed:
 *   tabby-terminal/src/api/baseTerminalTab.component.ts does, right after the tab
 *   is created:
 *
 *       setImmediate(async () => {
 *           if (this.hasFocus) {
 *               await this.frontend?.attach(...)          // -> resize -> onFrontendReady -> initializeSession()
 *           } else {
 *               this.focused$.pipe(first()).subscribe(async () => {
 *                   await this.frontend?.attach(...)      // only when the tab is activated
 *               })
 *           }
 *       })
 *
 *   So a restored tab only connects once it has been activated. There is no
 *   setting for this (and no plugin in the registry does it), hence this plugin.
 *
 * What it does:
 *   After the tab-recovery pass finishes, it walks app.tabs (including tabs inside
 *   split containers) and calls initializeSession() on each not-yet-connected
 *   connectable session, all at once. Output produced while the tab is in the
 *   background is buffered by Tabby itself (BaseSession.initialDataBuffer) and
 *   flushed the moment the tab is activated, so nothing is lost.
 */
'use strict'

const { NgModule, Component, Injectable } = require('@angular/core')
const { CommonModule } = require('@angular/common')
const { FormsModule } = require('@angular/forms')
const tabbyCore = require('tabby-core')
const { AppService, ConfigService, LogService, ConfigProvider, ToolbarButtonProvider } = tabbyCore
const NotificationsService = tabbyCore.NotificationsService
const TabbyCoreModule = tabbyCore.default

// tabby-settings is a builtin plugin, but stay loadable without it: the settings
// tab is a nicety, the connection pass is the point.
let SettingsTabProvider = null
try {
    SettingsTabProvider = require('tabby-settings').SettingsTabProvider
} catch (e) { /* settings UI unavailable */ }

const DEFAULTS = {
    enabled: true,
    delayMs: 2000,
    types: ['ssh', 'telnet', 'serial'],
    initialSize: { columns: 80, rows: 24 },
    markActivity: true,
}

/** Order also drives the order of the checkboxes in the settings tab. */
const SESSION_TYPES = [
    { id: 'ssh', label: 'SSH' },
    { id: 'telnet', label: 'Telnet' },
    { id: 'serial', label: 'Serial' },
    { id: 'local', label: 'Local shells' },
]

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** Terminal sizes are in character cells; a 0 here would break the remote PTY. */
const SIZE_LIMITS = { columns: [20, 1000], rows: [5, 500] }

function readSize (raw) {
    const out = {}
    for (const key of ['columns', 'rows']) {
        const [min, max] = SIZE_LIMITS[key]
        const value = Math.round(Number(raw && raw[key]))
        out[key] = Number.isFinite(value) && value >= min
            ? Math.min(value, max)
            : DEFAULTS.initialSize[key]
    }
    return out
}

function readOptions (config) {
    const raw = (config.store && config.store.connectAll) || {}
    return {
        enabled: raw.enabled !== false,
        delayMs: typeof raw.delayMs === 'number' && raw.delayMs >= 0 ? raw.delayMs : DEFAULTS.delayMs,
        types: Array.isArray(raw.types) && raw.types.length ? raw.types : DEFAULTS.types,
        initialSize: readSize(raw.initialSize),
        markActivity: raw.markActivity !== false,
    }
}

/** app.tabs holds SplitTabComponent containers too — flatten them. */
function collectTabs (app) {
    const out = []
    for (const tab of (app.tabs || [])) {
        let children = null
        if (tab && typeof tab.getAllTabs === 'function') {
            try {
                children = tab.getAllTabs()
            } catch (e) {
                children = null
            }
        }
        if (Array.isArray(children) && children.length) {
            out.push(...children)
        } else {
            out.push(tab)
        }
    }
    return out
}

async function connectTab (tab, options) {
    const profile = tab.profile
    if (!profile || !options.types.includes(profile.type)) {
        return 'skipped'
    }
    // Already being connected by another pass (startup vs. the toolbar button).
    if (tab.__connectAllBusy) {
        return 'busy'
    }
    // An open session is the definition of "connected". A session object that is not
    // open is a leftover: either the attempt failed (SSHTabComponent.initializeSession()
    // swallows the error and returns) or a multiplexed session went away. Those are
    // exactly what the toolbar button is meant to pick up, so do not skip them.
    if (tab.session && tab.session.open) {
        return 'already-connected'
    }
    if (typeof tab.initializeSession !== 'function') {
        return 'skipped'
    }

    tab.__connectAllBusy = true
    try {
        // The PTY size is normally learned from the terminal frontend. A background
        // tab has no attached frontend yet, so `this.size` is still undefined and
        // SSHTabComponent would blow up on `this.size.columns` *after* opening the
        // shell channel — then retry with a second connection. Seed it instead.
        if (!tab.size) {
            tab.size = { columns: options.initialSize.columns, rows: options.initialSize.rows }
        }

        // Flush the saved scrollback now. Tabby would otherwise append it in
        // onFrontendReady() — i.e. *after* the "Connecting to <host>" line this call
        // prints and after the live output, which reverses the order you see when
        // connecting from an active tab. Writing it up front keeps the stock order:
        // history -> Connecting -> live output.
        if (tab.savedState && tab.frontend) {
            try {
                tab.frontend.write(tab.savedState)
                tab.savedState = null
            } catch (e) { /* keep the state if the frontend refuses it */ }
        }

        // Consume exactly one initializeSession() call — the one Tabby makes when the
        // tab is first activated. Without this, activating the tab would open a second
        // connection and orphan the one created here.
        //
        // The swallow is conditional on the session we just opened still being the live
        // one. Anything that tears the session down first — AppService's reconnect(),
        // including the one behind "Press any key to reconnect" — must pass through
        // untouched. Swallowing that one is unrecoverable: ConnectableTerminalTabComponent
        // .offerReconnection() subscribes with input$.pipe(first()) and calls reconnect(),
        // whose initializeSession() call would be eaten here; the input$ listener is
        // already spent and reconnectOffered stays true, so offerReconnection() never
        // re-arms it either. The tab is then dead to the keyboard for good.
        //
        // Installed once per tab and kept on `__connectAllOriginal`: a second pass (the
        // toolbar button) must call the real method, not stack another wrapper, and must
        // not be swallowed by the arming flag.
        if (!tab.__connectAllOriginal) {
            const original = tab.initializeSession
            tab.__connectAllOriginal = original
            tab.initializeSession = async function () {
                const armed = this.__connectAllArmed
                this.__connectAllArmed = false
                if (armed && this.session && this.session.open) {
                    return
                }
                return original.call(this)
            }
        }

        if (tab.session) {
            // Not open (checked above), so tear it down before opening a new one or the
            // old connection leaks. Tabby's own reconnect() does destroy + re-initialize.
            // Disarm first: reconnect() goes through initializeSession(), and the arming
            // flag would otherwise swallow it and silently do nothing.
            const wasArmed = !!tab.__connectAllArmed
            tab.__connectAllArmed = false
            try {
                if (typeof tab.reconnect === 'function') {
                    await tab.reconnect()
                } else {
                    try {
                        tab.session.destroy()
                    } catch (e) { /* already gone */ }
                    tab.session = null
                    await tab.__connectAllOriginal.call(tab)
                }
            } finally {
                // Re-arm only if this tab had never been activated and the retry actually
                // came up, so its eventual activation cannot open a second connection.
                tab.__connectAllArmed = wasArmed && !tab.frontendIsReady &&
                    !!(tab.session && tab.session.open)
            }
        } else {
            await tab.__connectAllOriginal.call(tab)
        }

        if (tab.session && tab.session.open) {
            // Arm only while the tab has never been attached. frontendIsReady is set by
            // onFrontendReady(), which is the very callback the wrapper exists to swallow,
            // so it is still false at that moment and true from then on. A tab the user
            // has already looked at will never run onFrontendReady() again — arming it
            // would only leave a loaded gun pointed at the next legitimate reconnect.
            tab.__connectAllArmed = !tab.frontendIsReady

            // Light up the tab header's activity marker (the 2px line at the bottom of
            // the tab, .activity-indicator in tabHeader.component.scss).
            //
            // Tabby only ever calls displayActivity() from binaryOutput$, and a
            // background session's output is held in BaseSession.initialDataBuffer
            // until releaseInitialDataBuffer() runs on the first onFrontendReady() —
            // so a tab connected here would otherwise stay unmarked until the user
            // happens to click it. Marking it is also semantically right: the session
            // *has* produced output (banner, prompt) that the user has not looked at.
            // It clears on its own when the tab gets focused (AppService calls
            // clearActivity()), or via the tab context menu.
            if (options.markActivity && typeof tab.displayActivity === 'function') {
                try {
                    tab.displayActivity()
                } catch (e) { /* marker is cosmetic */ }
            }
            return 'connected'
        }
        return 'failed'
    } finally {
        tab.__connectAllBusy = false
    }
}

/**
 * One pass over every restorable tab, all at once. Shared by the startup pass and the
 * toolbar button so both behave identically.
 */
async function runPass (app, options, logger) {
    const targets = collectTabs(app)
        .filter(tab => tab && tab.profile && options.types.includes(tab.profile.type))
    if (!targets.length) {
        return { total: 0, counts: {} }
    }

    const started = Date.now()
    const results = await Promise.allSettled(targets.map(tab => connectTab(tab, options)))

    const counts = {}
    for (const result of results) {
        const key = result.status === 'fulfilled' ? result.value : 'error'
        counts[key] = (counts[key] || 0) + 1
    }
    logger.info(
        `connected ${counts['connected'] || 0}/${targets.length} session(s) ` +
        `in ${Date.now() - started}ms`,
        counts,
    )
    return { total: targets.length, counts }
}

/**
 * Registers the defaults so `connectAll` shows up in the config file and is always
 * populated for the settings tab. Structural merge semantics mean a user's own
 * values always win over these.
 */
class ConnectAllConfigProvider extends ConfigProvider {
    constructor () {
        super()
        this.defaults = {
            connectAll: {
                enabled: DEFAULTS.enabled,
                delayMs: DEFAULTS.delayMs,
                types: DEFAULTS.types.slice(),
                markActivity: DEFAULTS.markActivity,
                initialSize: { ...DEFAULTS.initialSize },
            },
        }
        this.platformDefaults = {}
    }
}

/** Settings → Connect All */
class ConnectAllSettingsTabComponent {
    constructor (config) {
        this.config = config
        this.sessionTypes = SESSION_TYPES
    }

    get options () {
        return this.config.store.connectAll
    }

    save () {
        this.config.save()
    }

    hasType (id) {
        return this.options.types.includes(id)
    }

    toggleType (id, enabled) {
        const next = new Set(this.options.types)
        if (enabled) {
            next.add(id)
        } else {
            next.delete(id)
        }
        // keep SESSION_TYPES order so the stored array is stable
        this.options.types = SESSION_TYPES.map(t => t.id).filter(x => next.has(x))
        this.save()
    }

    reset () {
        this.options.enabled = DEFAULTS.enabled
        this.options.delayMs = DEFAULTS.delayMs
        this.options.types = DEFAULTS.types.slice()
        this.options.markActivity = DEFAULTS.markActivity
        this.options.initialSize = { ...DEFAULTS.initialSize }
        this.save()
    }
}

const SETTINGS_PARAMTYPES = [ConfigService]
try {
    if (typeof Reflect !== 'undefined' && typeof Reflect.defineMetadata === 'function') {
        Reflect.defineMetadata('design:paramtypes', SETTINGS_PARAMTYPES, ConnectAllSettingsTabComponent)
    }
} catch (e) { /* metadata is best-effort */ }
ConnectAllSettingsTabComponent.parameters = SETTINGS_PARAMTYPES

Component({
    selector: 'connect-all-settings-tab',
    styles: ['.session-types { display: flex; flex-wrap: wrap; gap: 4px 16px; }'],
    template: `
        <h3 class="mb-3">Connect All</h3>

        <div class="form-line">
            <div class="header">
                <div class="title">Connect all sessions on startup</div>
                <div class="description">
                    After Tabby restores your tabs, connect every session in the background instead of
                    waiting for each tab to be activated.
                </div>
            </div>
            <toggle [(ngModel)]="options.enabled" (ngModelChange)="save()"></toggle>
        </div>

        <div class="form-line">
            <div class="header">
                <div class="title">Delay</div>
                <div class="description">
                    Milliseconds to wait after the tabs are restored before connecting. Raise it if you
                    have many sessions behind a slow bastion.
                </div>
            </div>
            <input type="number" class="form-control" min="0" step="250"
                   [(ngModel)]="options.delayMs" (ngModelChange)="save()">
        </div>

        <div class="form-line">
            <div class="header">
                <div class="title">Session types</div>
                <div class="description">Which kinds of restored sessions to connect in the background.</div>
            </div>
            <div class="session-types">
                <div class="form-check" *ngFor="let type of sessionTypes">
                    <input class="form-check-input" type="checkbox"
                           [id]="'connect-all-' + type.id"
                           [checked]="hasType(type.id)"
                           (change)="toggleType(type.id, $event.target.checked)">
                    <label class="form-check-label" [for]="'connect-all-' + type.id">{{type.label}}</label>
                </div>
            </div>
        </div>

        <div class="form-line">
            <div class="header">
                <div class="title">Mark connected tabs</div>
                <div class="description">
                    Light up the activity marker — the line at the bottom of the tab — on the sessions
                    that came up.
                </div>
            </div>
            <toggle [(ngModel)]="options.markActivity" (ngModelChange)="save()"></toggle>
        </div>

        <div class="form-line">
            <div class="header">
                <div class="title">Initial terminal columns</div>
                <div class="description">
                    PTY width in character cells — a character grid, not pixels. Used until you
                    open the tab and a real resize arrives.
                </div>
            </div>
            <input type="number" class="form-control" min="20" max="1000"
                   [(ngModel)]="options.initialSize.columns" (ngModelChange)="save()">
        </div>

        <div class="form-line">
            <div class="header">
                <div class="title">Initial terminal rows</div>
                <div class="description">
                    PTY height in character cells. To see what a session is really using, run
                    <code>stty size</code> in it — it prints <b>rows first</b>.
                </div>
            </div>
            <input type="number" class="form-control" min="5" max="500"
                   [(ngModel)]="options.initialSize.rows" (ngModelChange)="save()">
        </div>

        <div class="form-line">
            <div class="header">
                <div class="description">
                    The same values can be edited by hand under <code>connectAll</code> in the config file.
                </div>
            </div>
            <button class="btn btn-secondary" (click)="reset()">Reset to defaults</button>
        </div>
    `,
})(ConnectAllSettingsTabComponent)

class ConnectAllSettingsTabProvider extends SettingsTabProvider {
    constructor () {
        super()
        this.id = 'connect-all'
        this.icon = 'plug'
        this.title = 'Connect All'
    }

    getComponentType () {
        return ConnectAllSettingsTabComponent
    }
}

// A reconnect arrow. Tabby renders toolbar icons as raw HTML (sanitizeIcon), so an
// inline <svg> with currentColor inherits the theme and needs no asset path.
const RECONNECT_ICON = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"',
    ' fill="none" stroke="currentColor" stroke-width="1.5"',
    ' stroke-linecap="round" stroke-linejoin="round">',
    '<path d="M13.4 8a5.4 5.4 0 1 1-1.58-3.82"/>',
    '<path d="M13.4 2.6v3.2h-3.2"/>',
    '</svg>',
].join('')

/**
 * Toolbar button: bring up every session that is not connected, and touch nothing else.
 *
 * Registered as a multi ToolbarButtonProvider, so Command.fromToolbarButton() turns it
 * into a Command with locations [StartPage, LeftToolbar] — i.e. it appears in the title
 * bar *and* in the command list on the start page.
 */
class ConnectAllToolbarProvider extends ToolbarButtonProvider {
    constructor (app, config, log, notifications) {
        super()
        this.app = app
        this.config = config
        this.log = log
        this.notifications = notifications
        this.running = false
    }

    provide () {
        return [{
            weight: -10, // negative = left side of the toolbar
            title: 'Reconnect all sessions',
            icon: RECONNECT_ICON,
            click: () => this.reconnectAll(),
        }]
    }

    async reconnectAll () {
        // A second click while a pass is in flight would only queue more work on tabs
        // that are already being connected.
        if (this.running) {
            return
        }
        this.running = true

        const logger = this.log.create('connect-all')
        try {
            const { total, counts } = await runPass(this.app, readOptions(this.config), logger)
            const connected = counts['connected'] || 0
            const failed = counts['error'] || 0
            let message
            if (!total) {
                message = 'No sessions to reconnect'
            } else if (connected) {
                message = `Reconnected ${connected} session(s)` + (failed ? `, ${failed} failed` : '')
            } else if (failed) {
                message = `Reconnect failed for ${failed} session(s)`
            } else {
                message = 'All sessions are already connected'
            }
            this.notify(message, failed > 0)
        } catch (error) {
            logger.error('manual pass failed', error)
            this.notify('Reconnect failed', true)
        } finally {
            this.running = false
        }
    }

    notify (message, isError) {
        if (!this.notifications) {
            return
        }
        try {
            if (isError) {
                this.notifications.error(message)
            } else {
                this.notifications.notice(message)
            }
        } catch (e) { /* a toast is cosmetic */ }
    }
}

class ConnectAllModule {
    constructor (app, config, log) {
        const logger = log.create('connect-all')

        config.ready$.toPromise().then(async () => {
            const options = readOptions(config)
            if (!options.enabled) {
                logger.info('disabled by config')
                return
            }

            // AppService recovers the tabs from its own config.ready$ callback;
            // give that pass a chance to land before we look at app.tabs.
            for (let i = 0; i < 40 && !app.tabs.length; i++) {
                await sleep(250)
            }
            await sleep(options.delayMs)

            const { total } = await runPass(app, options, logger)
            if (!total) {
                logger.info('nothing to connect')
            }
        }).catch(error => logger.error('startup pass failed', error))
    }
}

// Angular DI reads constructor metadata; without a TypeScript build we declare it
// by hand. Both shapes are checked by Angular's ReflectionCapabilities.
const PARAMTYPES = [AppService, ConfigService, LogService]
try {
    if (typeof Reflect !== 'undefined' && typeof Reflect.defineMetadata === 'function') {
        Reflect.defineMetadata('design:paramtypes', PARAMTYPES, ConnectAllModule)
    }
} catch (e) { /* metadata is best-effort */ }
ConnectAllModule.parameters = PARAMTYPES

// Same story for the toolbar provider. NotificationsService is optional so the plugin
// keeps loading on a Tabby build that moved or dropped it.
const TOOLBAR_PARAMTYPES = [AppService, ConfigService, LogService]
if (NotificationsService) {
    TOOLBAR_PARAMTYPES.push(NotificationsService)
}
try {
    if (typeof Reflect !== 'undefined' && typeof Reflect.defineMetadata === 'function') {
        Reflect.defineMetadata('design:paramtypes', TOOLBAR_PARAMTYPES, ConnectAllToolbarProvider)
    }
} catch (e) { /* metadata is best-effort */ }
ConnectAllToolbarProvider.parameters = TOOLBAR_PARAMTYPES

// A bare class used with `useClass` gets no factory: Angular falls back to
// getUndecoratedInjectableFactory(), which only looks at the constructor's parameter
// count and throws RuntimeError 204 ("Can't resolve all parameters") when it is not
// zero. @Injectable() compiles a ɵfac from the design:paramtypes set above, so it has
// to be applied *after* that call. CommandService injects ToolbarButtonProvider[] while
// bootstrapping, so without this the whole app fails to start.
Injectable()(ConnectAllToolbarProvider)

const imports = [CommonModule, FormsModule]
if (TabbyCoreModule) {
    // brings in <toggle>, the translate pipe and the CDK drop directives that
    // Tabby's own settings tabs use
    imports.push(TabbyCoreModule)
}

const providers = [
    { provide: ConfigProvider, useClass: ConnectAllConfigProvider, multi: true },
]
if (SettingsTabProvider) {
    providers.push({ provide: SettingsTabProvider, useClass: ConnectAllSettingsTabProvider, multi: true })
}
if (ToolbarButtonProvider) {
    providers.push({ provide: ToolbarButtonProvider, useClass: ConnectAllToolbarProvider, multi: true })
}

NgModule({
    imports,
    declarations: [ConnectAllSettingsTabComponent],
    providers,
})(ConnectAllModule)

module.exports = ConnectAllModule
module.exports.default = ConnectAllModule
module.exports.ConnectAllModule = ConnectAllModule
module.exports.ConnectAllSettingsTabComponent = ConnectAllSettingsTabComponent
module.exports.ConnectAllToolbarProvider = ConnectAllToolbarProvider
