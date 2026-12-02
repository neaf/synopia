# WKWebView and AppKit

How the Swift shell hosts the page, and what WebKit and AppKit do that the page must work around. The shell is one window with one `WKWebView` loading `http://127.0.0.1:<port>/?token=…` from the daemon ([Daemon files](Daemon%20files.md)). The page also runs in Chrome for checks ([Page checks](Page%20checks.md)). Sources: code, and a probe window on macOS 26 recorded in `.ai-notes/app/README.md` at tag `rearch-base` (Title bar).

## Title bar

- The window uses `.fullSizeContentView` with a transparent, hidden title (the title stays for Mission Control and the Window menu). The traffic lights sit over the sidebar. The shell sets no title-bar colour: the strip shows the page's slate frame and grain through it (restyle, 2026-12-02).
- On macOS 26 the title bar is 32 pt (frame height minus `contentLayoutRect.height`), with or without `.fullSizeContentView`. The traffic lights sit 9 to 23 pt down and 9 to 69 pt across.
- The shell measures the height at launch and passes it to the page as `--titlebar`; until then it uses 28 pt. In Chrome `--titlebar` is 0.
- A page overlay that covers the window (fixed, top 0) must start at `top: var(--titlebar)`, or its top part sits under the drag strip and can't be clicked.
- The page gets `html.in-app`, `html.fullscreen` and `--titlebar` from a `WKUserScript` at document start, re-applied on change.
- Code: `TitleBar.swift` `WindowFrame` (11-20), `AppDelegate.swift` `applicationDidFinishLaunching`, `WebView.swift` `syncChrome`.

### Quirk: the sidebar width lives in two places

- Symptom: the drag strip and the sidebar disagree after a CSS change.
- Cause: the strip over the sidebar is native; its width can't be read from the page.
- Workaround: 270 px in `app.css` (`.app` `grid-template-columns` first track) and `WindowFrame.sidebarWidth` (`TitleBar.swift`), kept equal by hand.

### Double-click on the strip

`DragStrip` follows System Settings, "Double-click a window's title bar to": `AppleActionOnDoubleClick` in the global domain (`Minimize`, `None`, `Maximize` or `Fill`, which zoom; unset zooms). When it is unset, the older `AppleMiniaturizeOnDoubleClick` true means minimize. Code: `TitleBar.swift` `doubleClick` (81-93).

## Window tabbing takes ⌘⇧[

- Symptom: ⌘⇧[ shows the previous window tab instead of switching sessions.
- Cause: AppKit's automatic window tabbing adds "Show Previous Tab" (⌘⇧[) and "Show Next Tab" to the Window menu.
- Workaround: `NSWindow.allowsAutomaticWindowTabbing = false` before the menus are built.
- Code: `AppDelegate.swift` `applicationDidFinishLaunching`.

## 24-hour clock

- Symptom: times show 12-hour although macOS is set to 24-hour.
- Cause: the web view's locale does not see the macOS 24-hour setting (System Settings, Date & Time).
- Workaround: the shell reads `DateFormatter.dateFormat(fromTemplate: "j", options: 0, locale: .current)` (`H` or `k` means 24-hour) and injects `window.SYNOPIA_CLOCK24`; the page formats every time with it.
- Code: `WebView.swift` `syncChrome`; `format.js` `hhmm`.

## Links and navigation

- Symptom: a `target="_blank"` link or a `file://` link does nothing.
- Cause: WKWebView opens no new windows without a UI delegate, and has no file access.
- Workaround: the page intercepts every link and file click and sends `open` to the daemon (`/usr/bin/open`, see [macOS](macOS.md#opening-files-usrbinopen)). The shell allows only navigation to the backend origin and `about:blank`; any other main-frame navigation is cancelled and, for http and https, opened with `NSWorkspace`. `createWebViewWith` does the same and returns nil.
- Code: `transcript.js` (the document click handler at its end); `WebView.swift` `decidePolicyFor`, `createWebViewWith`.

## JavaScript panels

WKWebView shows no `alert()` or `confirm()` itself: without a `WKUIDelegate` `runJavaScriptConfirmPanelWithMessage` implementation, `confirm()` returns false at once. The page uses no `alert()` or `confirm()`: closing asks in the message box, so the shell implements no panel delegate. Code: `WebView.swift` `WKUIDelegate` (createWebViewWith only).

## Snapshots without permission

`WKWebView.takeSnapshot` needs no Screen Recording permission. The debug hook `SYNOPIA_SNAPSHOT=/path.png` writes the first load 1.5 s after it finishes; it captures web content only, not the title bar. Code: `WebView.swift` `didFinish`. Page checks do not use it: they never launch the app.

## Rendering quirks

### Quirk: a rebuilt element restarts its animation

- Symptom: running marks jump back to phase 0 every few seconds.
- Cause: an `innerHTML` render makes new elements, and a new element's CSS animation starts at 0.
- Workaround: pin every mark animation (inside `.ind`) to the document timeline's origin, `CSSAnimation.startTime = 0`, from a document-wide `MutationObserver` (once per frame, and only when a mutation added a mark, 2026-11-30) and an `animationstart` listener. Layout tweens keep their own timing.
- Code: `marks.js` `syncMarks`, `addsMark`.
- Related: `getAnimations()` on a detached node is empty, so a tween is cancelled after reinserting the node; `currentTime` on a new animation waits a frame, `startTime` doesn't. Code: `tween.js` `lineTweens`.

### Quirk: marks move as boxes

- Symptom: the web view (WebContent) used 10 % of a core in a 2 s sample and 17 % on average since launch (2026-11-30, the resource plan), with only marks moving.
- Cause: every running mark turned a shape inside its `<svg>` (a `<circle>` or `<g>` with `animation: spin`, a `<line>` with `bounce`). WebKit runs a transform animation on the compositor only for an element with a layer of its own, a CSS box; a shape inside an `<svg>` has none, so each frame restyles and repaints the mark on the main thread, for every mark in the sidebar, the panel and the log, 60 times a second. `unverified` in the app's WKWebView: the scripted check that would show it needs a window on screen and was not run. chrome-headless-shell composites both kinds (1.2 style recalcs a second either way), so a page check can't measure it.
- Workaround: the moving part of each mark is an `<svg>` of its own, stacked on the still part in the same 1em box (`.ind > *` share one grid cell), with the animation on that `<svg>` element. The shell's underscore moves about its left end, `transform-origin: 53.333% 79.167%` of the 12-unit box, and its 2.44-unit step is `.2033em`. The look is the same. Also the 1 s ticker writes a span only when its text changes, so a still page mutates nothing.
- Code: `marks.js` `MOVE`, `app.css` `.ind .rot`, `.ind .bounce`, `main.js` the ticker's `put`. Test: the `resources` page check (every running mark animated as a box; nothing but changed ticking spans mutates over 3 s idle; main-thread work under 50 ms a second).

### Quirk: the frame and the main panels' shadow repaint with the content

- Symptom: after the restyle and the depth pass (2026-12-02) the WebContent process sat at about 51 % of a core with little moving, and the `stream`, `find` and `copy` page checks failed on a loaded machine.
- Cause: the grain was drawn twice, as the background of `html` and again of `body`, in the same layer as the sidebar; and each main panel drew its two-blur `--card-depth` itself, in the layer of its text. Any repaint in the sidebar (a mark, a ticker) drew the grain under it, and any repaint in a panel drew the blur again. In chrome-headless-shell (CDP tracing, thread time, 2026-12-02) the main thread did the same work before and after the restyle: about 11 to 14 s of tasks, 3 to 4 s each of style and layout over the `stream` run. Only the compositor grew: 2.3 ms a frame before, 5.3 ms after; the grain and the conversation card's own layer (`z-index: 1` over the sidebar's animated marks) each cost about 3 ms of it. The checks' failures followed the machine's load, not the CSS: the same commit passed `stream` 10/10 with no long task and failed it minutes later, and the CSS from before the restyle failed it the same way under the same load (load average 6: `stream` slowest answer 2,660 ms, `find` long tasks up to 380 ms; with this fix 2,753 ms and 418 ms). The WebKit cost is `unverified`: the checks never launch the app.
- Rule: the grain sits on a fixed layer, painted once: it is the root's own background with `background-attachment: fixed`, which both engines keep on a layer of their own (Chrome's layer tree shows it as the `Viewport` layer), and the body draws none. The main panels' blur sits on a pseudo-element of `.conv` in each panel's cell with `will-change: transform`, a layer painted once; the panels keep only dark mode's inset top line (`--card-lit`). The background panel's shadow still falls across the conversation's edge: `.conv::after` sits over the conversation and under the rail. No `backdrop-filter` anywhere. In chrome-headless-shell the fix costs the same compositor time as before it (8 to 10 ms a frame while a long log grows at a device scale of 2), and a pixel diff against the restyle shows the same picture, up to 13 levels at the gap between the panels.
- Code: `app.css` `html`, `body`, `.conv::before`, `.conv::after`, `--card-shadow`, `--card-lit`; `dark.css` the same tokens. Test: the `dark` page check (the grain on the root, fixed, none on the body; the main panels' blur on the pseudo-elements with their own layer, none on the panels).

### Quirk: the web view's memory grows with what it has shown

- Symptom: the WebContent process held 1,150 MB (`footprint`) after about 2 hours with 6 sessions open, about 300 MB fresh in the morning; the backend held 174 MB (2026-11-30).
- Cause: the page kept every conversation's items, every shell's output and raw stream and every whole step result it had shown, and the last shell view's terminal stayed mounted on its detached box; and an `<img>` decodes at the image's size, not its box's, so each Retina screenshot in a log is 16 MB of pixels for a 58 px thumbnail. In chrome-headless-shell the same run grew the JS heap 5.5 MB a cycle and held 322 MB of decoded images (the `memory` page check, [Page checks](Page%20checks.md#memory-over-a-long-run)).
- Workaround: the page holds the view on screen only (`state.js` `keepOnly`, `bg-view.js` `leaveRuns`, `term.js` `keepStream`), and a view coming back asks for its items again; log thumbnails come scaled from the backend (`thumbs.ts`) and load lazily. FR-RES-10.
- The WebKit numbers after the change are `unverified`: the checks never launch the app. Measure with `footprint <WebContent pid>` after a day.

### Quirk: a re-render loses open state

- Symptom: open `<details>` and expanded diffs close on every update.
- Cause: keyed blocks are rebuilt from HTML strings; the new elements have default state.
- Workaround: `carryState` copies open state by position and id; open steps are kept in a set keyed `sid|view|itemId`.
- Code: `transcript.js` `carryState`, `ui-state.js` `openSteps` and `afterLog`.

### Quirk: native drag on buttons

- Symptom: dragging a sidebar row starts no drag, or a click instead.
- Cause: native HTML5 drag is unreliable on `<button>` rows in WebKit.
- Workaround: drag and drop uses pointer events and `touch-action: none`.
- Code: `dnd.js` (pointer listeners), `app.css` `#groups .row { touch-action: none }`.

## Page platform facts

- Pasted images: an object URL for the thumbnail, a `FileReader` data URL for sending; PNG and JPEG only, 5 MB each and 20 MB together (`protocol.js`, checked by the page and again by the backend). Code: `composer.js` `imagesOf` and the box's `paste` handler.
- `crypto.randomUUID` exists only in secure contexts; `http://127.0.0.1` is one, other hosts may not be, so a fallback is present. Code: `composer.js` `newUuid`.
- The async clipboard writes in the app's web view (settled 2026-12-01 by one scripted check on macOS 26: a plain `WKWebView` with the default `WKWebViewConfiguration`, a page on `http://127.0.0.1:<port>`, `callAsyncJavaScript` as the user gesture): `isSecureContext` is true, `navigator.clipboard.writeText` is a function, the call resolves and `NSPasteboard.general` then holds the string. No entitlement, permission or message handler is needed; a click in the page is the gesture. Chrome headless shell gives no reliable gesture-free clipboard, so `copy.mjs` stubs `writeText`. Code: `transcript.js` `copyCode`.
- `<img>` requests can't carry headers, so image URLs carry the token in the query (`/api/image?token=`). The stored viewer state strips it and adds it back on restore. Code: `images.js` `imageUrl`, `ui-state.js` `afterRender` and `top`.

## Content Security Policy

- The daemon sends the CSP header on every response; every page response comes from it, so `index.html` has no `<meta>` copy.
- `script-src 'self'`: no inline script, no eval. `style-src-attr 'unsafe-inline'` is needed: the markup sets positions and mark sizes in style attributes (`--iw`, `--dn`), which can't run script.
- `style-src 'self'` and `font-src 'self'`: the fonts are bundled (decision Q8) in `app/web/fonts`, Atkinson Hyperlegible Next as woff2 and JetBrains Mono NL as TrueType (its release has no NL web font), each with its `OFL.txt`. Offline or behind a proxy the transcript's `ch`-based grids keep their width. See [Page checks](Page%20checks.md#web-font-swap) for a weight first used late.
- `img-src 'self' data: blob:` for `/api/image` and pasted images.
- Scripts: two. `js/theme.js`, a classic script in `<head>`, sets the theme before the first paint; then one module entry, `<script type="module" src="js/main.js">`, which imports the rest. A module needs only `script-src 'self'` and the `text/javascript` type `server.ts` sends for `.js`. Module scripts are deferred: `main.js` runs once the body is parsed, so the modules find `#conv`, `#groups` and the footer buttons when they load.
- Code: `server.ts` `contentSecurityPolicy` (58-73), `app.css` `@font-face` (2-11), `csp.mjs`.

## Web Inspector

Safari's Develop menu lists a web view only when its app sets `WKWebView.isInspectable = true` (macOS 13.3+); without it Safari says there are no inspectable applications. The shell sets it, so Develop → <this Mac> → Synopia opens the Web Inspector on the running page (2026-12-02, to measure the page's memory in WebKit). Code: `WebView.swift` init.

## WebKit features used

The page uses CSS `subgrid`, the CSS Custom Highlight API (`CSS.highlights`, feature-detected: without it find marks are absent), `inert` and a writable `CSSAnimation.startTime`. The minimum WebKit (and so macOS) version that has all of them is `unverified`. Code: `app.css` `.o` (subgrid), `preview.js` `pvHL`, `tween.js` `lineTweens` (inert), `marks.js` `syncMarks`.
