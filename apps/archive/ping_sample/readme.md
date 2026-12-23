# ping_sample
Example of how to use `cp.ping_host()` from `cp.py`.

## Features

- Waits for the WAN connection, pings 8.8.8.8 four times, and logs the result.
- Has no settings and no appdata fields.

## Steps to Use

1. Deploy the app to a router (`.venv/bin/python3 make.py deploy ping_sample`).
2. Read the app's log lines on the router.

## Usage

```python
import cp

result = cp.ping_host('8.8.8.8', count=4)
cp.log(f'Output: {result}')
```

`ping_host(host, count=4, packet_size=56, interval=1, timeout=None)` returns a dict:

- `host`, `num`, `size`: what was requested
- `status`: `done`, `error` or `stopped`
- `tx` / `rx`: packets sent / received
- `loss`: packet loss percentage
- `min` / `avg` / `max`: round-trip time in ms (only when replies came back)
- `error`: present only when no stats could be parsed

An unreachable host still returns stats with `status: 'error'`, so judge reachability from `rx` or `loss`. Returns `None` on exception.

## Sample Output

From a deployed run:

```text
Starting...
Output: {'host': '8.8.8.8', 'num': 4, 'size': 56, 'status': 'done', 'tx': 4, 'rx': 4, 'loss': 0.0, 'min': 47.84, 'avg': 59.58, 'max': 70.9}
```
