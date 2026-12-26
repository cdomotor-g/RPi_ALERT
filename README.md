# RPi ALERT

A Raspberry Pi operating system for **ALERT flood-warning base stations**. Plug in a
receiver, give the Pi power and a network, and every ALERT or ALERT2 burst it hears is
decoded and posted to [MegaNet](https://github.com/cdomotor-g/MegaNet)
(floodwarning.net). It starts by itself, finds its receivers by itself, and reconnects by
itself after an unplug or a power cut.

```
 field stations ──VHF──▶  RTL-SDR stick ─────────┐
                          Quansheng UV-K5/K1 ─────┤  USB   Raspberry Pi            HTTPS
                          ELPRO ERT-A2 ───────────┤ ────▶  RPi ALERT agent  ────────────▶  MegaNet
                          USB GPS (optional) ─────┘        dashboard · speaker · queue      ingest_http()
```

**→ Set up a base station: <https://cdomotor-g.github.io/RPi_ALERT/>** — pick your Pi, write the card, write its settings.

![The Overview: two sticks on one spectrum and waterfall, each in its colour, their channels and what each has heard](docs/images/dashboard.png)

## What it does

| | |
|---|---|
| **Receivers** | **RTL-SDR** sticks (Blog V2, V3, V4, any RTL2832U) decoding off the air · **Quansheng** UV-K5 V3 / UV-K1 on the [ALERT receiver firmware](https://github.com/cdomotor-g/quansheng_alert_v3) (USB-C, schema 2) and the older [DP32G030 firmware](https://github.com/cdomotor-g/quansheng_alert) (programming cable, 38400) · **ELPRO ERT-A2** (RS-232 ALERT2 ASCII at 9600, or its USB binary framing) · any **NMEA GPS** |
| **ALERT and ALERT2** | Each device is recognised from what it sends and every reading is tagged with its protocol: legacy **ALERT** (300-baud AFSK — ALERT Binary, Enhanced iFLOWS, ASCII) from SDRs and radios, **ALERT2** from the ERT-A2 — and off the air from the same SDR sticks: a burst none of the legacy formats reads is tried as an ALERT2 AirLink frame (4800 bps), so one stick hears both protocols on any channel. |
| **Several channels on one stick** | A stick hears a whole slice of the band at once, and every ALERT channel in it is decoded at the same time — each with its own decoder thread, and each a receiver of its own in MegaNet. The channels MegaNet's stations use (151.500, 151.525, 151.950 and 152.400 MHz) fit one stick, and a new base station listens on all four by default — list fewer, or others, for a site that needs them. The agent takes the narrowest window — the sample rate — that holds a stick's channels, since every channel's decoder works through the whole of it (a channel in 960 kHz is three times the work of one in 240 kHz, and hears no better), and tunes so that the DC spike and a zero-IF tuner's mirror images stay off every channel. A window set by hand is kept exactly: wider for the waterfall, or narrow to keep a stick light. |
| **Several sticks** | Each RTL-SDR stick can have its own channels, window, format, gain, ppm and bias tee — for networks further apart than one stick hears (about 1.9 MHz). Each stick's settings pick its channels from the frequencies MegaNet's stations use, those near the Pi first, and shows, as they are typed, the window each stick will take and what it will cost this Pi — from what the agent measures a channel costs it at each window, and how busy each decoder is. Sticks that share a serial number, as most do, are told apart by their USB port, and each `rtl_sdr` is checked to have opened its own stick. Plugging in another stick never renames or restarts the ones running; an unplugged one stays listed until you remove it. |
| **Graphs** | One page to scroll — on the Pi's own screen or any browser: every stick's slice on one spectrum and one waterfall, each stick in its own colour with its channels marked (point at either for the frequency, the level and the channel); then each receiver — each channel of a stick — with its own chart of what it heard, under one chart of every receiver together: the last half hour burst by burst, or 6 or 24 hours a bar every few minutes. Up top, the Pi's temperature, load and memory; further down, the stations heard most. The Receivers page draws each channel's noise floor over the day, and a spectrum with a frequency axis over a waterfall. A day is kept on the card, through restarts. |
| **Tuning help, and transmitter drift** | Each stick's card measures the carrier offset of every burst it decodes and, across the stations it hears, works out the stick's own frequency error — then suggests the ppm to set, and the gain that stops bursts saturating (or makes room for weak ones), each a button press away. Each offset also goes to MegaNet with its reception — a repeater's copy of a reading too — where Station Health measures every station's and repeater's transmitter against the rest and says which is drifting. [docs/configuration.md](docs/configuration.md) |
| **Same decoders as MegaNet** | The Pi runs MegaNet's own `alert-dsp.js`, `quansheng.js`, `alert2.js` and `serial-gps.js` (vendored verbatim), so a burst decodes on the Pi exactly as it does on floodwarning.net. ALERT2 off the air is the Pi's own (`alert2-air.js`): MegaNet has no AirLink decoder yet. |
| **MegaNet** | Posts through `ingest_http()` with one ingest token per Pi, one receiver id per device (`serial-monitor/rpi-<host>-qs1`), each reading with the frequency it was heard on and its signal — RSSI, or an SDR's level, and SNR — for the Message Log's Freq, Signal and SNR columns; describes each receiver through `report_ingest_point()` and every frame heard through `report_receptions()` (the Reception Map) — the contract MegaNet's Serial Monitor already uses. Falls back from the floodwarning.net proxy to Supabase directly. |
| **Its token, without typing it** | Press **Request a token** on the Pi (or `rpi-alert request-token`, or `request_token = yes` on the SD card): it shows a code and a QR code, an administrator signed in to MegaNet on their phone approves it on the Admin tab, and the Pi starts sending within seconds. Nobody signs in on the Pi and nothing is copied: the Pi makes the token and MegaNet keeps only its hash. |
| **Never loses a reading** | A queue on disk survives restarts and power cuts. No internet: kept and sent later — for days, since it is bounded by the SD card (1 GB by default), not by memory. No clock yet (a Pi has no RTC): held on the monotonic clock and stamped once NTP, a GPS or a battery RTC (Pi 5, or an RTC board) gives the time. |
| **Site surveys** | Leave a Pi at a candidate repeater or base-station site for a day or three, network or not: the **Survey** page says whether it is ready to be left (receivers, location, clock, room on the card, power), tallies every station it hears — good and bad frames, signal, SNR — and, back on a network, what it heard goes to MegaNet as receptions for the Reception Map's **Site surveys** panel to set beside what the network itself received. [docs/survey.md](docs/survey.md) |
| **Reconnects** | USB ports are rescanned every 2 s; a device that hangs up is reopened when it returns (under any `/dev` name); `rtl_sdr` is restarted if it stalls or exits; the Quansheng's DTR is toggled when it goes quiet; systemd restarts the agent, and kills and restarts one whose main loop has hung; the hardware watchdog reboots a hung Pi. |
| **Gets back online by itself** | A Pi that loses touch with MegaNet keeps listening and keeps what it hears — and (0.23) works to get the link back: after two minutes it joins its saved Wi-Fi network again, by name; then renews the connection; at fifteen minutes restarts the Pi's networking; and after 45 minutes reboots the Pi, each reboot in one outage waiting longer than the last (3 hours, 12, a day). It finds out first what kind of trouble it is — no network, a network that passes nothing, a name that will not resolve, or MegaNet itself not answering, in which case it waits — and never reboots during a survey, with a phone on its hotspot, during an update, or a Pi that has not reached MegaNet in a week. Every outage, each step and what brought it back are kept on the card and shown on the Overview, by `rpi-alert recover` and on MegaNet's Base Stations tab. *Overview → Flood-Net → Getting back online by itself* turns the reboot, or all of it, off. [docs/how-it-works.md](docs/how-it-works.md) |
| **What it heard, on the Overview** | 0.25 puts the station names on the waterfall beside the bursts they sent, and adds to the Overview: a board of every station heard this week (today's count, a 24-hour sparkline, the last reading and signal, and the route it came by — straight, or through which repeater, worked out from the frequency and Flood-Net's list of repeaters), with a seven-day signal chart when a station is tapped; the stations that have gone quiet and the nearby repeaters never heard; the Flood-Net link, this Pi's version, the newest release and nightly updates (since 0.40 in the one grid of numbers at the top of every tab); since 0.40, a row per station and a square per hour over the last day, those gone quiet first; how many bursts each receiver reads; and each receiver's noise floor over the day. The board is kept for seven days in `<data>/heard.json`. |
| **Screen, keyboard, mouse** | Plug in a monitor and the dashboard comes up full screen (cage + Chromium); unplug it and the kiosk stops. Everything is settable from it: *Show the settings*, at its foot, unfolds them. |
| **No network at all** | Its own Wi-Fi network comes up after three minutes with none — join **RPi-ALERT-…** from a phone and open `http://10.42.0.1/` — and gives way the moment Ethernet or a known Wi-Fi network is there. |
| **Headless** | The same dashboard on `http://rpi-alert.local/` from any computer on the network, `rpi-alert setup` / `status` / `top` over SSH (PuTTY), or an `rpi-alert.conf` file dropped on the SD card's boot partition. |
| **On an organisation's network** | Four settings (0.24) for a base station on a council's or an agency's own network, each as before until it is set, and each set only on the base station itself: the dashboard kept to one address or off the network (`web.bind`), answering to the name your DNS gives it (`web.hosts`), behind a reverse proxy that gives it HTTPS (`web.behindProxy`), and asking for a login before anything is read (`web.requireLogin`). Every login attempt, accepted or refused, and every change of the password is a line in the log with the caller's address. [docs/configuration.md](docs/configuration.md#the-dashboard-on-a-managed-network) |
| **Managed from MegaNet** | Checks in with MegaNet's **Base Stations** tab once a minute — MegaNet never connects to it — so its health is on one list with every other base station, and an administrator can change its settings, restart it, install updates and read its log from there — and see a waterfall of what its sticks hear, from a spectrum row a stick sent with each check-in. Never the token, where readings go, the web password or SSH keys; `report` or `off` on the Pi narrows or ends it. [docs/remote-management.md](docs/remote-management.md) |
| **A terminal when SSH is not there** | On the Pi's own screen, on the dashboard from the home or office network, and from Flood-Net's Base Stations tab (0.26) — the last two off until the owner turns them on at the Pi. Each opens a login prompt that asks for an account on the Pi and its own password; every session is written down. *Repair SSH* fixes the usual reasons SSH will not start, and says why when it still won't. [docs/terminal.md](docs/terminal.md) |
| **Getting in, years later** | The same maintenance account on every Pi, **`alert`**, with no password: SSH keys only, each a person's, listed on the Pi — from the SD card, a team's GitHub accounts, or MegaNet's team keys. Nobody leaves with the only password. Locked out? `alert_password` on the SD card. [docs/access.md](docs/access.md) |
| **Chirps** | A speaker on the audio jack plays each burst: an SDR's real demodulated audio, or a re-synthesised ALERT burst for radios and ERT-A2s. |
| **GPS** | A USB GPS, when there is one, becomes the base station's location (the only one MegaNet records as exact) and its clock when there is no internet. Until then, a fixed location. |

## Three ways to install

1. **Raspberry Pi Imager** with the RPi ALERT repository (Imager customisation — user,
   Wi-Fi, SSH — works as normal):
   ```
   rpi-imager --repo https://cdomotor-g.github.io/RPi_ALERT/os_list.json
   ```
2. **Download the image** from [Releases](https://github.com/cdomotor-g/RPi_ALERT/releases) and
   write it with Imager's *Use custom* or balenaEtcher.
3. **On a Pi already running Raspberry Pi OS** (Trixie or Bookworm, Lite or Desktop) —
   no reflash:
   ```
   curl -fsSL https://raw.githubusercontent.com/cdomotor-g/RPi_ALERT/main/os/bootstrap.sh | sudo bash
   ```

Then open **http://rpi-alert.local/** (or the Pi's own screen), press **Request a token**,
and approve it from your phone on MegaNet's **Admin** tab after checking the code matches —
scanning the QR code on the Pi opens the request. Set the location. Over SSH: `ssh alert@rpi-alert.local`
with a key you gave it on the set-up page. Details: [docs/install.md](docs/install.md).

> **Why not flash from the web page?** No browser can write a whole SD card — WebUSB
> refuses USB storage and the File System Access API cannot open raw disks, by design.
> So the web page does everything around it: picks the image, starts Imager with this
> repository, and writes the card's settings file straight onto its boot partition (Chrome
> and Edge). A Pi 4/5 with no other computer can use Raspberry Pi's *network install*
> (hold Shift at boot) to flash Raspberry Pi OS Lite, then run the one-line installer.
> More in [docs/research.md](docs/research.md).

## Supported Raspberry Pis

| Pi | Image | RTL-SDR decoding | Screen dashboard | Audio jack |
|---|---|---|---|---|
| 5, 500, CM5 | 64-bit | ✓ several sticks | ✓ | — use HDMI or USB audio |
| **4, 400, CM4** (recommended) | 64-bit | ✓ a few sticks | ✓ | ✓ |
| 3, 3+, CM3 | 64-bit | ✓ | ✓ (1 GB) | ✓ |
| Zero 2 W | 64-bit | ✓ a few channels, close together | — (512 MB) | — USB audio |
| 1, 2, Zero, Zero W | 32-bit | — too slow; radios and ERT-A2 only | — | Pi 1/2 ✓ |

Hardware notes, including the RTL-SDR V4 and power supplies: [docs/hardware.md](docs/hardware.md).
Not a Raspberry Pi? The agent itself runs on any Debian or Ubuntu computer:
[docs/hardware.md](docs/hardware.md#computers-that-are-not-a-raspberry-pi).

## The repository

```
agent/            the RPi ALERT agent (Node.js, no npm dependencies)
  bin/rpi-alert     daemon + command line (status, top, setup, token, config, remote, access, …)
  bin/rpi-alert-access  the root helper for SSH access (the alert account's keys)
  lib/              devices (serial ports, sniffing, drivers, SDR), uplink, token request, remote
                    management, SSH access, clock, history (the graphs' last day), web server
  vendor/meganet/   MegaNet's decoders, verbatim (see SOURCE; scripts/sync-meganet.sh)
  web/              the web page: Overview with its settings folded in, Readings, Bursts, Requests, Log, Survey (qr.js, its QR codes; charts.js, its graphs)
  test/             node --test: real off-air vector, protocol vectors, MegaNet stand-in,
                    pty receivers, a fake rtl_sdr, the whole agent end to end
  scripts/          simulate.sh (a base station with no hardware), sync-meganet.sh
os/               install.sh (Pi or image chroot), bootstrap.sh, systemd units, udev,
                  sudoers, the root helper, kiosk, updater, boot-partition files
build/            build-image.sh — Raspberry Pi OS Lite + install.sh in a qemu chroot
site/             the GitHub Pages set-up page (and the Imager repository, os_list.json)
docs/             install, configuration, remote management, SSH access, hardware, how it works,
                  research, roadmap, bench test
```

## Developing

```sh
cd agent
node --test test/*.test.js       # 170 tests; the pty and serial end-to-end ones need socat, one sshd
scripts/simulate.sh [sticks]     # a simulated base station on http://localhost:8099/ (1–4 RTL-SDR sticks)
scripts/simulate.sh --channels   # …with the first stick on the air on four channels at once
```

Building an image needs Linux with root, `qemu-user-static` (binfmt), `fdisk`, `xz` and
`python3`: `sudo build/build-image.sh [--arch armhf]`. CI builds both and publishes them as a release on a `v*` tag, or from
**Actions → build-image → Run workflow** with a release tag ([.github/workflows](.github/workflows)).

<img src="docs/images/receivers.png" width="49%" alt="A stick's details on the Overview: its tuning, its channels and their MegaNet receiver ids, tuning help"> <img src="docs/images/setup-page.png" width="49%" alt="The set-up page: pick the Pi, write the card, write its settings">

Site surveys: [docs/survey.md](docs/survey.md) ·
How it fits together: [docs/how-it-works.md](docs/how-it-works.md) ·
Settings reference: [docs/configuration.md](docs/configuration.md) ·
MegaNet's Base Stations tab: [docs/remote-management.md](docs/remote-management.md) ·
SSH access: [docs/access.md](docs/access.md) ·
A terminal on the Pi: [docs/terminal.md](docs/terminal.md) ·
What is next: [docs/roadmap.md](docs/roadmap.md) ·
First test on the bench Pi: [docs/bench-test.md](docs/bench-test.md)

## Licence

MIT. The vendored decoders are MegaNet's (MIT); the off-air decoder is a port of
[agmurf/sdr-alert-decoder](https://github.com/agmurf/sdr-alert-decoder) (MIT).
