# signal_alert

Sends a NetCloud Manager alert, with GPS position when available, when a modem's signal drops below the thresholds you set, and another when it recovers. A web page on the router shows live signal status, alert history, and the settings.

## Features

- Watches every modem (and every SIM slot) that reports the monitored metrics, such as RSRP, RSRQ, SINR, and the 5G equivalents.
- One alert when a metric crosses below its threshold, and one recovery alert after it stays above the threshold for the recovery time (60 seconds by default).
- Latitude and longitude are added to alerts when the router has a GPS fix. The app works without GPS.
- Web UI at `http://router_ip:<port>` (the port is in the app log and the Device Info window, usually 8000):
  - **Status**: each modem's carrier, SIM slot, connection state, service type, band, and every monitored metric against its threshold (OK, Below, or Recovering with a countdown).
  - **Settings**: add or remove metrics, set thresholds, recovery time, and check interval.
  - **Alert History**: the last 100 alerts, and whether NetCloud Manager accepted each one.

## Usage

1. Install the app on the router from NetCloud Manager (or deploy it from this repo).
2. Open `http://router_ip:<port>` from a computer on the router's LAN.
3. On **Status**, check that your modem is listed with its current signal values.
4. On **Settings**, adjust the thresholds and select **Save**. Changes apply right away.
5. Alerts show up in NetCloud Manager under **Alerts** as custom SDK alerts, and in the router log.

If the page times out while the log says the web UI started, add a firewall zone forwarding rule from the Primary LAN Zone to the Router Zone.

## Settings

Change settings on the web **Settings** page, or set the appdata fields below in NetCloud Manager (**Devices** or **Groups** → **Configuration** → **System** → **SDK Data**). The web page saves to the same appdata fields. If a field is also set in NCM group or device SDK Data, NCM can replace the locally saved value on its next configuration sync, so for a fleet set them in NCM.

A metric is only checked on modems that currently report it. The radio technology decides which metrics exist: LTE reports `RSRP`/`RSRQ`/`SINR`, 5G SA reports only `RSRP_5G`/`RSRQ_5G`/`SINR_5G`, and 5G NSA reports both sets. To cover a modem that moves between LTE and 5G SA, monitor both sets.

## Appdata Fields

| Field | Required | Description |
|-------|----------|-------------|
| `signal_metrics` | No | Comma-separated metric names to monitor, e.g. `RSRP,RSRQ,SINR`. Default `RSRP,RSRQ`. |
| `RSRP` | No | RSRP threshold in dBm. Alert when RSRP is below this. Default `-111`. |
| `RSRQ` | No | RSRQ threshold in dB. Alert when RSRQ is below this. Default `-12`. |
| `<METRIC>` | For other metrics | Threshold for any other metric in `signal_metrics`, using the metric name as the field name, e.g. `SINR` = `0` or `RSRP_5G` = `-110`. A listed metric without a threshold is not monitored (the log says so). |
| `signal_alert_recovery_seconds` | No | Seconds a metric must stay above its threshold before the recovery alert is sent (0-3600). Default `60`. |
| `signal_alert_poll_interval` | No | Seconds between signal checks (1-300). Default `5`. |
| `signal_alert_web_port` | No | Web UI port (1024-65535). When set, the app uses exactly this port. When not set, it uses 8000, or the next free port up to 8100 if 8000 is busy, and saves that port here only in that case. Delete it to go back to automatic selection. If the port cannot be used, alerting keeps running without the web UI. |

Metrics you can monitor:

| Metric | Unit | Description |
|--------|------|-------------|
| `RSRP` | dBm | Reference Signal Received Power |
| `RSRQ` | dB | Reference Signal Received Quality |
| `SINR` | dB | Signal to Interference plus Noise Ratio |
| `DBM` | dBm | Signal strength |
| `SS` | % | Signal strength percentage |
| `RSRP_5G` | dBm | 5G Reference Signal Received Power |
| `RSRQ_5G` | dB | 5G Reference Signal Received Quality |
| `SINR_5G` | dB | 5G Signal to Interference plus Noise Ratio |

## Sample output

Alerts and log lines:

```
Starting signal_alert v0.2.0...
Monitoring RSRP<-111, RSRQ<-12; recovery 60s; poll every 5s
Web server started on port 8000
Found modems: ['mdm-5a3e6e08']
Verizon Wireless RSRP -115 is below threshold of -111. Lat/long: 43.67311, -116.29206
mdm-5a3e6e08 Verizon Wireless RSRP recovered above threshold; monitoring for 60s
Verizon Wireless RSRP recovered: -95 (above threshold of -111). Lat/long: 43.67311, -116.29206
```

## Technical Details

- Signal values come from `status/wan/devices/<modem>/diagnostics`; GPS from `status/gps/fix`.
- Modems are rediscovered every 30 seconds, so a new SIM slot or modem is picked up without a restart.
- Alert state is kept in memory, so after an app restart a metric that is still below its threshold is alerted again. Alert history is stored in the app's `tmp/alert_history.json`.
