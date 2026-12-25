# Remote management: MegaNet's Base Stations tab

A base station with a MegaNet ingest token checks in with MegaNet's **Base Stations** tab
(MegaNet's migration 0049). There, MegaNet's administrators see every base station's health in one
list and — if the base station allows it — change its settings, restart it, install updates and read
its log, without anybody going to site.

## Which way the connection goes

```
 RPi ALERT ──HTTPS, X-Ingest-Token──▶ floodwarning.net /api/db (or Supabase)  ◀── MegaNet's Base Stations tab
           ◀── "next in 60 s" + anything asked                               (an administrator, signed in)
```

**The base station calls MegaNet; MegaNet never calls the base station.** There is no port to open,
no tunnel, nothing listening for MegaNet, and nothing a stranger could connect to. The Pi asks over
the same HTTPS door, with the same ingest token, as its readings — so it works wherever the readings
get out, behind any NAT, firewall or cellular modem — once a minute:

```
POST <endpoint>/rpc/base_station_checkin    apikey · X-Ingest-Token · Content-Profile: meganet
{"payload": {"v": 1, "agent": {"app": "RPi ALERT", "version": "0.10.0"}, "mode": "manage", "idle_s": 60,
             "beat": {…}, "status": {…}, "results": [{"id": 17, "ok": true, "result": …}], "keys_hash": "…"}}
→ {"next_s": 60, "watch": false, "want_status": false, "commands": [{"id": 18, "verb": "log", "args": {"lines": 200}}],
   "keys_hash": "…", "label": "Mt Stuart base"}
```

- The **heartbeat** goes every time — a few hundred bytes: uptime, temperature, load, free memory
  and disk, under-voltage, the clock, what is queued for MegaNet, and each receiver's state, what it
  has decoded and when it last sent anything.
- A **spectrum row** per SDR stick goes with it too — 256 bytes: the strongest each slice of the
  stick's band was since the last check-in, in half-dB steps over the stick's noise floor. It is the
  spectrum the decoders already work out once a second, so it costs the Pi nothing, and MegaNet
  stacks the rows into a waterfall on the Base Stations tab: a minute a row normally, five seconds
  while an administrator has the base station open. The spectrum is a few short looks a second, so
  a burst between them can be missed by it; MegaNet marks the bursts the Pi decoded on top.
- The **whole status** goes when something in it changed, every quarter of an hour, and when an
  administrator opens the base station: the receivers and their settings, the uplink, the clock,
  where it is, the software and its update state, who may log in over SSH (fingerprints and
  comments, never a key), and the settings — less the ingest token (not even masked) and the web
  password. Since 0.23 it also carries **`recovery`**: what the Pi does by itself when it loses
  touch (`mode`: full, network or off), and the last five times it did — when the link was lost
  and came back, what kind of trouble it found (`no-network`, `dead-link`, `names`, `agent`,
  `far-end`), each step it took and whether it worked, and what brought the link back (`how`:
  a step's name, `power` when somebody switched the Pi off and on, or null when it came back by
  itself). A check-in cannot be made while the link is down, so this is always the story told
  afterwards.
- MegaNet's answer says when to check in next: a minute normally (± 10 %, so a fleet started by one
  power cut does not check in in step), **every five seconds while an administrator has this base
  station open** (MegaNet stops asking for that three minutes after they close it), and at once
  after doing something, to deliver the answer.

## What MegaNet may ask

Only these, each done once — MegaNet hands a request over once, and the Pi remembers which it has
done — and each written in the Pi's log and on its web page:

| Request | |
|---|---|
| `status` | send the whole status now |
| `log` | the last 1–400 lines of the agent's log |
| `config.set` | change settings, through the same checks as the web page. **Never** the ingest token, the endpoints, the API key or the station register's address (only `meganet.enabled` and `meganet.receptions` of the MegaNet settings), the web page's password or port, where it listens or who it lets in (`web.*`), or `remote.*` — MegaNet cannot widen its own reach. And a stick's frequency correction changes only when the patch says so (0.15.2): `receivers.sdrDevices` is replaced whole, so each stick's correction is worked out before and after — as `devices/sdr.js` finds it: its entry by key, else a 0.4 entry by its serial, else the shared one — and a patch that would change one without giving that stick a `ppm` (or changing the shared one it already followed) is refused, naming the stick and what it would have lost. A patch written by hand gives `ppm` in the entry of every stick with a correction of its own — the same to keep it, another to change it. A stick that loses its correction goes on decoding, and every carrier it measures is off by it |
| `device.restart`, `device.rescan`, `device.forget` | restart a receiver; look for receivers; forget an unplugged one |
| `send-now`, `stations.refresh` | send what is queued now; download the station register again |
| `agent.restart`, `reboot` | done once the answer has reached MegaNet (or after a minute, if it cannot) |
| `update.check`, `update.install`, `update.auto` | check for, install, and schedule updates — the same installer as the web page, which puts the old version back if the new one does not start, or cannot update itself again. The status says which channel the station is on (`update.channel`: `stable`, or `beta` for test releases); the channel is set only on the station itself. On the beta channel the status also carries `update.checks`: `{ version, at, since, result: pass/fail/waiting, items: [{ key, ok, say }] }`, the station's own checks of decoding, posting, its updater and its dashboard (0.29) |
| `access.sync` | fetch the SSH key lists again |
| `terminal.open` | 0.26: a terminal ([terminal.md](terminal.md)) — only when the Pi's owner turned `remote.terminal` on at the Pi. The Pi calls out to floodwarning.net to carry it, with a key made for that one session, and what opens is a **login prompt**: getting further needs an account on the Pi and its own password. Every session is written down on the Pi |
| `recordings`, `recording.get` | the bursts kept as IQ ([configuration.md](configuration.md#recordings)): the newest 100, and one file a piece at a time — `{ file, offset }` answers `{ size, offset, length, b64 }`, at most 43,000 bytes, so each piece fits one check-in's answer. Read-only, and only those files. (MegaNet's administrator request function, `base_station_verb_check()`, does not offer these two yet: they are asked for through the request queue directly) |

Nothing else: no shell but a terminal the owner allowed (and its login), no files but its own recordings, no SSH keys through a request (the team key list is a separate path: see *Security, in one place*), and nothing secret in either direction. A request
for anything else is answered *"this base station cannot …"*. Not a power-off: a Pi on a hill that
was told to shut down needs someone to drive there.

MegaNet keeps its own checks too: only an administrator can ask, only these verbs, at most 20
waiting per base station, and a request not collected within ten minutes expires rather than
running hours later.

## How much MegaNet may do — the Pi decides

`remote.mode`, set on the Pi only:

| | |
|---|---|
| `manage` (default) | health, and the requests above |
| `report` | health only; anything asked is refused (by MegaNet, and by the Pi too) |
| `off` | no check-ins at all. Switched off while running, it says so once, so MegaNet shows "turned off" rather than a station that went quiet |

Set it on the web page (**Overview → Flood-Net → What Flood-Net may do here**), with `rpi-alert remote manage|report|off`,
or with `remote_management = …` in `rpi-alert.conf`. `remote.idleS` (30–900 s, default 60) is how
often to check in when nobody is watching.

The web page shows the state ("checking in, last 20 s ago as *Mt Stuart base*"), a chip in its header
while an administrator has the base station open, and the last things asked with what became of each.

## What it costs the base station

One small HTTPS request a minute from the agent's main thread; the decoding runs in worker threads
of its own and never waits for it. The heartbeat and status are built from what the agent already
holds; the update and SSH state are asked of the root helper once a quarter of an hour. A MegaNet
that does not have the Base Stations tab yet (no migration 0049) is asked again an hour later, and
a refused token every fifteen minutes. Readings never wait on any of it.

## Security, in one place

- Nothing listens. The Pi's web page is still the only thing on the network, as before.
- The ingest token authenticates the Pi to MegaNet, as for readings; TLS authenticates MegaNet to the
  Pi. A request can only come from a MegaNet administrator (the database refuses anybody else).
- Someone who got into MegaNet could do what its administrators can: the requests above, on base
  stations set to `manage`. They could not get the token, redirect the readings, set the web page's
  password, turn management back on, or run a command through a request. A terminal, where the owner
  allowed one, stops at the Pi's login prompt. `report` or `off` on the Pi takes even that away.
- **Team SSH keys are the exception, and an administrator can add one.** A MegaNet administrator
  keeps a list of public keys on the Base Stations tab. A Pi whose owner turned on `meganetKeys`
  (off unless chosen) fetches that list as root, never pushed to it, and writes it into the `alert`
  login's keys. `alert` has passwordless sudo, so a listed key is a root-capable login from the
  private networks ([access.md](access.md)), or from anywhere if `ssh_from = any`. A Pi that has not
  opted in takes nothing. The Pi checks the list's hash at each check-in and fetches it again hourly,
  and `access.sync` makes it fetch at once.
- **`meganetKeys` is the only off-switch for that list.** `remote.mode` of `report` or `off` stops
  requests and terminals, but not the key fetch: a changed list is still taken while `meganetKeys`
  is on. To stop a Pi taking MegaNet's keys, turn `meganetKeys` off at the Pi.
