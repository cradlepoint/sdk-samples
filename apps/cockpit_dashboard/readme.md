# Cockpit Dashboard

A 3D starship cockpit that shows your router's live status. You sit at the helm with screens, gauges and controls all around you, and stars stream past the windows faster as WAN traffic goes up.

## Features

- Full-window 3D cockpit at `http://router_ip:<port>`. Drag to look all the way around, scroll to zoom (the hand button at the top right flips the drag and scroll direction between natural and inverted), and double-click any screen to fly the camera to it. Slim windows between and under the screens show the starfield, and it carries on past the rear windows behind you.
- Three large screens in front of you:
  - **WAN** (left): one WAN device at a time with state, signal, network, band, RSRP/SINR, IP, uptime and a live RX/TX graph. It opens on the router's primary (connected) WAN and follows it until you use the arrows, which step through the devices. An ENABLE / DISABLE button turns the device on or off.
  - **FLOW** (centre): download, upload, CPU, memory and temperature over the last couple of minutes.
  - **Router CLI** (right): type router CLI commands and see their output, the same as the router's own command line.
- Four thin-bezel screens across the console:
  - **Navigation**: GPS compass, position, speed, altitude, satellites and track. The track is built from the router's own GPS fixes since the app started, and a point is only added once the router has moved 15 m, so a parked router shows "TRACK: stationary" instead of a route drawn from GPS jitter.
  - **LAN**: per-port link and speed, the live in/out rate, total bytes in / out since the router booted, PoE, and the LAN client count. The router refreshes its port counters every 5-6 seconds, so the rates update at that pace.
  - **WIFI**: a radar sweep and list of WiFi clients by signal strength. The ALL / 2.4 / 5 buttons on the screen filter by band.
  - **Ship systems**: CPU, memory, storage, temperature, uptime, load, NTP and NetCloud status, plus active warnings.
- **VPN tunnels**, **OBD-II** vehicle data, **GPIO** pin states, and a **Comms** screen with on-screen ping targets and a PING button.
- An overhead banner with the router name, the clock, uptime and a master caution light.
- Squads of AI attack bots fly past the cockpit windows (ahead, from behind, and across the front). They are scenery and do not reflect router data.
- Synthesized engine sound and alarms (off until you turn on the AUDIO switch).
- A **gunner station** behind the pilot seat: the game's twin-barrel turret built into the back of the desk, grips inside and barrels out through the rear window. Click it to start **Perimeter Defense**, an intrusion prevention game played from the turret. You look out of the cockpit's rear windows while AI attack bots fly in through the stars toward the ship's shield, and you shoot them down with the rear turret, along with the exploit packets that rogue AIs fire. The game has its own sound, on by default whatever the AUDIO switch says (M or the SOUND button mutes it): positional gunfire and explosions, a different approach sound for each bot type (rotor swish for scanners, electronic buzz for botnet nodes, a slow low throb for rogue AIs) that gets louder as they close in, and a warning beep when integrity is low. It is just for fun and does not touch the router's configuration. The top 5 scores, with the names players enter, are saved on the router, so everyone who opens the page shares one scoreboard and it survives reboots. Reinstalling the app clears it.

Every value comes from the router. Panels for hardware the router does not have (GPS, OBD-II, GPIO, VPN) say so instead of showing placeholder values, and graphs leave gaps where there are no samples.

## Usage

1. Deploy the app to the router.
2. Find the web port in the app log (`Cockpit ready on port ...`) or in the `cockpit_dashboard_web_port` appdata field. Without that field it is 8000.
3. Open `http://router_ip:<port>` from a device on the router's LAN. If the page does not load, make sure the firewall forwards the Primary LAN Zone to the Router Zone.
4. Look around and use the controls:

| Control | Where | What it does |
|---|---|---|
| Double-click a screen | Any screen | Fly the camera to that screen. Double-click it again, double-click empty space, or press Esc to return to the helm |
| Keys 1-0 | Keyboard | Helm, WAN, FLOW, CLI, Navigation, LAN, WIFI, Systems, VPN, OBD-II |
| G key | Keyboard | Turn around to the gunner station |
| Hand button | Top right | Flip drag and scroll direction: natural (drag moves the scene) or inverted (drag moves the view, like a scrollbar). Remembered per browser |
| Turret | Gunner station | Click to start Perimeter Defense (hover shows the high score). Aim with the mouse or the arrow keys / WASD; fire with a click or Space; P pauses; Esc or LEAVE TURRET returns to the cockpit. A top-5 score asks for your name (up to 10 letters or digits). Three bot types: scanners (1 hit), botnet nodes (2 hits, dodge sideways), rogue AIs (6 hits, fire packets). Bots that reach the shield cost perimeter integrity; at 0% the game ends |
| Prompt bar | Router CLI screen | Click it, type a command and press Enter. Up/Down recall earlier commands, Page Up/Down or the mouse wheel scroll the output, `clear` empties the screen, Esc stops typing |
| Arrow buttons | WAN screen | Step through the WAN devices |
| ALL / 2.4 / 5 buttons | WIFI screen | Filter the WiFi clients by band |
| ENABLE / DISABLE button | WAN screen | Enable or disable the device shown on the screen. You confirm before it disables anything. Devices without a WAN profile show no button |
| Target buttons + PING | Comms screen | Pick a target, then press PING to send 4 pings from the router to it |
| REBOOT button (red cover) | Right of the console | Lift the cover, hold for 2.5 seconds, then confirm to reboot the router |
| AUTO VELOCITY | Overhead | When lit, star speed follows WAN throughput; when off, the stars cruise at a steady speed |
| MASTER CAUTION | Overhead | Acknowledge the current warnings and silence the alarm |
| AUDIO switch | Overhead | Turn sound on or off |
| LIGHTS and VOLUME knobs | Overhead | Panel brightness and sound volume |

Dragging grabs the scene: drag left to look right, and drag up to look down. Knobs turn when you click them, drag them up or down, or scroll the mouse wheel over them.

The Router CLI, the WAN ENABLE / DISABLE button and the reboot button change the router. Everything else only changes what you see.

**The Router CLI runs commands as the router admin, and the page has no login.** Anyone who can open the page can run any CLI command, including ones that change the configuration. Every command is written to the router log (`Cockpit CLI: ...`). If LAN users should not have that, turn the CLI off with `cockpit_dashboard_cli` (see below). A command that runs longer than 15 seconds is interrupted with Ctrl-C, so interactive commands such as an endless `ping` stop on their own.

## Settings

The app needs no configuration. To pin the web port, set `cockpit_dashboard_web_port` in the router or group SDK Data in NetCloud Manager. To turn the Router CLI off, set `cockpit_dashboard_cli` to `off`.

## Appdata Fields

| Field | Required | Description |
|---|---|---|
| `cockpit_dashboard_cli` | No | Set to `off` to disable the Router CLI screen. If you don't set it, the CLI is on. |
| `cockpit_dashboard_web_port` | No | Web UI port. If you don't set it, the app uses 8000, or the next free port up to 8100 if 8000 is busy, and saves that port here. Set it to pin a port, or delete it to pick a port again. |

## Technical Details

The app reads `status/system`, `status/wan`, `status/ethernet`, `status/wlan`, `status/dhcpd/leases`, `status/vpn/tunnels`, `status/gpio`, `status/obd`, `status/gps/fix`, `status/ecm/state` and `status/lan/clients`, each on its own interval, plus the `disabled` flag of each WAN profile in `config/wan/rules2`. The browser fetches one combined snapshot about every 1.5 seconds, so extra viewers add no load on the router. The Router CLI uses the router's `control/csterm` terminal (the `csterm.py` module from the cli_sample app) and runs one command at a time. The Perimeter Defense scoreboard is stored in `tmp/swarm_scores.json` in the app folder. The page needs a browser with WebGL 2, and it loads Three.js from the app itself, so no internet connection is needed.
