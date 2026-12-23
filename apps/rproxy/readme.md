# rproxy
A reverse proxy similar to port forwarding, except traffic forwarded to a UDP/TCP target is sourced from the router's IP. Proxies can also be added dynamically for each client that connects to the LAN.

A typical use is reaching many hosts on a site LAN through one router. Users connect over a VPN (OpenVPN or IPsec), then use a different router port for each host. The hosts see the router as the source, so no routes to the VPN subnet are needed on the hosts or the LAN.

## Features
- Web interface at `http://router_ip:<port>` (the port is in the app log, or in the `rproxy_web_port` appdata field).
- **Status** page: every running proxy with its listen address, target, protocol, uptime and last output.
- **Rules** page: add, edit and delete proxy rules.
- Rules can also be set in NCM SDK Data. The app checks for changes every 10 seconds.

## Usage
1. Deploy the app and open the web interface.
2. Open **Rules**, pick what you want to do, fill in the fields and press **Save**. The page explains the rule in plain words, shows the stored text, and for LAN-wide rules lists which router port each connected device would get.
3. Open **Status** to confirm the proxy is running. **Apply now** restarts any proxy that has exited.

For the VPN use case, set up the VPN in NCOS as usual, use the router address that VPN users can reach as `local_host` in each rule, and allow VPN traffic to the router in the firewall.

LAN clients can only reach the web interface if the firewall forwards the Primary LAN Zone to the Router Zone.

## Rule formats
| Type | Format | Example |
|------|--------|---------|
| Fixed target | `[local_host:]local_port:remote_host:remote_port[:tcp\|udp]` | `192.168.1.1:8080:192.168.1.50:80:tcp` |
| Dynamic LAN clients | `[local_host:]port_ranges:remote_port[:tcp\|udp]` | `20020-20030:22` |

The Rules page builds these for you; tick **Edit as text** to type one directly. If `local_host` is omitted it is `127.0.0.1`. If the protocol is omitted it is `tcp`. Port ranges can be comma separated (`80,8000-8010`). Each LAN client gets one port from the range (clients beyond the range are not proxied, and the Status page says so) and traffic is forwarded to `remote_port` on that client.

## Appdata Fields
| Field | Required | Description |
|-------|----------|-------------|
| `rproxy.<n>` | No | Fixed target rule, e.g. `rproxy.0` = `80:192.168.0.5:80` |
| `rproxy.auto.<n>` | No | Dynamic client rule, e.g. `rproxy.auto.0` = `20020-20030:22` |
| `rproxy_web_port` | No | Pins the web interface port. Delete it to pick a port automatically (default 8000). |
