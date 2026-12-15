<div><img width="399" height="533" alt="image" src="https://github.com/user-attachments/assets/04393707-bd97-480d-9d93-745496fe1fa9" /></div>
<div></div><img width="399" height="584" alt="image" src="https://github.com/user-attachments/assets/fb0cabaa-ba9c-4b0a-a31a-fdaf1d5069eb" /></div>

Installer_UI provides a simple web interface for installers to configure WiFi settings and run speedtests on the router.

## Access

The web interface port is shown in the app log at startup (usually 8000). If 8000 is taken, the app uses the next free port and saves it in the `Installer_UI_web_port` SDK Data field. Access it by:
- Connecting to WiFi or LAN port and browsing to `http://<router_ip>:<port>` (for example `http://192.168.0.1:<port>` or `cp:<port>/`)
- **Firewall setup required:** the app does not change the firewall. For LAN or WiFi clients to reach the web interface, add a zone forwarding from the Primary LAN Zone to the Router Zone (NCOS UI: Security > Zone Firewall, or `config/security/zfw/forwardings`). Without it, connections to the port time out.

The startup log shows the port, for example `Bound default port 8000` followed by `Web server started on port 8000`. To use a specific port on one router or a group, set `Installer_UI_web_port` in NCM SDK Data (device or group) and restart the app. Delete the field and restart to go back to automatic selection. If the configured port is not a number from 1024 to 65535, or is still busy after about 10 seconds, the app stops itself and logs why. Fix or delete the field, then start the app.

## Features

- **Live signal**: RSRP, SINR, RSRQ and RSSI with colored meters and an overall Excellent / Good / Fair / Poor rating, updated every 3 seconds. No password needed.
- **Installer Access**: Enter the installer password once to unlock WiFi and speedtest. Press Lock when done.
- **WiFi**: See the current network name, then set a new SSID and password (8 to 63 characters).
- **Speedtest**: Download, upload, ping, carrier and server (Ookla if present, otherwise the built-in netperf).
- Works on phones; light and dark mode toggle in the header.

## Appdata Fields

Configure these settings in System > SDK Data, or in NCM SDK Data for a device or group:

| Field | Required | Description |
|-------|----------|-------------|
| `installer_password` | No | Password required to make changes. Defaults to the device serial number if not set. |
| `Installer_UI_web_port` | No | Web UI port (1024-65535). If set, the app uses exactly this port. If not set, it uses port 8000, or the next free port up to 8100 if 8000 is busy, and saves it here only in that case. Delete it to pick a port automatically again. |

## Usage

All configuration changes require entering the installer password. The password defaults to the device serial number and can be changed in System > SDK Data.
