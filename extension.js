// SPDX-License-Identifier: GPL-2.0-or-later
//
// Multi-Output Audio: play through several output devices at once, from
// Quick Settings. Uses PipeWire's PulseAudio-compatible module-combine-sink,
// driven through `pactl`.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gvc from 'gi://Gvc';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as QuickSettings from 'resource:///org/gnome/shell/ui/quickSettings.js';
import * as Slider from 'resource:///org/gnome/shell/ui/slider.js';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

const SINK_NAME = 'multi_output';
const SINK_DESCRIPTION = 'Multi-Output';
const ICON_NAME = 'audio-speakers-symbolic';
const NO_CARD = 0xFFFFFFFF; // PA_INVALID_INDEX: card index of virtual sinks

// Self-repair: at most this many repairs per window, so we never fight
// another program (e.g. EasyEffects) that keeps moving our streams.
const REPAIR_LIMIT = 5;
const REPAIR_WINDOW_MS = 60_000;
const HEALTH_DEBOUNCE_MS = 700;

// The one place errors are logged, so failures show up in the journal
// with a recognisable prefix. Routine events use console.debug.
function logError(e, context = '') {
    console.error(`[multi-output] ${context}${e?.message ?? e}`);
}

async function pactl(...args) {
    const proc = Gio.Subprocess.new(['pactl', ...args],
        Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
    const [stdout, stderr] = await proc.communicate_utf8_async(null, null);
    if (!proc.get_successful())
        throw new Error(`pactl ${args.join(' ')}: ${stderr.trim()}`);
    return stdout;
}

// Returns [{index, argument}] for the combined sinks this extension created.
// (`pactl -f json list modules` has no index field, so parse the short form.)
async function listOurModules() {
    const out = await pactl('list', 'short', 'modules');
    return out.split('\n')
        .map(line => line.split('\t'))
        .filter(([, name, argument]) => name === 'module-combine-sink' &&
            new RegExp(`(^|\\s)sink_name=${SINK_NAME}(\\s|$)`).test(argument ?? ''))
        .map(([index, , argument]) => ({index, argument}));
}

async function unloadOurModules() {
    for (const m of await listOurModules())
        await pactl('unload-module', m.index);
}

function toggleSink(settings, name) {
    const selected = settings.get_strv('selected-sinks');
    const i = selected.indexOf(name);
    if (i >= 0)
        selected.splice(i, 1);
    else
        selected.push(name);
    settings.set_strv('selected-sinks', selected);
    if (selected.length > 0)
        settings.set_boolean('enabled', true);
}

// A slider for one device's own volume, so devices can be balanced against
// each other (the combined sink's volume is the master on top).
const DeviceVolumeItem = GObject.registerClass(
class DeviceVolumeItem extends PopupMenu.PopupBaseMenuItem {
    constructor(control, stream) {
        super({activate: false, style_class: 'multi-output-volume-item'});
        this._control = control;
        this._stream = stream;

        this.add_child(new St.Icon({icon_name: 'audio-volume-medium-symbolic', style_class: 'popup-menu-icon'}));
        this._slider = new Slider.Slider(0);
        this._slider.accessible_name = `${stream.description} volume`;
        this.add_child(this._slider);
        this._label = new St.Label({y_align: Clutter.ActorAlign.CENTER, style: 'min-width: 3em; text-align: right;'});
        this.add_child(this._label);

        this._slider.connect('notify::value', () => this._sliderChanged());
        stream.connectObject('notify::volume', () => this._update(), this);
        this._update();
    }

    _update() {
        const value = this._stream.volume / this._control.get_vol_max_norm();
        this._updating = true;
        this._slider.value = Math.min(value, 1);
        this._updating = false;
        this._label.text = `${Math.round(value * 100)}%`;
    }

    _sliderChanged() {
        if (this._updating)
            return;
        this._stream.volume = this._slider.value * this._control.get_vol_max_norm();
        this._stream.push_volume();
        this._label.text = `${Math.round(this._slider.value * 100)}%`;
    }

    destroy() {
        this._stream.disconnectObject(this);
        super.destroy();
    }
});

// A list of output devices with checkmarks; ticking several plays through all.
class DeviceChecklist extends PopupMenu.PopupMenuSection {
    constructor(settings) {
        super();
        this._settings = settings;
        this._control = Volume.getMixerControl();
        // Tie signals to the actor: GNOME may dispose the menu from C (e.g. on
        // screen lock) without calling our destroy().
        this._control.connectObject(
            'state-changed', () => this._rebuild(),
            'stream-added', () => this._rebuild(),
            'stream-removed', () => this._rebuild(), this.actor);
        this._settings.connectObject('changed::selected-sinks', () => this._rebuild(), this.actor);
        this._rebuild();
    }

    sinks() {
        if (this._control.get_state() !== Gvc.MixerControlState.READY)
            return [];
        // Only real devices (ones that belong to a sound card). Virtual sinks
        // such as EasyEffects' or our own combined sink would create a loop.
        return this._control.get_sinks()
            .filter(s => s.name !== SINK_NAME && s.get_card_index() !== NO_CARD)
            .sort((a, b) => a.description.localeCompare(b.description));
    }

    _rebuild() {
        this.removeAll();
        const selected = this._settings.get_strv('selected-sinks');

        for (const sink of this.sinks()) {
            const item = new PopupMenu.PopupImageMenuItem(sink.description,
                sink.get_gicon() ?? Gio.ThemedIcon.new(ICON_NAME));
            item.setOrnament(selected.includes(sink.name)
                ? PopupMenu.Ornament.CHECK
                : PopupMenu.Ornament.NONE);
            // Keep the menu open so several devices can be ticked in a row.
            item.activate = () => toggleSink(this._settings, sink.name);
            this.addMenuItem(item);

            if (selected.length >= 2 && selected.includes(sink.name))
                this.addMenuItem(new DeviceVolumeItem(this._control, sink));
        }
        this.emit('changed');
    }
}

// Extra section inside GNOME's own sound output menu (the arrow next to the
// volume slider): a switch plus the device checklist.
class SoundMenuSection extends PopupMenu.PopupMenuSection {
    constructor(settings) {
        super();
        this._settings = settings;

        this.addMenuItem(new PopupMenu.PopupSeparatorMenuItem('Play on multiple devices'));

        this._switch = new PopupMenu.PopupSwitchMenuItem(SINK_DESCRIPTION, false);
        this._switch.activate = () => this._switch.toggle();
        this._settings.bind('enabled', this._switch, 'state', Gio.SettingsBindFlags.DEFAULT);
        this.addMenuItem(this._switch);

        this._checklist = new DeviceChecklist(settings);
        this.addMenuItem(this._checklist);

        this._settings.connectObject('changed::enabled', () => this._sync(), this.actor);
        this._sync();
    }

    _sync() {
        this._checklist.actor.visible = this._settings.get_boolean('enabled');
    }

    destroy() {
        Gio.Settings.unbind(this._switch, 'state');
        super.destroy();
    }
}

const MultiOutputToggle = GObject.registerClass(
class MultiOutputToggle extends QuickSettings.QuickMenuToggle {
    constructor(settings) {
        super({
            title: SINK_DESCRIPTION,
            iconName: ICON_NAME,
            toggleMode: true,
        });

        this._settings = settings;
        this._settings.bind('enabled', this, 'checked', Gio.SettingsBindFlags.DEFAULT);

        this.menu.setHeader(ICON_NAME, SINK_DESCRIPTION, 'Play through every checked device');
        this._checklist = new DeviceChecklist(settings);
        this._checklist.connect('changed', () => this._sync());
        this.menu.addMenuItem(this._checklist);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addAction('Sound Settings',
            () => Gio.Subprocess.new(['gnome-control-center', 'sound'], Gio.SubprocessFlags.NONE));

        this._settings.connectObject('changed::enabled', () => {
            // Nothing picked yet: open the menu so the user can choose.
            if (this.checked && this._settings.get_strv('selected-sinks').length === 0)
                this.menu.open();
            this._sync();
        }, this);
        this._sync();
    }

    _sync() {
        const present = new Map(this._checklist.sinks().map(s => [s.name, s.description]));
        const active = this._settings.get_strv('selected-sinks').filter(n => present.has(n));

        if (active.length === 0)
            this.subtitle = this.checked ? 'Choose outputs' : null;
        else if (active.length === 1)
            this.subtitle = present.get(active[0]);
        else
            this.subtitle = `${active.length} outputs`;
    }

    destroy() {
        Gio.Settings.unbind(this, 'checked');
        this._settings.disconnectObject(this);
        super.destroy();
    }
});

const MultiOutputIndicator = GObject.registerClass(
class MultiOutputIndicator extends QuickSettings.SystemIndicator {
    constructor(settings) {
        super();
        this._toggle = new MultiOutputToggle(settings);
        this.quickSettingsItems.push(this._toggle);
    }

    destroy() {
        this.quickSettingsItems.forEach(item => item.destroy());
        super.destroy();
    }
});

export default class MultiOutputExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._chain = Promise.resolve();
        this._applyPending = false;
        this._busy = false;
        this._expectedDefault = null;
        this._externalSwitch = false;
        this._restorePending = false;
        this._timeouts = new Set();  // pending GLib timeouts, removed on disable
        this._waiters = new Set();   // resolvers of pending _wait()s, released on disable
        this._defaultCheckId = 0;
        this._combined = null;       // device names in the loaded combined sink, or null
        this._watch = null;          // `pactl subscribe` process while combined
        this._healthId = 0;
        this._repairs = [];          // timestamps of recent repairs
        this._repairGaveUp = false;
        this._problemSeen = false;

        this._indicator = new MultiOutputIndicator(this._settings);
        Main.panel.statusArea.quickSettings.addExternalIndicator(this._indicator);

        // GNOME's volume output menu. This is private API, so if a future
        // GNOME moves it the section is skipped and the tile still works.
        const outputMenu = Main.panel.statusArea.quickSettings._volumeOutput?._output?.menu;
        if (outputMenu) {
            this._soundSection = new SoundMenuSection(this._settings);
            outputMenu.addMenuItem(this._soundSection, 1);
        }

        this._settings.connectObject(
            'changed::enabled', () => this._onEnabledChanged(!this._externalSwitch),
            'changed::selected-sinks', () => this._queueApply(),
            this);

        this._control = Volume.getMixerControl();
        // A device appeared or disappeared: rebuild the combined sink.
        this._control.connectObject(
            'stream-added', (c, id) => {
                if (c.lookup_stream_id(id) instanceof Gvc.MixerSink)
                    this._queueApply();
            },
            'stream-removed', () => this._queueApply(),
            'default-sink-changed', () => this._scheduleDefaultCheck(),
            this);

        this._queueApply();
    }

    disable() {
        this._control.disconnectObject(this);
        this._settings.disconnectObject(this);
        for (const id of this._timeouts)
            GLib.source_remove(id);
        this._timeouts.clear();
        // Let any in-flight pactl step finish now, so the unload below runs.
        for (const resolve of this._waiters)
            resolve();
        this._waiters.clear();
        this._defaultCheckId = 0;
        this._stopWatch();

        this._indicator.destroy();
        this._indicator = null;
        this._soundSection?.destroy();
        this._soundSection = null;

        // GNOME disables extensions while the screen is locked. Leave the
        // combined sink loaded then, so playback isn't interrupted, and adopt
        // it again on unlock (enable() finds the identical module and keeps
        // it). On a real disable (Extensions app, logout) unload it.
        if (!Main.sessionMode.isLocked)
            this._chain.then(() => unloadOurModules()).catch(e => logError(e));

        this._settings = null;
        this._control = null;
    }

    // One-shot timer that disable() can cancel.
    _timeout(ms, callback) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._timeouts.delete(id);
            callback();
            return GLib.SOURCE_REMOVE;
        });
        this._timeouts.add(id);
        return id;
    }

    _clearTimeout(id) {
        if (id && this._timeouts.delete(id))
            GLib.source_remove(id);
        return 0;
    }

    // Resolves after `ms`, or immediately when the extension is disabled.
    _wait(ms) {
        return new Promise(resolve => {
            this._waiters.add(resolve);
            this._timeout(ms, () => {
                this._waiters.delete(resolve);
                resolve();
            });
        });
    }

    _onEnabledChanged(restore = true) {
        if (this._settings.get_boolean('enabled')) {
            const current = this._control.get_default_sink();
            if (current && current.name !== SINK_NAME)
                this._settings.set_string('previous-sink', current.name);
            this._restorePending = false;
            this._repairs = [];
            this._repairGaveUp = false;
        } else {
            this._restorePending = restore;
        }
        this._queueApply();
    }

    // All pactl work runs one step at a time on this._chain, so rapid clicks
    // and device events can't race each other.
    _queueApply() {
        if (this._applyPending)
            return;
        this._applyPending = true;
        this._chain = this._chain
            .then(() => {
                this._applyPending = false;
                return this._settings ? this._apply() : null;
            })
            .catch(e => logError(e));
    }

    async _apply() {
        this._busy = true;
        try {
            const enabled = this._settings.get_boolean('enabled');
            // Real devices only: a virtual sink (node.virtual) in the saved
            // list must never be combined, or audio would loop through it.
            const sinks = JSON.parse(await pactl('-f', 'json', 'list', 'sinks'));
            const present = new Set(sinks
                .filter(s => s.properties?.['node.virtual'] !== 'true')
                .map(s => s.name));
            const targets = this._settings.get_strv('selected-sinks')
                .filter(n => n !== SINK_NAME && present.has(n))
                .sort();

            if (enabled && targets.length >= 2) {
                const slaves = targets.join(',');
                let keep = false;
                for (const m of await listOurModules()) {
                    const current = m.argument.match(/slaves=(\S+)/)?.[1].split(',').sort().join(',');
                    if (!keep && current === slaves)
                        keep = true;
                    else
                        await pactl('unload-module', m.index);
                }
                if (!keep) {
                    await pactl('load-module', 'module-combine-sink',
                        `sink_name=${SINK_NAME}`,
                        `sink_properties=device.description="${SINK_DESCRIPTION}"`,
                        'latency_compensate=true',
                        `slaves=${slaves}`);
                }
                await this._setDefault(SINK_NAME);
                if (!this._settings)
                    return; // disabled meanwhile: don't start the watcher
                this._combined = targets;
                this._startWatch();
                this._scheduleHealthCheck();
                return;
            }

            this._combined = null;
            this._stopWatch();
            await unloadOurModules();
            this._expectedDefault = null;

            if (enabled && targets.length === 1) {
                await this._setDefault(targets[0]);
            } else if (!enabled && this._restorePending) {
                this._restorePending = false;
                const previous = this._settings.get_string('previous-sink');
                if (sinks.some(s => s.name === previous))
                    await pactl('set-default-sink', previous);
            }
        } finally {
            this._busy = false;
        }
    }

    async _setDefault(name) {
        this._expectedDefault = name;
        // A freshly loaded sink can take a moment to show up.
        for (let attempt = 0; ; attempt++) {
            try {
                await pactl('set-default-sink', name);
                return;
            } catch (e) {
                if (attempt >= 10)
                    throw e;
                await this._wait(100);
                if (!this._settings)
                    return; // disabled while waiting
            }
        }
    }

    // If the user picks a different output from the normal sound menu while
    // multi-output is on, step aside instead of fighting over the default.
    _scheduleDefaultCheck() {
        this._defaultCheckId = this._clearTimeout(this._defaultCheckId);
        this._defaultCheckId = this._timeout(1000, () => {
            this._defaultCheckId = 0;
            if (this._busy || this._applyPending || !this._expectedDefault ||
                !this._settings.get_boolean('enabled'))
                return;

            const current = this._control.get_default_sink();
            if (current && current.name !== this._expectedDefault) {
                this._externalSwitch = true;
                this._settings.set_boolean('enabled', false);
                this._externalSwitch = false;
            }
        });
    }

    // ---- Self-repair -------------------------------------------------------
    // The combined sink feeds each device through its own stream, and those
    // streams never reconnect by themselves (node.dont-reconnect). If another
    // program moves one away (EasyEffects grabs it: a feedback loop that
    // silences everything) or strands it (that program quits), the device goes
    // silent until the sink is rebuilt. Watch routing events and fix it.

    _startWatch() {
        if (this._watch)
            return;
        let proc;
        try {
            proc = Gio.Subprocess.new(['pactl', 'subscribe'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (e) {
            logError(e, 'cannot watch audio events: ');
            return;
        }
        const watch = {
            proc,
            cancellable: new Gio.Cancellable(),
            stream: new Gio.DataInputStream({base_stream: proc.get_stdout_pipe(), close_base_stream: true}),
        };
        this._watch = watch;
        const readLine = () => watch.stream.read_line_async(GLib.PRIORITY_LOW, watch.cancellable, (s, res) => {
            let line;
            try {
                [line] = s.read_line_finish_utf8(res);
            } catch {
                return; // cancelled
            }
            if (line === null) { // pactl exited (e.g. pipewire-pulse restarted)
                if (this._watch === watch)
                    this._watch = null;
                return;
            }
            if (/ on (sink-input|sink) #/.test(line))
                this._scheduleHealthCheck();
            readLine();
        });
        readLine();
    }

    _stopWatch() {
        this._healthId = this._clearTimeout(this._healthId);
        if (!this._watch)
            return;
        this._watch.cancellable.cancel();
        this._watch.proc.force_exit();
        this._watch = null;
    }

    _scheduleHealthCheck() {
        this._healthId = this._clearTimeout(this._healthId);
        this._healthId = this._timeout(HEALTH_DEBOUNCE_MS, () => {
            this._healthId = 0;
            this._chain = this._chain
                .then(() => this._checkHealth())
                .catch(e => logError(e));
        });
    }

    _allowRepair() {
        const now = Date.now();
        this._repairs = this._repairs.filter(t => now - t < REPAIR_WINDOW_MS);
        if (this._repairs.length >= REPAIR_LIMIT) {
            if (!this._repairGaveUp) {
                this._repairGaveUp = true;
                console.debug('[multi-output] another program keeps moving the combined streams; giving up');
                Main.notify(SINK_DESCRIPTION,
                    'Another program keeps taking over Multi-Output\'s device streams (EasyEffects? ' +
                    'Add the "output.multi_output_…" streams to its blocklist.) ' +
                    'Switch Multi-Output off and on to try again.');
            }
            return false;
        }
        this._repairs.push(now);
        return true;
    }

    async _checkHealth() {
        if (!this._settings || !this._combined || this._repairGaveUp)
            return;
        if ((await listOurModules()).length === 0) {
            // Someone unloaded it; _apply recreates it.
            this._queueApply();
            return;
        }
        const sinks = new Map(JSON.parse(await pactl('-f', 'json', 'list', 'sinks'))
            .map(s => [s.name, s.index]));
        const ours = JSON.parse(await pactl('-f', 'json', 'list', 'sink-inputs'))
            .filter(i => (i.properties['node.name'] ?? '').startsWith(`output.${SINK_NAME}_`));

        const problems = [];
        for (const device of this._combined) {
            if (!sinks.has(device))
                continue; // unplugged: stream-removed already rebuilds
            const input = ours.find(i => i.properties['target.object'] === device);
            if (!input)
                problems.push(`stream for ${device} is missing`);
            else if (input.sink !== sinks.get(device))
                problems.push(`stream for ${device} is on sink #${input.sink}, not its device`);
        }
        // Streams are briefly missing or unlinked while being (re)created, so
        // only act when the same check fails twice in a row. Combine streams
        // can't be moved back (pactl move-sink-input refuses them), so the
        // repair is a rebuild.
        if (problems.length === 0) {
            this._problemSeen = false;
            return;
        }
        if (!this._problemSeen) {
            this._problemSeen = true;
            this._scheduleHealthCheck();
            return;
        }
        this._problemSeen = false;
        console.debug(`[multi-output] ${problems.join('; ')}; rebuilding`);
        if (this._allowRepair()) {
            await unloadOurModules();
            this._queueApply();
        }
    }
}
