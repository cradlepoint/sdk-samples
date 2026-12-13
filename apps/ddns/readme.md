<img width="1149" height="613" alt="image" src="https://github.com/user-attachments/assets/c703275c-9bed-485c-8eb8-745382940c48" />

Automatically updates a Dynamic DNS (DDNS) record with the IP address of the WAN device you choose.

NCOS's built-in DDNS only supports the primary WAN device. This app lets you select which WAN device is used, so you can keep a hostname pointed at a secondary WAN (for example a cellular modem while Ethernet is primary).

## Features
* Choose any WAN device by its WAN profile name, not just the primary one
* Updates the DDNS record whenever that device's IP address changes (checked every 10 seconds)
* Web UI for status and configuration at `http://router_ip:<port>` (the port is shown in the app log, or set it with `ddns_web_port`)
* Shows the current IP, last update time, the provider's reply, and every WAN device on the router

## Steps to Use
1. Obtain your DDNS username, password, hostname, and update URL from your DDNS provider.
2. Deploy the app to the router.
3. Open the web UI and pick the WAN device, then fill in the hostname, update URL, username, and password and click **Save**.
4. The status card shows the current IP and when the record was last updated. Click **Update now** to force an immediate update.

## Settings
Settings can be changed in the web UI, or by adding the SDK Appdata fields below in NCM (group or device). The web UI saves to the same SDK Appdata fields. The saved password is never shown; leave the password box blank to keep it.

If the LAN cannot reach the web UI, allow forwarding from the Primary LAN Zone to the Router Zone in the router's zone firewall.

## Appdata Fields

| Field | Required | Description |
|---|---|---|
| `ddns_username` | Yes | Your DDNS provider username |
| `ddns_password` | Yes | Your DDNS provider password |
| `ddns_hostname` | Yes | The hostname to update (e.g. yourdomain.dyndns.org) |
| `ddns_update_url` | Yes | The DDNS provider's update URL |
| `ddns_wan_profile` | Yes | The WAN profile name (as shown in Connection Manager, e.g. Ethernet) of the device whose IP is published |
| `ddns_web_port` | No | Pin the web UI port. If not set, port 8000 is used, or the next free port up to 8100 |

## Providers
Works with providers that use the common DynDNS-style update protocol, including No-IP and DynDNS.

For No-IP using a DDNS Key (created on the DNS Records page of your No-IP account):

| Field | Value |
|---|---|
| `ddns_username` | Your DDNS Key username |
| `ddns_password` | Your DDNS Key password |
| `ddns_hostname` | `all.ddnskey.com` (updates every hostname in the key), or a single hostname |
| `ddns_update_url` | `https://dynupdate.no-ip.com/nic/update` (`dynupdate.no-ip.com` also works) |

The update is only sent when the selected WAN device's IP changes, which is what No-IP requires. If the provider rejects the update (wrong password, unknown hostname, blocked account), the app stops sending and shows the reason in the web UI. Saving new settings or clicking **Update now** tries again. If the provider reports a server error, the app waits 30 minutes before retrying.

## Troubleshooting
Check the status card in the web UI or the app log. Common issues:
* Missing or incorrect SDK Appdata fields
* Invalid DDNS provider credentials
* WAN profile name does not match a WAN device (the dropdown shows "not found")
* The selected WAN device has no IP address because it is disconnected

## Technical Details
Reads `status/wan/devices` and `status/wan/primary_device`. Configuration is stored in SDK Appdata.
