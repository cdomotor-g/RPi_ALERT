# A terminal on the Pi (0.26)

For the times SSH is not there — a key that was never put on the Pi, a service that will not
start, a network that blocks port 22 — RPi ALERT has a terminal of its own, in three places:

| Where | Who can use it | On by default? |
|---|---|---|
| **The Pi's own screen** (kiosk): the **Terminal** tab, or *Terminal* at the foot of the page | Whoever is at the Pi | Yes |
| **The dashboard**, from another computer | Someone who knows the dashboard's password, on the home or office network | No: `web.terminal = private` |
| **Flood-Net's Base Stations tab**, from anywhere | Flood-Net's administrators | No: `remote.terminal = true` |

Each one opens the same thing: a **login prompt**, as at the Pi's keyboard. To get any further you
need an account on the Pi **and that account's own password** — the user Raspberry Pi Imager made
when the card was written, or `alert` once it has a password (`alert_password` on the SD card,
[access.md](access.md)). The dashboard's password and a Flood-Net administrator's sign-in each get
you only as far as that prompt; neither is ever a way to a shell on its own.

## Turning it on

At the Pi itself — on its own screen, or on the dashboard from the home network with the
dashboard's password set — open **Terminal → Who may open one**:

- **The dashboard from another computer**: *Off* or *On the home or office network*.
- **Flood-Net's administrators may open one**: ticked or not.

Or on the SD card, in `rpi-alert.conf`:

```ini
web_terminal = private      # or off
remote_terminal = yes       # or no
```

or with `rpi-alert config set web.terminal private` and `rpi-alert config set remote.terminal true`.

**Flood-Net cannot turn either on**, and neither can anyone on the dashboard from outside the home
or office network: only the Pi's owner decides who may have a terminal on it.

## The guards

- **A login every time**, as above. Typing a password at the prompt is not echoed and never
  reaches the agent's records.
- **From the dashboard**: only after its own login, only when it has a password set, and only for a
  caller on a private network (10.x, 172.16–31.x, 192.168.x, link-local, IPv6 unique-local). A
  terminal is never offered to the internet, even if the dashboard is reachable from it.
- **From Flood-Net**: only an administrator, only when the base station is in `manage` mode. The Pi
  still never listens for Flood-Net: it is asked at its next check-in, then calls out to
  floodwarning.net to carry the keys and the screen, with a key made for that one session.
- **At most two at once**, at most six opened from one address in ten minutes; each is closed after
  15 minutes without a key and after 4 hours in all.
- **Every session is written down**: who opened it, from where, when it closed and why, in the
  agent's log and on the card in `/var/lib/rpi-alert/terminal/log.jsonl` (the Terminal tab lists the
  latest), with what the screen showed for each of the last 30 sessions. What was typed is never
  kept.

## Back to the Pi's desktop

On the Pi's own screen, **Text console** switches the screen to a text login (the first virtual
console). Ctrl+Alt+F7 — or F1/F2, depending on the image — comes back to the dashboard.

## Repairing SSH

*Overview → This Pi → SSH access → Repair SSH* (or `sudo rpi-alert access set ssh repair`) does what
usually brings a broken SSH back: makes host keys if there are none, makes `/run/sshd`, clears the
failed state, and starts it. If it still will not start, it says why — the error from `sshd -t` and
the last lines of its log — and the Overview shows the same under *Why SSH is not running*.

## Installing a chosen release

*System and updates → Install a chosen release* lists the signed releases from 0.24.1 on and installs
the one you pick, the same way an update does: the agent restarts on it, and the version before is
put back if it does not start. Releases before 0.24.1 are not offered, because their updater cannot
update itself again.

## How it works

`rpi-alert-priv terminal` (root, through the one sudo rule the agent has) runs
`os/libexec/rpi-alert-pty`, which starts `/bin/login` on a new pseudo-terminal with a clean
environment. The agent (`agent/lib/terminal.js`) carries keys in and the screen out; the dashboard
draws it with xterm.js (MIT, kept in `agent/web/vendor/`, nothing fetched from the internet).
