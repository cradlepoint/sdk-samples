<img width="1479" height="848" alt="image" src="https://github.com/user-attachments/assets/63200fb3-86b6-47ee-a91f-63755cdd7dc8" />
<img width="1479" height="848" alt="image" src="https://github.com/user-attachments/assets/641ef083-3d93-44c0-ad64-f7f06e070c48" />

Draw geofences on a map and have the router change its own settings when it enters or leaves them. The built-in example turns the WiFi radios off while the router is inside a geofence and back on when it leaves.

## Features

- Draw circle or polygon geofences on a map, then drag the handles to adjust them
- Enable or disable each geofence with a switch
- Set a list of actions to run when the router is inside, and another list for when it is outside
- Each action is a PUT or POST of a typed value (boolean, integer, float, string or JSON) to any NCOS config, control or status path, an **Alert** sent to NCM, or a **Log** line in the router log
- Test any action from the page before relying on it
- Live router position, inside/outside state for every geofence, and an activity log
- Web UI at `http://router_ip:<port>` (the port is in the app log, or in the `geofences_web_port` appdata field)

## Usage

1. Deploy the app and open the web UI.
2. Click **Draw circle** (click the center, then click again for the radius) or **Draw polygon** (click each corner, double-click the last one).
3. Name it, add the actions you want under **When inside** and **When outside**, and click **Save**.
4. Use the switch next to a geofence to enable or disable it.

The router needs a GPS fix. The map tiles come from OpenStreetMap and load in your browser, so the computer you browse from needs internet access. Without it the shapes still work on a blank map.

### Example: turn WiFi off inside a geofence

The app starts with one disabled example geofence around the HQ location with these actions:

| When | Method | Path | Type | Value |
|---|---|---|---|---|
| Inside | PUT | `config/wlan/radio/0/enabled` | boolean | false |
| Inside | PUT | `config/wlan/radio/1/enabled` | boolean | false |
| Outside | PUT | `config/wlan/radio/0/enabled` | boolean | true |
| Outside | PUT | `config/wlan/radio/1/enabled` | boolean | true |

Move or redraw the geofence to where you want it, then switch it on. Radios 0 and 1 are the two WiFi radios on dual-band routers. If your router has a different number of radios, edit the list.

## How it behaves

- GPS is read once a second. A change counts only after 3 readings in a row (about 3 seconds), so a noisy fix does not trigger actions.
- Actions run once, when the state changes. When a geofence is switched on, or the app starts, the actions for the current state run once so the router matches its position.
- Each geofence is tracked on its own. Overlapping geofences each run their own actions, so avoid giving overlapping geofences conflicting actions.
- A disabled geofence does nothing, and its state is forgotten. Changing a geofence's shape also makes it re-evaluate from scratch.
- With no GPS fix nothing runs and nothing changes.
- A failed PUT is retried up to 3 times. A POST is sent once, so a lost reply cannot create a duplicate. Results appear in the Activity list and the app log.
- Alert and Log actions take a message. Leave it blank to use the geofence name and state, or write your own; `{geofence}` and `{state}` (inside or outside) are filled in. Alerts reach NCM only when the app runs on the router.
- Paths must start with `config/`, `control/` or `status/`.

## Settings

Everything is edited in the web UI. The geofences are stored as JSON in the SDK appdata field `geofences`, so they survive redeploys and can be viewed or set from NCM. The app re-reads the field every 30 seconds.

## Appdata Fields

| Field | Required | Description |
|---|---|---|
| `geofences` | No | JSON list of geofences, written by the web UI. If absent, the disabled example is shown and nothing is saved until you save a change. |
| `geofences_web_port` | No | Pin the web UI port. If not set, port 8000 is used, or the next free port up to 8100. |

Each geofence in `geofences`:

```json
{
  "id": "example",
  "name": "Example: WiFi off at HQ",
  "enabled": true,
  "shape": "circle",
  "lat": 43.618547,
  "lon": -116.206389,
  "radius": 200,
  "inside_actions":  [{"method": "PUT", "path": "config/wlan/radio/0/enabled", "type": "boolean", "value": "false"}],
  "outside_actions": [{"method": "PUT", "path": "config/wlan/radio/0/enabled", "type": "boolean", "value": "true"}]
}
```

For an Alert or Log action use `{"method": "ALERT", "value": "Left {geofence}"}` (or `"LOG"`); `path` and `type` are not needed.

A polygon uses `"shape": "polygon"` and `"points": [[lat, lon], ...]` instead of `lat`, `lon` and `radius`. `type` is one of `boolean`, `integer`, `float`, `string`, `json`.

## Upgrading from version 1

Version 1 switched SIM cards and read a list of `{name, lat, lon, radius}` entries from the same `geofences` field. Those entries still load as enabled circles, but with no actions, so they do nothing until you add some. To keep the old behavior, add to each geofence:

- Inside: PUT `config/wan/dual_sim_disable_mask`, type string, value `int1,2`
- Outside: PUT `config/wan/dual_sim_disable_mask`, type string, value `int1,1`

## Technical Details

Reads `status/gps/fix`. Writes only what your actions specify. Geofence shapes are checked with a great-circle distance (circles) and a point-in-polygon test.
