# How it works

```mermaid
flowchart LR
  subgraph Pi[Raspberry Pi — RPi ALERT]
    direction LR
    scan[device manager<br/>sysfs scan every 2 s] --> ps[port sessions<br/>open · sniff · reconnect]
    ps --> q[Quansheng driver<br/>quansheng.js]
    ps --> e[ERT-A2 driver<br/>alert2.js]
    ps --> g[GPS driver<br/>serial-gps.js]
    scan --> sdr[SDR session<br/>rtl_sdr supervisor]
    sdr --> w[a worker thread per channel<br/>alert-dsp.js Pipeline · alert2-air.js]
    q & e & w --> agent[agent<br/>time · name · show · play]
    g --> clock[clock<br/>NTP / GPS]
    g --> agent
    agent --> up[uplink<br/>queue on disk]
  agent --> rm[remote<br/>check-in, once a minute]
    agent --> web[web server :80<br/>dashboard · API · SSE]
    agent --> audio[aplay<br/>chirps]
  end
  up -- "HTTPS + X-Ingest-Token" --> mn[(MegaNet<br/>ingest_http · report_ingest_point · report_receptions)]
  rm -- "health out, requests back" --> mn
  web --> kiosk[cage + Chromium<br/>on a monitor]
  web --> lan[browsers on the LAN]
```

## The operating system

RPi ALERT is **Raspberry Pi OS Lite** (currently Trixie) with the agent installed by
[`os/install.sh`](../os/install.sh) — the same script that installs it on a running Pi. Nothing
of Raspberry Pi OS is replaced, so kernels, firmware, Wi-Fi drivers and security updates come from
Raspberry Pi as usual, and Raspberry Pi Imager's customisation (cloud-init) works unchanged.
"Lightweight" here means Lite (no desktop) plus only what the base station uses: Node.js, `rtl-sdr`,
ALSA utilities, Avahi, and — only for the screen — `cage` (a single-app Wayland compositor) and
Chromium. The image turns off Bluetooth and triggerhappy, and caps the journal at 64 MB.

| Piece | What it is |
|---|---|
| `rpi-alert.service` | The agent, as user `rpi-alert` (groups dialout, plugdev, audio, video), port 80 through `CAP_NET_BIND_SERVICE`. `Restart=always`. A main loop that hangs is killed and restarted after three minutes (0.23): the agent asks systemd for a watchdog itself (`WATCHDOG_USEC=` over the notify socket, `NotifyAccess=all`) and feeds it every half minute — so where the message cannot get through, no watchdog is armed, rather than one that kills a healthy agent. |
| `rpi-alert-boot-config.service` | Applies `rpi-alert.conf` from the boot partition before the agent starts — or, where no boot partition holds one (0.24), root's `/etc/rpi-alert.conf`. |
| `rpi-alert-kiosk.service` | cage + Chromium on tty7, started and stopped *by the agent* as a monitor is connected and disconnected (`/sys/class/drm/*/status`), so a headless Pi spends no memory on it. |
| `/opt/rpi-alert/libexec/rpi-alert-priv` | The only thing the agent may run as root (sudoers): a fixed list of verbs — kiosk, reboot, Wi-Fi, hostname, time zone, set the clock from GPS, updates, SSH access status and settings — each argument checked. |
| Files root touches | `/etc/rpi-alert` and `/var/lib/rpi-alert` belong to the agent's user, so root — the SD card's settings at boot, the installer, `sudo rpi-alert` — reads and writes there only through [`safe-fs.js`](../agent/lib/safe-fs.js): never through a link, always a fresh file renamed into place. What root alone reads is root's: the Bluetooth GPS's settings in `/etc/rpi-alert-btgps.conf`, the update's outcome in `/var/lib/rpi-alert-update/status.json` (readable by all; the agent reads it itself). |
| `alert`, `rpi-alert-access` | The maintenance account — the same on every Pi, SSH keys only, sudo — and the root helper that keeps its key list (from the SD card, GitHub accounts, MegaNet's team keys); `rpi-alert-access.timer` refreshes the fetched lists hourly. [access.md](access.md) |
| The hotspot | The Pi's own Wi-Fi network for a phone where there is no other ([`hotspot.js`](../agent/lib/hotspot.js)): a NetworkManager access point, `rpi-alert-hotspot`, the Pi at 10.42.0.1 with NetworkManager's DHCP, WPA2 with a password made on the Pi. In *auto*, up after three minutes with no network and down the moment Ethernet or a Wi-Fi network is connected; one radio cannot host and look at once, so with nobody on it it steps aside every ten minutes for a minute and a half to let NetworkManager join a network it knows. Read every 20 s without root (`nmcli`, `iw`); only up and down go through the root helper. Stepping aside is not only waiting (0.23): the helper's `wifi-rejoin` looks at what is in the air and joins a saved network by name — NetworkManager left to itself stops trying a network after some failures. |
| The keeper | Getting back in touch with MegaNet by itself ([`keeper.js`](../agent/lib/keeper.js), `recover.mode`). Every half minute: has any MegaNet door answered ([`meganet.js`](../agent/lib/meganet.js) — any HTTP answer, a refusal included, says the path is there)? When none has for two minutes it asks itself with one small request — and if that is answered there is no outage, only a slow or failing database, which is waited out, not hurried (0.23.1) — then finds out what kind of trouble it is — NetworkManager's state, a TCP connection to an address by number, or to MegaNet's own door (is the internet there?), a name lookup, and `curl` from outside the agent — and works up a ladder: **no network** → `wifi-rejoin` at 2 min and every 10 (the hotspot's own when it is up); **a network that passes nothing** → `net-reconnect` at 5 min and every 15; either → `net-restart` (NetworkManager) at 15 min and every 2 h, then **`reboot`** at 45 min — in mode `full` only, only a Pi that reached MegaNet in the last week, never in a survey, with a phone on the hotspot or during an update, and each reboot in one outage after a longer wait (45 min, 3 h, 12 h, a day), counted on the monotonic clock so a corrected wall clock moves nothing. **The internet there but the name not found** → renew, then restart networking, never a reboot. **Another program reaches MegaNet and the agent does not** → the agent restarts itself (10 min, 30 min, 2 h). **The internet there and MegaNet silent** → nothing. Everything seen and done is in `<data>/keeper.json` across reboots — each outage, each step, what brought it back, and whether somebody power-cycled it — for the Overview, `rpi-alert recover` and MegaNet's status (`recovery`). |
| udev / modprobe | RTL-SDR permissions, USB autosuspend off for receivers, ModemManager kept off serial receivers, DVB-T driver blacklisted. |
| Hardware watchdog | `RuntimeWatchdogSec=15`: a hung Pi reboots itself. It does nothing for a Pi that runs and has only lost its network — that is the keeper's, above. |
| `/etc/issue.d`, `/etc/profile.d` | The console and SSH logins say where the dashboard is. |

## Finding receivers, and finding them again

Every two seconds the device manager lists `/dev/ttyACM*`, `/dev/ttyUSB*` and any extra ports, with
their USB ids from sysfs and their `/dev/serial/by-id` names, and the RTL2832U sticks on the USB bus.

- **A new serial port** gets a session. Its identity is its by-id name (vendor, model, serial
  number), so it is the same receiver — with the same MegaNet receiver id — however the kernel
  numbers it, across replugs and reboots.
- **What is it?** Settings first (a per-port override), then the USB id (36B7 is the Quansheng
  ALERT firmware), then **what it sends** ([`sniff.js`](../agent/lib/devices/sniff.js)):
  `ALERT2A,` lines or `ALERT2` binary frames → ERT-A2; `HDR/DEC/BST/STA/EVT` records or
  `ALERT,<id>,<value>` lines → Quansheng; `$GPGGA`/`$GNRMC` → GPS. On a USB-serial adapter, line
  noise (non-text bytes, no line ends) moves it to the next speed (9600 → 38400 → 115200 → …);
  silence does not — an ERT-A2 can be quiet for an hour. The bytes that identified the device are
  handed to its driver, so the first reading is not lost.
- **Serial I/O** is plain Node: the tty is opened non-blocking, configured with `stty` while held
  open, and polled — no native module to build, and nothing that can wedge a thread. A read that
  returns 0 bytes, EIO or ENODEV is a hang-up. HUPCL means closing drops DTR and reopening raises it,
  which is how the Quansheng's DTR is toggled.
- **Lost a device?** The session closes the port and retries (1, 2, 5, 10, 30 s) while the device
  node exists; once it is gone the session waits, and the scan reopens it the moment it reappears.
- **RTL-SDR**: `rtl_sdr` streams u8 IQ to the agent, which hands it to a worker thread running
  MegaNet's `AlertDsp.Pipeline` (channeliser, burst gate, decode, spectrum, FM audio) — one for each
  channel the stick listens on, every one fed the same stream and set to its own channel's offset
  from where the stick is tuned. So one stick decodes every channel in its slice of the band at
  once, each a receiver of its own (its own MegaNet receiver id, counts, gate, squelch and format),
  and a burst on one channel never waits for a decode on another: they run on separate cores.
  [`sdr-plan.js`](../agent/web/sdr-plan.js) picks the window (the sample rate) and the centre — the
  narrowest window that holds the channels, or the one set, and the centre that keeps the DC spike
  and every mirror image furthest from all of them (or where the stick is tuned now, while that
  still holds them, so a channel added or taken away retunes nothing). Every channel's decoder works
  through the whole window, so its width is the stick's cost: the agent measures a channel's cost at
  each window on its own Pi ([`sdr-bench.js`](../agent/lib/devices/sdr-bench.js)) and each decoder
  thread's load as it runs, and the settings page plans with both. Ten seconds with no samples kills `rtl_sdr`; any exit
  restarts it (2 s doubling to 30 s) while the stick is present. A decoder that falls behind drops
  input rather than memory.
- **Which stick is which** ([`state.js`](../agent/lib/state.js)): every stick seen is remembered in
  `/var/lib/rpi-alert/state.json` with what it says it is (USB ids, maker, model, serial) and its USB
  port (`1-1.3`), and each scan matches what is plugged in against that — same stick in the same
  port; else the same kind of stick that is missing, moved; else a new stick — never against what
  else is plugged in, so a second stick neither renames nor restarts the first even when both say
  they are serial `00000001`. Each has its own receiver id and its own settings
  (`receivers.sdrDevices`, by key); each of its more channels has the stick's id and its frequency
  (`rpi-<host>-sdr1-151.525`), so it keeps its id whatever other channels come and go. An unplugged
  stick stays listed until it returns or is removed.
- **Pointing `rtl_sdr` at it** ([`rtl-index.js`](../agent/lib/devices/rtl-index.js)): `-d` takes a
  serial or a device number, and librtlsdr numbers the sticks in libusb's order — udev's device-path
  order, reversed, since libusb puts each device it finds at the head of its list. The agent uses
  the stick's serial when no other stick has it and `rtl_sdr` cannot read it as a number (it tries
  `strtol(…, 0)` first: `00000001` is device 1); otherwise the device number it predicts, narrowed by
  the device list `rtl_sdr` prints and by what it has already learnt. Once samples flow it reads
  which `/dev/bus/usb/BBB/DDD` node the process holds (`/proc/<pid>/fd`): the wrong stick is closed
  and the right number used; a number that was busy is another stick's, so the next is tried. A
  running `rtl_sdr` keeps its stick when others come and go.

**Each burst's carrier** ([`carrier.js`](../agent/lib/devices/carrier.js)). An FM burst's
discriminator output swings either side of its carrier's offset, so its trimmed mean over the
middle of the burst is that offset, to a few tens of Hz. The two halves are measured too: more than
60 Hz apart is two transmitters in one burst (a repeater keying up as its station lets go, holding
the squelch open across both), and such a burst is sent with `cfo_split` (the halves) and no
offset. Otherwise the offset goes with each of the burst's receptions as `cfo_hz` — for the stick's
own ppm (tuning help) and for MegaNet's transmitter drift. The decoder takes the same reading again
within ten seconds as a repeat; when that repeat is another burst, it is another transmitter's copy
— a repeater's, on its own carrier — so it is sent as a reception (`duplicate: true`, `copy`: how
many came before) though never as a reading again. A decode window reaches 0.4 s or more past its
burst, so a station keying up a moment later can be read in it too: the decoder gives each reading
the times its frames start, and a burst's carrier goes only on readings whose frames start inside
the burst itself — and only such a repeat is a copy. MegaNet puts each burst down to the station or
the repeater that sent it from those.

## ALERT and ALERT2

| | Legacy **ALERT** | **ALERT2** |
|---|---|---|
| On air | 300-baud AFSK on narrowband FM | 4800 bps NRZ, root-raised-cosine shaped, on FM (AirLink 1.1); TDMA slots |
| Frame formats | ALERT Binary (no check), Enhanced iFLOWS (CRC-6), ALERT ASCII | MANT PDUs (source, path of repeaters) carrying ALERT concentration: a time stamp + 4-byte records; every block Reed–Solomon checked |
| Heard by | RTL-SDR (decoded on the Pi, every channel in the stick's slice at once), Quansheng radio (decoded on the radio) | RTL-SDR (decoded on the Pi, any channel: a burst the legacy decoder reads nothing in), ELPRO ERT-A2 (decoded on the receiver) |
| Reading | `protocol: "alert"`, format shown as ABF / EIF / ASCII | `protocol: "alert2"` |

Both carry the same 13-bit ALERT address and 11-bit value, which is why MegaNet stores them in one
table.

**ALERT2 off the air** (`lib/devices/alert2-air.js`, `alert2-fec.js`). In a channel's worker, a
burst the legacy decoder read nothing in (no reading, repeat or shadow; 100 ms or longer) is tried
again, off the same window: the burst's carrier from where its power is, mixed down to 48 kHz,
±7 kHz, an FM discriminator and a matched RRC filter (β 0.96); the 80-bit sync, 0xEB90B433AAAA
then 0x352EF853, either way up (an FC0013 stick's channel arrives inverted); the bit clock that
opens the eye widest, first over the sync and first block and then over the whole frame. The first
block (24 bytes and 16 of Reed–Solomon parity, convolutionally coded on its own) holds the length;
the follow-on blocks of 32 bytes are one coded stream. Rate-½ k=7 convolutional code (0x6d, 0x4f),
Viterbi with soft decisions; Reed–Solomon over GF(256) of 0x187, roots α^(11·(112+i)), 8 errors a
block; the x^17+x^3+1 self-synchronising scrambler, started afresh each block. A frame decodes or
it does not — there is no guessing. Several frames in one burst (back-to-back TDMA slots) are each
read. Then `alert2-readings.js`: each record a reception (with its source and repeater path), and
a reading once — a network relays a PDU along several paths, so the same record comes two, three,
four times. Timed by its PDU's stamp, seconds since 00:00 or 12:00 UTC, less the seconds the record
says it was before it — a PDU delivered late included, once the network's fresh PDUs have shown
which clock it keeps. A PDU on another port is a reception only, with what it says: a station
reporting its own sensors (self-reporting — a sensor number, a format byte and a value each, as
stations 62721 and 62725 do on 151.500 at Test Bench) names no ALERT id, so it cannot be a reading
until MegaNet's register says which sensor is which. It takes 0.1–0.2 s a burst on a PC, a few times that on a Pi 4. A frame
longer than the burst gate's 3 s is cut off and not read.

## A reading's life

1. A driver decodes it (alert_id, value, protocol, format, signal, the frequency it was heard on,
   the raw line).
2. **Time.** A live reading is timed by its arrival (as MegaNet's Serial Monitor does) — except an
   ALERT2 frame, which carries its own stamp — seconds into the half-day, put on the half-day nearest
   its arrival in UTC or local time (an ERT-A2's and off the air alike), less each record's own offset). If the Pi's clock is not yet trusted (no NTP
   since boot, no GPS), the reading is **held** with a CLOCK_MONOTONIC stamp and this boot's id,
   and timed when the clock is trusted: `now − (monotonic now − monotonic then)`. One held across a
   reboot that never saw a good clock cannot be placed and is dropped (counted, logged).
3. **Named** from MegaNet's register, read from its database and cached: asked about once an hour
   whether it has changed, taken whole when it has and at least once a day, with the website's
   `stations.json` standing in where the database has not been reached. The station(s) carrying
   that address, nearest first when the Pi's location is known. An ALERT2 transmitter goes by its
   own ID: the station with that `alert2_station_id`, else the name on the ALERT2 time slot sheet,
   else the number.
4. **Shown** (dashboard, SSE), **played** (live audio or a re-synthesised burst), **queued**.
5. **Sent**: every 5 s (sooner when 500 wait), one receiver and protocol per batch, ≤ 1,000:
   ```json
   POST {endpoint}/rpc/ingest_http
   apikey: sb_publishable_…   X-Ingest-Token: mgn_…   Content-Profile: meganet
   {"payload": {"source": "serial", "protocol": "alert", "path": "serial-monitor/rpi-3f9a1c2e-qs1",
                "frame": "DEC,1041,…", "readings": [{"alert_id": 2088, "reading_ts": 1790843886000, "value_raw": 143,
                                                     "freq_mhz": 151.5, "rssi_dbm": -97.5, "snr_db": 21.5}]}}
   ```
   Each reading says **how it was heard** (MegaNet `0050`), which the Message Log shows as its Freq,
   Signal and SNR columns: `freq_mhz` — the channel's frequency for an RTL-SDR, the radio's own
   `FREQ_MHZ` for a Quansheng once it has said it; `rssi_dbm` from a radio or an ERT-A2;
   `level_dbfs` from an RTL-SDR, which is not calibrated in dBm; and `snr_db`, the signal over the
   receiver's noise floor, from both. A field the receiver did not give is left out, never sent as
   null, and MegaNet never refuses a reading over one.
   MegaNet deduplicates on address + time + raw value, so retrying is always safe. An ALERT frame
   carries no time, so each receiver times it on arrival and the copies of one burst — direct, through
   a repeater, through an ALERT2 concentrator, at another base station — land seconds apart; for an
   ALERT address MegaNet takes the same address and value within 8 s either side as the same reading
   (its migration 0096). So a reading heard by two receivers, or on two channels, is stored once with
   every path — and with the frequency and signal of the copy stored first. 200 → done. 401/403 → the token is refused:
   stop, keep everything, say so, resume the moment a new token is saved. 400 → this agent misread
   the contract: drop the batch, log it. Anything else or no answer → keep, back off 10 s doubling
   to 5 min. Endpoints: the floodwarning.net `/api/db` proxy first (it gets through networks that block
   `*.supabase.co`), then Supabase directly; the one that works is remembered.
6. **The queue** (readings, receptions, held readings) is on disk in `/var/lib/rpi-alert/queue/`,
   one directory each, as segment files of a thousand items a line each, only ever appended to: what
   arrives is written two seconds later, what has been sent is noted in an `.ack` file beside its
   segment, and a segment all sent is deleted ([`spool.js`](../agent/lib/spool.js)). Memory holds
   the newest segment and the ones being sent from — a few thousand items, whatever the backlog — so
   days with no network cost the card, not RAM: about 450 bytes a reception and 220 a reading,
   bounded by `meganet.queueMb` (1 GB) and 256 MB of the card kept free, the oldest dropped (and
   counted) past either. A segment still open when the power went is closed as it stands, a line cut
   short in it skipped. A backlog goes in batches of 1,000, halved (down to 100) after a batch fails —
   a long backfill can meet the database's statement timeout — and doubled again after one goes.

Alongside, each receiver **describes itself** to `report_ingest_point` (on start, on any change,
and every 15 minutes): its point id `rpi-<host>-<qs|ert|sdr><n>`, name, kind, device detail
(firmware, tuner, frequency, format…) and location, with its source — `gps` (exact) or `manual` /
`station` (approximate, as MegaNet's constraint requires). And **every frame heard** — good, bad,
bit-flip shadows, undecoded bursts — goes to `report_receptions` with RSSI or level and position:
the raw material of MegaNet's Reception Map.

## Getting the token

A base station needs an ingest token before MegaNet will take its readings, and it **asks for
one** rather than having one typed into it (MegaNet's device grant, its migration `0048` — the
way a television signs in to a streaming service):

1. *Request a token* (dashboard, `rpi-alert request-token`, or `request_token = yes` on the SD
   card): the agent draws `mgn_` + 64 hex characters from the kernel's random number generator and
   sends them to `request_ingest_token` in `X-Ingest-Token` — the header every later call carries
   — with the base station's name and what is plugged in. MegaNet keeps only the hash and answers
   with a code, `WDJB-MJHT`, good for half an hour.
2. The Pi shows the code and a QR code of `https://floodwarning.net/#pair=WDJB-MJHT`, which opens
   MegaNet's Admin tab on that request.
3. An administrator signed in to MegaNet anywhere checks the code and presses *Approve*. The agent
   asks `ingest_token_request_status` every five seconds; on `approved` the token it made becomes
   `meganet.token`, and the queue goes. On `denied` or `expired` it says so (and, asked to keep
   asking, makes a new token and a new request). With no answer at all it keeps asking, slower —
   only MegaNet can say a request is over.

The token never leaves the Pi except in the header it always travels in, nothing secret is shown
or typed, and the code only says which request is this one — which is why the administrator
checks it: anyone can ask, and the code is how they know they are approving the Pi in front of
them. Until approval the token waits in `/var/lib/rpi-alert/token-request.json` (0600), so a
restart carries on asking.

## Clock

A Pi has no battery clock (a Pi 5 can have one) and boots at the time it last shut down. The agent
trusts the clock when systemd-timesyncd says it is synchronised
(`/run/systemd/timesync/synchronized`, or `timedatectl`'s NTPSynchronized), or when a GPS gives a
time it can believe (and then also sets the system clock, at most every ten minutes), or — with
neither — when a **battery RTC** can be believed: a Pi 5 with its
RTC battery, or an RTC board (DS3231 and the like) on a Pi 3 or 4. That is an RTC seen to agree
with NTP or a GPS to within two seconds in the last 60 days, that reads no earlier than the last time
the agent knew the time to be right (one that lost its time starts again from 1970, or from where it
stopped). While NTP or a GPS is trusted the agent keeps the RTC set (`hwclock --systohc`, through
the root helper) and remembers both in `/var/lib/rpi-alert/clock.json`. It is what lets a site
survey with no internet and no GPS time what it hears across a power cut. The Quansheng radio's own
clock is set from the Pi's once it is trusted.

Where systemd does not run the computer — a container, whose host keeps the time — there is nobody
to ask, and the clock is taken to be right. Since 0.24 that holds when systemd's tools are installed
there too (no `/run/systemd/system`): before, `timedatectl` was found, could only fail, and every
reading was held for a clock nobody would vouch for. `RPI_ALERT_ASSUME_CLOCK=1` says the same by
hand.

A GPS's time is believed only when it is plausible, because a receiver can be wrong (GPS
week-rollover bugs read about 20 years back) or a device on a serial port can lie. The sentence must
carry its checksum and a valid fix, with every date and time field in range; the time must not be
before 2025 or before the last time the agent knew the time to be right (it does not run backwards),
nor more than 400 days past it; it must be within five minutes of network time or a trusted RTC
when there is one; and it must say the same three times in a row, to two seconds — a full minute of
that before it moves the clock by more than a day (a Pi powered off for a week, then out on a hill
with only its GPS, still gets the time, a minute later). Otherwise the agent waits for NTP, logs
why, and the web page shows **GPS time not used** with the reason. The root helper sets the clock
only between 2025 and 2099, and never while NTP has the time.

## Remote management

Every minute the agent checks in with MegaNet's Base Stations tab (`base_station_checkin`, MegaNet's
0049) through the same door and token as the readings: a heartbeat, the whole status when it
changed, and the answers to what was asked last time; MegaNet answers with when to check in next
(every five seconds while an administrator has this base station open) and anything asked — from
a fixed list: settings but never the token, the endpoints, the web password or what MegaNet may do;
restarts; updates; the log. Nothing listens for MegaNet. [remote-management.md](remote-management.md)

## Security

- The agent is not root. Root actions go through one helper with a fixed verb list.
- Nothing listens but the web page. MegaNet's Base Stations tab is reached by the Pi checking in,
  and may only ask for a fixed list of things (`remote.mode` on the Pi narrows or ends it).
- SSH: one maintenance account, `alert`, keys only, each key a person's; keys come only from the SD
  card, `sudo`, or lists root fetches (GitHub, MegaNet's team keys) — never through the web page or
  the agent — and fetched keys work from private networks only. [access.md](access.md)
- The ingest token lives in a 0600 file owned by the agent and is never sent back out by the API.
  It is made on the Pi (when it asks MegaNet for one) and MegaNet only ever stores its hash.
- The web page: the Pi's own screen and shell are trusted; from the network, a password once set
  (scrypt-hashed; sessions are HttpOnly SameSite=Strict cookies; changes must be JSON — which a
  cross-site form cannot send — and same-origin). Wrong passwords are counted for each address: from
  the fifth, that address is locked out, for longer each time, up to a quarter of an hour; there is
  no limit across addresses. Every login attempt, accepted or refused, and every change of the
  password is a line in the log with the caller's address (0.24).
  It is plain HTTP on the local network, like any router's set-up page; do not expose port 80 to
  the internet.
- On an organisation's network (0.24), four settings, each as before until set and each set only
  on the base station itself: `web.bind` keeps the web page to one address, or off the network;
  `web.hosts` names it; `web.behindProxy` puts it behind a reverse proxy that gives it HTTPS, and
  stops what the proxy passes on being taken for the Pi's own screen — as long as the proxy adds
  its header to every request, which has to be checked once from another computer;
  `web.requireLogin` asks for a login before anything is read. What the proxy must do, and how
  wrong passwords are limited: [configuration.md](configuration.md#the-dashboard-on-a-managed-network).
- "The Pi itself" is any request from the computer's own address. On a computer where somebody
  browses the web, `web.behindProxy` belongs on even with no proxy: it is what stops a web page in
  that browser being taken for the Pi's own screen ([hardware.md](hardware.md#computers-that-are-not-a-raspberry-pi)).
- A token is a credential for the whole network's write access (MegaNet's docs say so). Revoke it on
  MegaNet's Admin tab the day the Pi leaves your control.

## Why Node.js, with no npm dependencies

MegaNet's decoders are JavaScript, and three of the four already run under Node (MegaNet's own tests
do it). Running them verbatim means the Pi cannot drift from the website. Everything else — serial
ports, HTTP, the web server, workers — is Node's standard library, so an install is a file copy plus
`apt install nodejs`: nothing to compile on a Pi, nothing to break on an upgrade.
