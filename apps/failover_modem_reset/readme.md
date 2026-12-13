<img width="1193" height="769" alt="image" src="https://github.com/user-attachments/assets/870e6eb6-4c95-441f-a68b-5dbb6ab1cc64" />

Monitors all modem SIM slots and detects failover from sim1 to sim2. Logs all SIM status changes, sends an NCM alert on failover detection, and resets the sim2 device after failover. Supports multiple modems with independent failover tracking per port. Configuration changes via appdata are picked up automatically without restarting the app.

## Why Use This App

When a dual-SIM modem fails over from its primary SIM (sim1) to the backup SIM (sim2), it stays on sim2. It does not fail back to sim1 on its own, even after sim1's service recovers. The router only returns to the primary SIM if the backup SIM is completely disconnected.

The result is a router stuck on the backup SIM, often a more limited or more costly plan, until someone intervenes. This app removes that manual step:

1. It detects the failover to sim2 and sends an NCM alert so you know it happened.
2. It waits for the time you choose (a number of minutes, or a set hour such as 2am when traffic is low).
3. It resets the modem so it re-evaluates its SIMs and returns to the primary SIM.

## Web Interface

Open `http://router_ip:<port>` in a browser (the port is shown in the app log, default 8000). The LAN must be allowed to reach the router (Primary LAN Zone to Router Zone forwarding).

- **Status**: modems with SIMs (SIM slot, port, carrier, signal, state), pending sim2 resets with a countdown, and recent events.
- **Configuration**: choose to reset at a set hour or a number of minutes after sim2 connects, then Save. Saving changes SDK Data, which can briefly restart the app.

## SDK Appdata Fields

| Field | Required | Default | Description |
|-------|----------|---------|-------------|
| failover_modem_reset_web_port | No | 8000 | Pins the web interface port. Delete it to pick a port automatically |
| reboot_hour | No | 2 | Hour (0-23) when modem reset should occur after failover is detected |
| reboot_timer | No | (not set) | Minutes after sim2 connects to wait before resetting modem. Overrides reboot_hour if set |

## How It Works

1. On startup, logs the status of all modem devices with SIMs (skips NOSIM slots)
2. If any sim2 is already connected on startup, immediately starts the reset timer for that port
3. Polls WAN device status every 3 seconds
4. Logs all `status.summary` changes on SIM devices (e.g., connected, available, disconnected)
5. Detects when sim2 connects on any modem port and sends an NCM alert with device ID, port, carrier, and signal strength
6. Appdata fields (`reboot_timer`, `reboot_hour`) are re-read every cycle, so config changes take effect immediately
7. If `reboot_timer` is set, resets the sim2 device after that many minutes
8. Otherwise, resets the sim2 device at `reboot_hour` (default 2am)
9. Each modem port is tracked independently — multiple modems can fail over and reset on their own timers
