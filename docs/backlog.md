# Backlog

Deferred issues and design work that are not ready for implementation. Each
entry records enough context to resume without the original conversation.

## `/subagents` overlay covers inline permission prompt

- **Status:** deferred
- **Component:** `subagent` (`subagent/drawer.ts`, `registerAgentDrawer`)
- **Last verified:** pi 1.10.0 and 1.11.0 (`@earendil-works/pi-tui`)

### Symptom

If `/subagents` is open when a permission prompt appears, the drawer remains
painted on top of the prompt, but keyboard focus moves to the prompt behind it.
Keys such as Esc go to the hidden prompt instead of closing the drawer, so the
drawer cannot be closed and the prompt cannot be read and answered.

### Reproduction

1. Open `/subagents` as a capturing overlay (`ctx.ui.custom` with
   `overlay: true`, `anchor: "center"`, `width: "90%"`, `maxHeight: "85%"`).
2. Trigger an inline permission prompt (`ctx.ui.custom` with `overlay: false`,
   as `pi-permission-system` does).
3. The prompt is mounted in the editor slot and `showTopExtensionDialog()` calls
   `ui.setFocus(prompt)`.

A minimal `TuiMainScreen` harness reproduces the state without the permission
extension: after step 3, the overlay reports `isFocused() === false` and
`isHidden() === false`, both the overlay and prompt are rendered, and input is
routed to the prompt component. The same reproduction succeeds against
`@earendil-works/pi-tui` 1.11.0.

### Root cause

`pi-tui` allows an inline component to take focus from a focused overlay. It
records the overlay's restore state as blocked (`overlayFocusRestore`), but
overlay compositing still paints that overlay above the editor slot where the
inline prompt lives. The drawer extension never receives input or a focus-loss
callback, so it cannot notice or recover. This is a host/TUI overlay-vs-inline
dialog conflict, not drawer input logic.

### Options considered

1. **Mount the drawer inline (`overlay: false`).** The host's extension-dialog
   stack would show the permission prompt over the drawer and restore the drawer
   and focus afterward; also covers other inline dialogs. Rejected for now
   because it changes the drawer from a centered floating overlay to a docked
   full-width pane.
2. **Hide/restore the overlay via `pi.events`.** `pi-permission-system` exposes
   stable `permissions:ui_prompt` and `permissions:decision` events; the drawer
   could call `OverlayHandle.setHidden(true/false)` around those events. Rejected
   for now because it couples the drawer to an optional extension, only handles
   permission prompts, and needs careful handling of queued prompts.
3. **Focus-loss auto-close/hide.** Poll `OverlayHandle.isFocused()` or inspect raw
   terminal input and close/hide the drawer when it loses focus. Generic, but a
   timing hack that loses drawer state.
4. **Reserve space at the bottom of the terminal.** Shrink/anchor the overlay so
   the prompt remains visible. Brittle because prompt height varies and other
   inline dialogs still conflict.

The live-view design spec already names the inline mount as the fallback:
[`specs/2026-12-13-subagent-live-view-design.md`](specs/2026-12-13-subagent-live-view-design.md).

### Preferred eventual fix

Change `pi-tui`/`pi-coding-agent` so a focused overlay that is blocked by an
inline dialog is suspended (skipped by `compositeOverlays()`) while the dialog
owns focus, then rendered and refocused when the blocked restore resolves. That
fixes every extension overlay rather than only `/subagents`; after it lands,
verify the drawer remains interactive and closeable when a permission prompt
appears and disappears.

### Acceptance criteria

- Opening `/subagents`, then triggering a permission prompt, leaves the prompt
  fully visible and answerable.
- Closing or answering the prompt restores the drawer and its focus.
- Esc cannot be consumed by an obscured prompt while the drawer appears active.
- The fix works for direct and forwarded subagent permission asks.
