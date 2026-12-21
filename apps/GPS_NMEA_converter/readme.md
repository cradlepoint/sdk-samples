<img width="1555" height="838" alt="image" src="https://github.com/user-attachments/assets/e696fe4b-5a1f-400e-855a-f302068a39ed" />

Receives NMEA sentences over the network, converts multi-constellation `GN` sentences to `GP` (`GNRMC` to `GPRMC` by default, and optionally `GNGGA` to `GPGGA` and others), and forwards them to a server.

Some GPS receivers and devices send multi-constellation `GN` sentences, but the server or software on the other end only understands `GP`. This app sits in between and rewrites the talker ID, with a corrected checksum.

## Features

- Listens for NMEA text on TCP and/or UDP port 10000 (configurable)
- Converts `$GNRMC,...*hh` to `$GPRMC,...*hh` (or any other selected sentence type, such as GGA) and recalculates the checksum
- Accepts lines with or without a leading hostname such as `Bus1234,$GNRMC,...`, and keeps it on output by default
- Forwards the result to a TCP or UDP server
- Rejects sentences with a bad checksum
- Web UI at `http://router_ip:<port>` (port shown in the app log, or set with `GPS_NMEA_converter_web_port`) with:
  - Receiving and server connection status
  - Last position, counters, and last activity times
  - Recent received sentences with the result for each (converted, ignored, invalid, filtered)
  - Recent sent sentences with success or error
  - A Settings page for everything below

## Steps to Use

1. Deploy the app to the router.
2. Open the web UI and go to **Settings**.
3. Enter the **Server** host and port to forward to, then Save. Nothing is forwarded until a host is set.
4. On the router configure GPS Send-to-Server to `127.0.0.1` port `10000`. If no enabled NMEA connection points at the app's listen port, the web UI shows a warning in the title bar with an **Add Config** button that creates one for you.
5. Watch the Status page: received sentences show `converted`, and sent sentences show `sent`.

For devices on the LAN to reach the listen port, the router firewall needs a zone forwarding rule from the Primary LAN Zone to the Router Zone.

## Settings

All settings are on the web UI Settings page. Saving writes them to SDK appdata, so they can also be set for a group in NCM. A setting left at its default is not stored.

- **Receive**: listen port and protocol (TCP, UDP, or both). Changing these takes effect right away.
- **Server**: host, port, TCP or UDP, and line ending (CR LF, LF, or none).
- **Conversion**:
  - Sentence types to convert (default `RMC`). Use `RMC,GGA` for several, or `*` for all.
  - Talker IDs to convert from (default `GN`). Use `GN,GL,GA` for several, or `*` for any. Sentences from other talkers, including `GP`, are ignored unless listed.
  - Keep a leading hostname (default on). Lines with or without the hostname are accepted. Turn off to remove it from what is sent.
  - Drop sentences with no fix (GGA quality 0, RMC status void).
  - Minimum seconds between sends of each sentence type, to thin out a 1 Hz source.
- **Display**: how many recent sentences to keep (default 50).

## Appdata Fields

All fields are optional. Add them in NCM SDK Data or save them from the Settings page.

| Field | Required | Description | Default |
|---|---|---|---|
| `listen_port` | No | Port to receive NMEA on (1-65535) | `10000` |
| `listen_protocol` | No | `tcp`, `udp`, or `both` | `both` |
| `server_host` | No | Server host name or IP. Empty means do not forward | empty |
| `server_port` | No | Server port | `10001` |
| `server_protocol` | No | `tcp` or `udp` | `tcp` |
| `source_talkers` | No | Talker IDs to convert from, comma separated, or `*` | `GN` |
| `keep_prefix` | No | `false` to remove a leading `hostname,` from sent sentences. Input with or without it is always accepted | `true` |
| `sentence_types` | No | Sentence types to convert, comma separated, or `*` | `RMC` |
| `drop_no_fix` | No | `true` to drop GGA quality 0 and RMC void | `false` |
| `min_interval` | No | Seconds between sends of each sentence type, 0 sends all | `0` |
| `line_ending` | No | `crlf`, `lf`, or `none` | `crlf` |
| `history_size` | No | Recent sentences shown (10-500) | `50` |
| `GPS_NMEA_converter_web_port` | No | Pin the web UI port. Delete it to rediscover | 8000 or next free |

## Sample Output

Received `Bus1234,$GNRMC,171952.000,A,4340.3857275,N,11617.5235928,W,0.00,225.26,161226,,,F,V*1F`
Sent `Bus1234,$GPRMC,171952.000,A,4340.3857275,N,11617.5235928,W,0.00,225.26,161226,,,F,V*01` (checksum recalculated)

## Technical Details

Sentences are validated and displayed with `pynmeagps`. Over TCP each sentence must end with a line break. Over UDP a datagram may hold one or more sentences. If the server is unreachable, queued sentences are dropped oldest first so only recent positions are sent once it returns.
