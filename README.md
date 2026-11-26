# Multi-Output Audio

A GNOME Shell extension that plays audio through **several output devices at the same time**,
switched from Quick Settings.

<p align="center"><img src="assets/new_screenshot.png" alt="Quick Settings sound menu with Multi-Output on, two devices ticked and a balance slider under each" width="400"></p>

- **1 device ticked:** a normal output switch.
- **2+ devices ticked:** they're combined into one PipeWire sink (`multi_output`), which becomes
  the default. Every app plays through all of them at once.
- **A balance slider per device**, for devices with different loudness. The main volume slider
  is the master on top.
- **Switch off:** the combined sink is removed and your previous output is restored.

The controls are in two places, and both drive the same settings:
1. Quick Settings → the arrow (›) next to the volume slider → **Play on multiple devices**.
2. A **Multi-Output** tile in the Quick Settings grid.

## Requirements
- GNOME Shell 50 or 51
- PipeWire with **pipewire-pulse** (`pactl info` shows `PulseAudio (on PipeWire …)`)
- The `pactl` command: package `libpulse` (Arch), `pulseaudio-utils` (Fedora, Debian, Ubuntu)

## Install from source
```bash
make install          # packs and installs for the current user
```
On Wayland, log out and back in, then:
```bash
gnome-extensions enable multi-output-audio@extensions.local
```

## How it works
The extension loads PulseAudio's `module-combine-sink` (implemented by pipewire-pulse on top of
PipeWire's combine-stream) with `latency_compensate=true`. Each device gets its own stream, and
PipeWire's adaptive resampling keeps devices with different clocks in sync.

It reconciles whenever the settings change or a device is plugged in or removed: an unplugged
device is dropped from the combination, and it's added back when it returns.

**Self-repair:** the per-device streams never reconnect on their own. If another program moves
one away, strands it or removes it, the extension notices through `pactl subscribe` and rebuilds
the combined sink. If something keeps doing it (5 times in a minute), it stops and shows a
notification instead of fighting.

**Screen lock:** GNOME disables extensions while the screen is locked. This extension leaves the
combined sink loaded during the lock so playback isn't interrupted, and adopts it again on unlock.

## Known issues
- **EasyEffects makes the combined output silent.** It captures the combined sink's
  per-device streams as if they were apps, which creates a feedback loop. In EasyEffects →
  Output, add each `output.multi_output_<device>` stream to the blocklist.
- **Small timing differences between devices** (USB vs. onboard vs. HDMI) can sound like a slight
  echo. Bluetooth adds 100–250 ms and can't be lined up well with wired devices. Lowering one
  device's balance slider usually helps more than trying to align them.
- **Not bit-perfect:** the combined sink mixes in float and resamples per device.
- The "Play on multiple devices" section uses a private GNOME Shell object
  (`quickSettings._volumeOutput`). If a future GNOME renames it, that section won't appear,
  but the tile keeps working.

## Settings
| Key | Type | Meaning |
|---|---|---|
| `enabled` | `b` | on/off |
| `selected-sinks` | `as` | ticked devices, by sink `node.name` |
| `previous-sink` | `s` | output restored when switching off |

## Licence
GPL-2.0-or-later. See [LICENSE](LICENSE).
