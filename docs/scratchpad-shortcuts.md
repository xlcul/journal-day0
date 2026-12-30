# Instant Scratchpad / Summon Shortcuts

Launch or toggle your portrait `JOURNAL` window from anywhere with a single global hotkey.

---

## Windows (AutoHotkey v2 — Recommended)

Save as `journal-hotkey.ahk` and place a shortcut to it in `shell:startup` (`Win+R` → `shell:startup`).  
Press **`Alt + J`** to toggle (summon / minimize) your `JOURNAL` browser app window, or launch it if closed.

```autohotkey
#Requires AutoHotkey v2.0
#SingleInstance Force

!j:: {
    winTitle := "JOURNAL"
    if WinExist(winTitle) {
        if WinActive(winTitle) {
            WinMinimize(winTitle)
        } else {
            WinRestore(winTitle)
            WinActivate(winTitle)
        }
    } else {
        ; Launch in clean portrait app mode (5:8 ~ 520x832)
        Run('msedge --app=https://localhost:3456 --window-size=520,832')
        ; Or with Zen / Firefox:
        ; Run('zen https://localhost:3456')
    }
}
```

### Windows Terminal Quick TUI Hotkey (`Alt + Shift + J`)

Add this to the same `.ahk` file to open `journal tui` in a centered Windows Terminal window:

```autohotkey
!+j:: {
    Run('wt -p "PowerShell" --title "JOURNAL" pwsh -NoLogo -Command "journal tui"')
}
```

---

## Linux Wayland — Hyprland Scratchpad

Add to `~/.config/hypr/hyprland.conf`:

```ini
# Dedicated special workspace ("scratchpad") for JOURNAL
windowrulev2 = float, title:^(JOURNAL.*)$
windowrulev2 = size 504 806, title:^(JOURNAL.*)$
windowrulev2 = center, title:^(JOURNAL.*)$

bind = ALT, J, togglespecialworkspace, journal
exec-once = [workspace special:journal silent] chromium --app=https://localhost:3456 --window-size=504,806
```

---

## Linux Wayland — Sway Scratchpad

Add to `~/.config/sway/config`:

```ini
for_window [title="^JOURNAL"] floating enable, resize set 504 806, move position center, move scratchpad
bindsym Mod1+j [title="^JOURNAL"] scratchpad show
exec chromium --app=https://localhost:3456 --window-size=504,806
```
