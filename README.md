# herdr-desktop-config

A layout and a few mods for the [Herdr desktop app](https://github.com/herdrdev/herdr-app), built for running many coding agents at once. macOS only.

They're renamed copies of Herdr's own files, so Herdr updates never overwrite them. Tested on Herdr 0.1.21.

## Install

Paste this into a coding agent (Claude Code, Codex…) on the Mac running Herdr:

```text
Read ~/.config/herdr-app/AGENTS.md, then install mods from
https://github.com/pierissimo/herdr-desktop-config into my Herdr.
Ask me which ones I want, and merge keys.json without overwriting my bindings.
```

Prefer doing it by hand? Run `./install.sh` from a clone. It needs `jq`.

The `sidebar-lab` layout has no tab bar: the sidebar lists every tab, and each pane's header carries the panel buttons.

## Sidebar

`my-sidebar` puts spaces, agents and tabs in one panel.

- Every tab gets a row: agents with their status, and plain shells with a terminal icon.
- Three orders, switched from the header icon: **custom** (yours, set by dragging), **priority** (by urgency then recent activity, grouped by space), and **one list** (the same ranking across all spaces).
- Pills at the top count agents that need you, have finished, are running or are in the background. Click one to show only those; click again to show all.
- **Background**: an agent whose turn ended but that still waits on background shells or tasks shows a violet hourglass instead of a spinner, with its tasks on hover. Claude Code reports this case as working, so the sidebar reads its status message and task records.
- Agents and shells untouched for a day fold into an "N inactive" row.
- Right-click a row for the tab menu: rename, new tab, **Move to** another space (the programs keep running), close.
- Collapsed, it's a rail of space tiles with status badges.

<img src="screenshots/my-sidebar.png" alt="Sidebar in priority mode" width="260">

It also runs what the tab bar used to:

- **Auto names.** Tabs follow the agent's session name. A name you type is kept.
- **Claude auto-resume.** After a restart, Claude sessions come back with the command they were started with. Each start writes a log to `~/.config/herdr-app/.claude-resume.log`.
- **Reopen closed tab** (`cmd-shift-t`). The last 20 closed tabs and panes come back in place: Claude Code with the same conversation (`--resume`), anything else as a shell in its folder.

## Pane header

`my-pane` shows the agent's icon and its session name, the Files, Changes and Notes panel toggles, and on hover split, zoom and close. Closing asks first when an agent or a program is running there.

## Notes

`tab-notes` keeps per-tab markdown notes, from [herdr-coban](https://github.com/ozcberkay/herdr-coban). Tabs with a note get a marker in the sidebar.

## Right-click menu

`my-menu` adds **Quote selection**, which pastes the selected text into the input as a `> ` quote: select, press `cmd-c`, then right-click.

![Right-click menu with Quote selection](screenshots/my-menu-1.png)

![The selection pasted into the input as a quote](screenshots/my-menu-2.png)

## Keys

| Key | Action |
|---|---|
| `cmd-w` | Close the tab, asking first when something is running in it |
| `cmd-shift-t` | Reopen the last closed tab or pane |
| `cmd-alt-f` | Claude's transcript search |

**Tip:** Claude Code's Option shortcuts (`option-p` opens the model picker) need Option to act as Alt. Herdr does that by default only on the US, US International, ABC and ABC-India layouts. On any other layout, set it in Settings → Keyboard, or in `settings.json`: `"option_as_alt": "left"`. The right Option key keeps typing accents.

## Updating

Each `mod.json` records the Herdr version it was copied from (`cloned_from`). After a Herdr update, port upstream fixes from `defaults/mods/<name>`.

To publish local changes, copy the mods and `layouts/sidebar-lab.json` from `~/.config/herdr-app` back into this repo, leaving out `gpui-kit.d.ts` and `jsconfig.json`.

## License

Apache-2.0, like Herdr and herdr-coban. See [NOTICE](NOTICE).
