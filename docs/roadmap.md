# Roadmap

What is done is in the [README](../README.md). Next, roughly in order of value:

## Needs hardware (the bench Pi)

- **First run on the bench Pi** — [bench-test.md](bench-test.md): V2 stick off air, then the V4,
  a Quansheng radio, an ERT-A2; unplug/replug and power-cut recovery; the kiosk on a monitor; the
  audio jack.
- **RTL-SDR Blog V4 confirmed** on Trixie's librtlsdr (and on Bookworm with the rtl-sdr-blog build).
  If it needs more than that, the fallback is MegaNet's own `rtlsdr.js` driven through node-usb,
  which already opens the V4 in Chrome.

## First run, the dashboard and the command line

From a review of the set-up page, the dashboard and the CLI (2026-10-07), roughly in order of how
badly each one strands somebody:

- **The headless dead end.** A Pi with no screen, no SSH and no `web_password` on the card makes a
  password of its own and shows it only on the Pi itself (`web-password.js`), so a laptop on the
  network meets a login with no way in. Any one of three fixes unsticks it: write a status file to
  the boot partition once the Pi is up (address, hostname, pairing code, where the password is
  shown); say in the login dialog that `web_password=` on the card sets it; and a captive portal on
  the hotspot, so a phone that joins **RPi-ALERT-…** is taken to the dashboard instead of having to
  know `http://10.42.0.1/`.
- **A dashboard that goes stale and stays stale.** The page updates only over its event stream, and
  the server refuses a stream past 24 in all or 6 from one address with a 503 — after which
  `EventSource` never retries and the page sits on "reconnecting…". Fall back to polling
  `/api/status` when the stream fails. Separately, the page reloads itself after an update only when
  its own Settings started it, so a kiosk keeps running the old page after a nightly or remote
  update: reload when the agent's version changes.
- **Health it collects and does not show.** Disk, load, memory and throttling go to MegaNet in the
  heartbeat but only temperature and under-voltage are on the page. Show them; add a network chip
  that says in words whether there is a link, an address, a route and the internet, instead of the
  Network card's raw `nmcli` output; and split "Could not reach MegaNet" into DNS, route, TLS (often
  a wrong clock) and refused.
- **A support bundle.** One button (and a CLI verb) that downloads the recent journal, the status,
  and the settings with the token, passwords and keys taken out — instead of
  [bench-test.md](bench-test.md)'s `journalctl > file` — plus search and a level filter on the Log
  page. MegaNet's Base Stations tab could fetch the same bundle (see *MegaNet side*).
- **Confirm the actions that can cut you off.** Joining a Wi-Fi network (it can drop the session you
  are using), hotspot *Always on* (it takes the Wi-Fi radio), *Request a new token* while the current
  one works, turning sending or remote management off, and a receiver's *Restart* are one click
  today. A hostname change needs a reboot and does not offer one. Rescan, Test audio and Restart say
  nothing when they finish.
- **Passwords typed where they show.** The Wi-Fi password is typed into the browser's `prompt()`, in
  clear (`agent/web/app.js`): make it a password field in a dialog. `rpi-alert password` echoes what
  is typed while `rpi-alert access alert-password` hides it: hide both.
- **The set-up page's missing keys.** The card file takes the hotspot's name and password, ppm and
  bias tee, `auto_update`, `ssh_from`, `alert_password` and the survey keys (`bootconf.js`), and
  the page writes none of them. Add them under an *Advanced* fold, let the page open an existing
  `rpi-alert.conf` to edit it, and make the web password a step rather than a "recommended" aside.
- **Accessibility.** The status chips are a polite live region rebuilt every 2 s with "· 5 s ago" in
  it, so a screen reader announces them continuously: announce changes of state only. The tabs
  want `tabpanel` and arrow keys; the spectrum and burst plots want axes and a text alternative.
- **The command line.** Per-command `--help` (`rpi-alert sdr --help` reads `--help` as a stick's
  name today); a non-zero exit on an unknown command; `status --json` documented; and the page's
  verbs it lacks — reboot, restart or rescan a receiver, network and Wi-Fi, and updates without
  `sudo rpi-alert-update`.

## Receiving

- **ALERT2 off the air, next steps** — done: every SDR channel tries a burst nothing else read as
  an AirLink frame ([how-it-works.md](how-it-works.md#alert-and-alert2)), worked out from
  [recordings](configuration.md#recordings) of 151.5375 MHz at Test Bench. Left: (1) the decoder
  into MegaNet, so the website's SDR card hears ALERT2 too — it is self-contained (`alert2-air.js`,
  `alert2-fec.js`) and would sit beside `alert-dsp.js`; (2) a channel that only ever carries ALERT2
  still pays for the legacy decode first (45 tries a burst) — learning that, per channel, would
  halve its CPU (measured 2026-10-24 on a PC, the fixture's burst: the legacy decode 288 ms, the
  ALERT2 one 54 ms; at Test Bench the 151.5375 decoder was 53% busy in 240 kHz where a quiet
  channel is 6%, and its legacy decodes read 96 of 1,131 bursts — the rest are the ALERT2 frames); (3) frames longer than the burst gate's 3 s are cut off (none seen yet: the
  longest heard is 349 bytes, 1.9 s); (4) self-reporting stations — 62721 and 62725 send their own
  sensors on 151.500, each report twice 2 s apart — are receptions only: their sensors become
  readings once MegaNet's register maps (station, sensor number) to an ALERT id.
- ~~**A lighter burst decode**~~ — done in 0.16 (*Overview → Receivers → RTL-SDR sticks → Decoder*) and the default
  in 0.17 ([configuration.md](configuration.md#lean-decoder), MegaNet #259). *Compare* ran overnight
  at Test Bench: 14 of 11,628 live bursts read differently (0.12%), lean in 33–34% of the full
  decoder's time. 0.17 also fills the rings a block at a time (a quarter less work between bursts,
  every message the same) and works out a stick's spectrum on its first channel only (another
  sixth on the rest).
- **Both ALERT formats from one stick** — alert-dsp.js decodes one frame format at a time because a
  strong Binary burst makes CRC-valid Enhanced iFLOWS ghosts. A per-burst decision (try Binary, and
  Enhanced iFLOWS only when Binary finds nothing) could make the format setting unnecessary.
- **A channeliser shared by a stick's channels** (#3, MegaNet #259 part 2). *Filtering only around
  bursts* is in 0.18 behind a setting ([configuration.md](configuration.md#between-bursts)): a channel
  asleep between bursts costs a sixth to a twentieth of one filtering all the time; 0.19 cuts its time
  awake a third and adds the *Light* decoder (half of lean's time a burst) with *Compare light*.
  *Check* ran at Test Bench from 4 November 2026 ([what it found](configuration.md#between-bursts)):
  about one reading in 13–19 on the ordinary ALERT channels came from only one of the two decoders,
  and on 151.500 the watched one mostly missed weak bursts just over the squelch — so it stays off
  by default. Next: (1) wake the watch lower than 3 dB under the squelch, or measure the channel
  the way the squelch does (MegaNet's `BurstWatch` first), and check again with 0.19.1's counts;
  (2) make *Check* compare ALERT2 frames too, which it does not yet; (3) *Compare light* at 18
  Test Bench. Then the defaults ([hardware.md](hardware.md#smaller-computers): with them a Pi 3
  carries a whole site, a one-core computer one or two channels). Until then each channel's decoder thread converts and
filters the stick's whole stream on its own (one stick, several channels, is done: see
  [hardware.md](hardware.md#several-channels-on-one-stick)). Since 0.15 a stick takes the
  narrowest window its channels allow, 1.44 MHz joins the windows (MegaNet's four channels: a fifth
  less work than 1.92), and the settings say what each stick will cost the Pi before it is saved —
  but in a wide window the first filter is still most of a channel's work (two thirds of it at
  960 kHz, measured on a PC). CPU is what limits it: at Test Bench
  (a Pi 4 with its kiosk on), a fifth channel on a 1.92 Msps stick put every decoder on the Pi into
  dropping samples — and the stick with the better aerial was the one that needed it (it heard
  ALERT2 on 151.5375 5–15 dB better, and decoded half as many frames again), so a channel had to go
  to the other stick instead. One thread per stick could convert the samples and cut out every
  channel once (a polyphase filter bank), handing each decoder its own 240 ksps stream — a change to
  MegaNet's `alert-dsp.js` first, so the website gains it too. A smaller step there: that first
  filter keeps ±60 kHz flat where the decoder uses ±20 kHz, and a half-band cascade cut to what the
  decoder reads would take roughly a third off a wide window's channel. Measured 2026-10-24 (a PC,
  `AlertDsp.Pipeline` fed noise): a channel in 1.2 MHz costs 5.7% of a core, 2.7% with the first
  FIR taken out, 1.5% in 240 kHz — the FIR is half of it and the per-sample conversion, histogram,
  spectrum ring and mixing every channel repeats are the other half. On Test Bench's Pi 4 the
  bench says 240 kHz 6%, 1.2 MHz 27%, 1.44 MHz 31% a channel; under load each decoder's busy
  share ran about 1.6 times that (152.400 alone, quiet, 0.44 in 1.2 MHz).
- **Strong neighbours in a 240 kHz window** — in its lightest window a stick leans on the
  RTL2832U's own filter, which lets a strong signal 120–300 kHz from the centre fold into the
  window more than the software filter of a wider one would. The planner could keep every known
  frequency (the station register's, the other sticks') from folding onto a channel, as it keeps
  mirror images off them — once a bench capture shows it happening. The same for a zero-IF stick's
  mirror images: the planner keeps a stick's own channels' images off each other, not those of a
  strong signal it does not decode — at Test Bench in 1.2 MHz around 151.935, Brisbane City
  Council's 151.475 (up to 40 dB over the floor, a quarter of the minutes) images onto 152.395, 5 kHz
  from 152.400. MegaNet's Channel by channel (0081) lists what a station hears and the ACMA's
  licences near it: the frequencies to keep clear.
- **Quansheng "rejected" receptions** — re-decode each `BST` line's bits (`Quansheng.scanBurst`) and log
  frames the radio heard but did not report, as MegaNet's Serial Monitor does.
- **Upload MegaNet's station table to a Quansheng radio** from the Overview
  (`Quansheng.buildStationTable` + `uploadCommands`, already in the vendored codec).

## Seeing what the radio hears

- ~~**Transmitter drift per station.**~~ Done in 0.14: every legacy burst's carrier offset goes to
  MegaNet with its reception (`cfo_hz`) — only when the burst was one steady carrier — and a
  repeater's copy of a reading is kept as a reception (`duplicate`, `copy`) rather than dropped, so
  MegaNet can put each burst down to the station or the repeater that sent it (MegaNet's `0077`).
- ~~**Shade a window's outer edges on the waterfall.**~~ Done in 0.15.3 (and on MegaNet's Base
  Stations waterfall): where a stick hears a frequency in its middle, that is drawn; an edge only
  where no middle reaches, hatched, and the tip says why. The planner keeps channels in the middle 80%
  of a stick's window (`USABLE`, `web/sdr-plan.js`) because beyond it the RTL2832U's filter rolls
  off and what lies past the edge folds back in — but the waterfall, the Pi's and MegaNet's, drew
  the whole window alike. At Test Bench (2026-10-26; stick 1 at 151.4565 MHz in 240 kHz), 151.575's
  bursts straddle the window's top edge and wrap round onto its bottom edge, and the waterfall shows
  "packets" on 151.337 that are 151.575's: lit in 2,848 of 2,866 minutes and in none of the minutes
  151.575 was quiet, only the two bins at the very edge where a station's ±5 kHz would light ten,
  and nothing on 151.337 when the same stick had a 960 kHz window around 151.237.
- **Record the next N seconds.** A button (and a CLI verb) that saves a stick's IQ or demodulated
  audio for a bad station, without stopping the agent and running `rtl_sdr` by hand as
  [bench-test.md](bench-test.md) does.
- **A readings table you can search.** Filter by station, channel or receiver; keep the last day
  across a restart (today it is the last 500, in memory); a sparkline per station.
- **Listen from a phone.** Play each burst's audio in the browser, for a Pi with no speaker — the
  clips the speaker plays already exist (`audio.js`).
- **Survey export on the Pi.** The Survey page's tally as CSV and KML, for a site with no network to
  send it from.

## Operating

- **Updates you can see coming, and undo.** Installing from the page exists (Overview → This Pi → System
  and updates → *Check for updates* → *Install*). Missing: an *update available* badge that appears on its own (the Install
  button shows today only when the check's message matches `/is available/`), the release notes
  before installing, a *go back to the previous version* button beside the automatic two-minute
  rollback, and a channel or pinned version settable from MegaNet, so a fleet takes a release a few
  Pis at a time (`update.install` takes no version today).
- ~~**Sign the releases**.~~ Done: the key is pinned from 0.10, and a Pi on 0.10 or later verifies
  each release before installing it ([release-signing.md](release-signing.md)).
- **Settings backup, and an identity that survives a new card.** Export the settings as an
  `rpi-alert.conf` (secrets left out, or asked for) and import one. The host id is derived from
  `/etc/machine-id` (`state.js`), so a replacement card gives every receiver a new MegaNet ingest
  point and splits its history: let the card file carry the id.
- **Read-only root file system** (overlayfs) for sites with unreliable power — SD cards fail when
  written to as power drops. Raspberry Pi OS has it in `raspi-config`; the queue would move to a
  small writable partition.
- **GPS-disciplined time with chrony** (PPS where the GPS has it) instead of the agent's own setting
  of the clock.
- **Getting back online by itself, further** (the keeper, the agent's own watchdog and the
  hotspot's joining by name are done, in 0.23 — [how-it-works.md](how-it-works.md)): send the last
  lines of the *previous* boot's journal with the first check-in after an outage (the Pi's own
  account of a night it spent cut off is in `keeper.json`; NetworkManager's and the kernel's is
  still only on the card); Wi-Fi power saving off for the built-in radio, if the record shows
  dead links; a second saved network (a phone's hotspot) as a way out; a name server of its own
  when the router's stops answering. A watcher on MegaNet's side that reads these records and acts
  on them is MegaNet's [EPIC #288](https://github.com/cdomotor-g/MegaNet/issues/288).
- **Remote management, further** (the Base Stations tab and SSH access are done, in 0.7 —
  [remote-management.md](remote-management.md), [access.md](access.md)): per-station team keys
  rather than one list for the fleet; an alert when a base station goes quiet (now MegaNet's
  [EPIC #214](https://github.com/cdomotor-g/MegaNet/issues/214)); SSH certificates
  signed by MegaNet for short-lived access, if the key lists ever grow unwieldy.
- **Cellular backhaul**: a USB LTE modem through NetworkManager/ModemManager (the udev rules already
  keep ModemManager off the receivers).
- **UPS HAT** status on the Overview. (A battery RTC — a Pi 5's, or an RTC board — is used and shown
  since 0.9: the clock trusts it once NTP or a GPS has vouched for it, [survey.md](survey.md).)
- **Timing a power-up that never learnt the time**, after the fact: what a survey heard in it carries
  its monotonic times, and the network's own readings of the same stations, at the same values, say
  when that was — a match of a dozen frames at one consistent offset would place the lot, where today
  they are dropped.
- **HTTPS** for the web page in the agent itself (self-signed, or via Flood-Net). Since 0.24 a
  reverse proxy on the same computer can give it HTTPS (`web.behindProxy`).
- **On an organisation's network, further** (done in 0.24: the dashboard's address, names, a
  reverse proxy in front of it, a login for everything, every login attempt in the log —
  [configuration.md](configuration.md#the-dashboard-on-a-managed-network)). Left from the same
  review of what an IT security reviewer would ask (November 2026): a door of its own for the
  reverse proxy — a second port on which nothing is ever taken for the base station itself — so
  that it no longer rests on the proxy adding its header on every route; the stricter test of
  "this machine itself" that `web.behindProxy` brings (its own name asked for, from a page of that
  name, no header of a proxy's) as what every base station does, not only one that turned it on —
  0.24 leaves it off as it comes, so that nothing changes on a running Pi, and says in the log when
  it would have made a difference; a limit on wrong passwords
  across addresses, not only for each; `os/install.sh` options (or a second, small installer) that
  leave out the `alert` account and its sudo rule, the hourly key fetch, the cap on the whole
  system's journal and Avahi; the `rtl-sdr-blog` build pinned to a version, or dropped where the
  distribution's own library knows the V4; a web proxy for the agent's own requests (it does not
  honour `HTTPS_PROXY` as shipped); a check-in that says how the base station is without its
  addresses, accounts and key fingerprints; and "this Pi" in the page's and the command's words on
  a computer that is not one.

## MegaNet side

- A `path` prefix of its own (`rpi-alert/`) for Pi receivers, if MegaNet wants to tell them apart
  from browsers at a glance (today they share `serial-monitor/`, which MegaNet's joins and checks
  expect; `detail.app = "RPi ALERT"` already tells them apart).
- ~~An "ingest point" page in MegaNet listing base stations, their receivers and last report.~~
  Done: MegaNet's Base Stations tab (0049).
- ~~**The carrier offset with each reading**~~ Done: on the reception, not the reading — ALERT2
  since 0.13, legacy ALERT since 0.14 — for MegaNet's transmitter-drift finding
  ([MegaNet #217](https://github.com/cdomotor-g/MegaNet/issues/217)).
- ~~**Move `lib/devices/ert.js` to MegaNet's renamed ERT-A2 fields.**~~ Done in 0.14.1: the ERT-A2
  driver reads MegaNet's NHWC-named `alert2.js` (its #209) — no clean-or-bad flag the line does not
  carry, a half-day stamp placed in UTC or local time less each record's hold, a gauge's
  self-report and a test frame as receptions — and `vendor/meganet` is one MegaNet commit again.
- **A burst heard by two receivers.** MegaNet drops a duplicate on address + `reading_ts` + raw
  value, and a legacy ALERT reading's `reading_ts` is this agent's arrival time to the millisecond,
  so two sticks or channels hearing one burst are probably stored twice
  ([MegaNet #232](https://github.com/cdomotor-g/MegaNet/issues/232), which measures it first).
  [how-it-works.md](how-it-works.md) says such a reading is stored once and [survey.md](survey.md)
  says no two receivers time a burst the same; once #232 settles it, make both say what is true.
- **A support bundle from the Base Stations tab**: a remote verb returning the bundle above, under
  the same rules as the other verbs — never the token, a password or a key.
- **A receiver that runs but hears nothing** is MegaNet's to notice
  ([MegaNet #215](https://github.com/cdomotor-g/MegaNet/issues/215)), from what the heartbeat already
  sends — each receiver's decodes and the seconds since it last sent anything. Nothing changes here
  unless that turns out not to be enough.
