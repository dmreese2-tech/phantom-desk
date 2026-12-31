# Phantom Desk

A virtual Behringer X32 with sound, for testing Mix Assist without the real desk. Part of Upstage Systems. For testing only, not for sale.

It runs on an Ubuntu server and answers on the network exactly where an X32 does (UDP port 10023), so Mix Assist, X32-Edit, X32-Mix or Companion connect to it as if it were the interACT desk. On top of a full X32 control surface it adds the parts a plain emulator leaves out:

- **Sound.** A 32-channel mixer follows every desk setting: input routing, preamp gain and trim, low cut, gate, compressor, 4-band EQ, mutes, DCAs, mute groups, faders, pan, the 16 mix buses with their send taps, main LR, mono and solo. Feed it a folder of WAV files (one per input) or use the built-in test sounds, and listen in a browser.
- **Scene save and recall.** `/save scene` captures the whole desk as a real X32 `.scn` file; `/load scene`, `/-action/goscene` and cues bring it back.
- **Snippets.** `/save snippet` stores just the strips and parameters ticked in the snippet's filters (this is how Mix Assist's mic cues work); `/load snippet` and `/-action/gosnippet` recall them.
- **The cue list.** Cues in `/-show/showfile/cue/...` that point at a scene and/or snippet, with GO, Next, Prev and Undo from the monitor page, from X32 Edit (`/-action/gocue n`, `/-action/doundo`), or from `/phantom/go`, `/phantom/next`, `/phantom/prev` and `/phantom/undo`. GO moves the selection on to the next cue. Undo puts back what the last GO changed and selects that cue again; each press goes back one more.
- **Meters.** `/meters/0`, `/meters/1` and `/meters/2` stream real levels from the mixer.
- **It keeps its state.** The live desk is saved every 20 seconds and on shutdown, and put back on the next start.
- **A monitor page** on port 8023: clients, meters, scenes, cues, the GO button, a Reset button that starts over with a new desk, a log, and a warning whenever a client sends something a real X32 would not understand.

## How it fits together

```
 Mix Assist / X32-Edit / Companion
            │  UDP 10023 on the server's network address
            ▼
 ┌────────────────────── phantom-desk (Node.js) ──────────────────────┐
 │ proxy: one link per client, /xremote, /meters, scenes, snippets,  │
 │ cues, compatibility warnings                                       │
 │ desk mirror ──► audio engine (worker thread, 48 kHz) ──► browser  │
 │ monitor page and API on TCP 8023                    (or aplay)    │
 └──────────────┬─────────────────────────────────────────────────────┘
                │ UDP 127.0.0.1:10023 (loopback only)
                ▼
 x32emu: Patrick-Gilles Maillot's X32 emulator, every X32 address and value
```

The emulator holds the desk's values and answers the X32 protocol. Phantom Desk sits in front of it, does what it does not (scenes, snippets, cues, meters, sound), and makes it behave like a desk on the network (each client gets its own link, `/xinfo` reports the server's address, `/xremote` works for any number of clients).

## Install on Ubuntu

Ubuntu 24.04 LTS is the tested system. 22.04 works if you install Node.js 18 or newer first. A small VM is enough: 2 cores and 2 GB of memory.

```bash
git clone https://github.com/dmreese2-tech/phantom-desk.git
cd phantom-desk
sudo ./scripts/install-ubuntu.sh
```

The script:

1. installs git, build tools, Node.js, npm and alsa-utils from Ubuntu;
2. makes a `phantomdesk` service account;
3. downloads and builds the X32 emulator from its author's GitHub, pinned to the tested version, into `/opt/phantom-desk/bin/x32emu`;
4. copies Phantom Desk to `/opt/phantom-desk/app` and installs its one library (`ws`);
5. writes `/etc/phantom-desk/config.json` if there isn't one;
6. starts two services, `x32emu` and `phantom-desk`, which also start on every boot;
7. opens UDP 10023 and TCP 8023 if the ufw firewall is on.

At the end it prints the address to give Mix Assist and the monitor page link. Running it again updates Phantom Desk and keeps your settings, scenes and tracks.

### Check it

From the server or any computer with Node.js and a copy of this folder:

```bash
node /opt/phantom-desk/app/tools/selftest.js 192.168.1.50
```

(use the server's address). It runs 23 checks: live changes, scene save and recall, a Mix Assist style mute snippet, a cue, and meters. It uses channel 32, scene 99, snippet 99 and cue slot 99 and puts them back.

### Run it

```bash
sudo systemctl status phantom-desk x32emu   # are they running?
journalctl -u phantom-desk -f               # watch the log
sudo systemctl restart phantom-desk         # after changing the config
```

In Mix Assist, pick **Behringer X32 / Midas M32** and enter the server's address. In X32-Edit, enter the same address.

## Settings

`/etc/phantom-desk/config.json` (anything left out uses the default):

| Setting | Default | What it does |
| --- | --- | --- |
| `deskName` | `Phantom Desk` | The name clients see in `/xinfo` and `/status` |
| `listen` | `auto` | `auto` listens on every network address of the server, or give a list such as `["192.168.1.50"]` |
| `oscPort` | `10023` | The X32 port. Leave it, since X32 apps expect it |
| `httpPort` | `8023` | The monitor page |
| `httpToken` | empty | Set a word here to require `?token=word` on the monitor page |
| `dataDir` | `/var/lib/phantom-desk` | Scenes, snippets and the saved live desk |
| `tracksDir` | `/var/lib/phantom-desk/tracks` | WAV files to play into the inputs |
| `maxTrackSeconds` | `600` | Longest part of each WAV file to load |
| `output` | `none` | `none` to listen in the browser only, `aplay` to also play on the server's sound card |
| `aplayDevice` | empty | An ALSA device for `aplay`, such as `hw:1,0` |
| `snapshotSeconds` | `20` | How often the live desk is saved when it has changed |

## Sound

With no WAV files, inputs 1 to 8 play a looping band (kick, snare, hi-hat, bass, keys, a sung vocal, guitar, room noise) and inputs 9 to 32 play steady tones, so every strip has something to meter.

To use your own multitrack, put WAV files in `/var/lib/phantom-desk/tracks` (16, 24 or 32-bit, any sample rate, mono or stereo, which is mixed to mono). A leading number picks the input: `01 Kick.wav` plays into local input 1, `12 Maria.wav` into input 12. Files without a number fill the empty inputs in name order. All tracks loop together on the longest one. Press **Reload WAV files** on the monitor page after adding them.

The inputs follow the X32 routing: `/config/routing/IN` decides whether channels 1-32 hear local inputs, AES50 A or B (S16 stage boxes), or the card, and each track plays into its input number on whichever port a block points at. Channel source, headamp gain, trim and polarity are applied as on the desk.

Click **Listen** on the monitor page to hear the main mix (or the solo bus, when something is soloed). The page plays the sound itself, about a quarter second behind the desk.

## OSC extras

| Address | What it does |
| --- | --- |
| `/phantom/go` | GO: fire the selected cue (or scene or snippet, by the desk's show mode) and move to the next |
| `/phantom/next`, `/phantom/prev` | Move the selection without firing |
| `/phantom/undo` | Put back what the last GO changed and select that cue again |

Phantom Desk also ignores `/shutdown` and `/-stat/lock 2`, which on a real X32 switch it off, so a test can't take the server down.

## Where it differs from a real X32

- **Sound processing is a close copy, not Behringer's.** EQ shapes, the compressor and gate, and the fader law follow the X32's published ranges, but nobody has compared them side by side with a real desk. FX, inserts, aux ins, FX returns, matrices, delay and talkback make no sound yet, though all their settings are stored and recalled.
- **Snippet filters are a best guess.** Which bit of `eventtyp`, `channels`, `auxbuses` and `maingrps` means which part of the desk is Phantom Desk's reading of the X32 snippet editor, and matches what Mix Assist assumes (mutes are `eventtyp` bit 7, DCAs are `maingrps` bits 6-13). Check one snippet on the real desk before trusting it for a show.
- **Scene safes are not applied yet:** a recall puts back the whole desk.
- **Meters** cover sets 0, 1 and 2. Other meter sets are passed to the emulator.
- **Channel names are cut at 12 letters,** as on the real desk.

## Developing

```bash
npm install
npm test                         # unit tests, no emulator needed
X32 -i 127.0.0.1 &               # the emulator, built as in the install script
node bin/phantom-desk.js --config ./my-config.json
node tools/selftest.js <listen address>
npm run tables -- /opt/phantom-desk/src/X32-Behringer   # rebuild data/x32-tables.json
```

On a computer with one network address, use a loopback alias for Phantom Desk so it doesn't clash with the emulator: `"listen": ["127.0.0.2"]`.

## Credits and licence

The X32 emulator is Patrick-Gilles Maillot's, from [github.com/pmaillot/X32-Behringer](https://github.com/pmaillot/X32-Behringer), under the GNU GPL version 3 or later. Phantom Desk does not include or change its code: the install script downloads and builds it from its author's repository and runs it as its own program. Its author asks commercial users to contact him, which is one more reason Phantom Desk stays a testing tool. `data/x32-tables.json` lists X32 addresses and value types, read from the emulator's source by `tools/gen-x32-tables.js`. Because it comes from GPL code, that one file is shared under the GNU GPL version 3 or later too.

Phantom Desk's own code is private to Upstage Systems.
