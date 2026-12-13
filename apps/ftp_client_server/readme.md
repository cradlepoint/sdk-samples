# ftp_client_server

An FTP server, an optional TFTP server and an FTP/FTPS client for your router, all managed from one web page. Share files from a USB drive plugged into the router (or the app's internal storage), and copy files to and from other FTP servers.

## Features

- **FTP server** on port 2121 (configurable) with named users, read-only or read and write, and optional anonymous read-only access. It does not start by itself: start it from the web page, or turn on automatic start.
- **USB storage**: detects drives mounted under `/var/media` and offers them as the storage location. If the selected drive is removed, the server stops and starts again when it returns.
- **Files page**: browse the storage, download, upload, create folders, rename and delete.
- **FTP client**: connect to another FTP or FTPS server, browse it, download files into the router storage, and send router files to it. Transfers run in the background with progress, speed and cancel. Save servers for one-click reconnect.
- **TFTP server** (off by default) sharing the same storage. See TFTP below.
- **Activity**: recent logins, uploads, downloads and failed logins.
- Optional login for the web page, and a free-space reserve so uploads cannot fill the storage.
- Web page at `http://router_ip:<port>`. The port is in the app log, or in the `ftp_client_server_web_port` appdata field.

## Steps to Use

1. Deploy the app and open the web page.
2. **Users**: add a username, password and access level.
3. **Settings**: choose the **Storage**. Automatic uses USB when a drive is connected and internal storage otherwise. Click **Save**.
4. On the **FTP Server** page, click **Start** (or tick Start automatically in Settings). Then connect with any FTP client to `ftp://router_ip:2121`, or use **Files** to work from the browser.
5. To use other servers, open **FTP Client**, enter the address and login, and click Connect. Click Download next to a remote file to save it into the folder open on the Files page. On the Files page, click Send next to a file to upload it to the folder open on the server.

LAN clients can only reach the router if the firewall allows it. Add a zone forwarding rule from the Primary LAN Zone to the Router Zone (Security > Zone Firewall). For access from the WAN, also allow the FTP port (and TFTP port if used).

## Settings

| Setting | Description |
|---------|-------------|
| Storage | Automatic, a detected USB drive, or Internal storage. Internal files are erased when the app is redeployed or updated, so use USB for anything you want to keep. |
| FTP port | Port the FTP server listens on (1024-65535). Default 2121. |
| Passive ports | Optional range such as `60000-60010` for FTP data connections. Set it if you need to open specific ports in a firewall. |
| Allow anonymous | Lets anyone log in as `anonymous` with read-only access. Off by default. |
| Start automatically | Start the FTP server when the app starts. Default off. The Start and Stop button on the FTP Server page works until the app restarts. |
| Keep free | Storage space (MB) that uploads and downloads must leave free. Default 20. |
| Web page login | Optional username and password for the web page and file downloads. It does not affect FTP logins. |

FTP user passwords are stored as salted hashes. Without a web page login, anyone who can reach the web port can manage users and files, so set one on shared networks.

## TFTP

Tick **Also run a TFTP server** under Settings to serve the same storage over TFTP, for example to boot or configure network gear. Uploads are off unless you tick **Allow TFTP uploads**.

- SDK apps cannot use ports below 1024, so TFTP listens on UDP **6969**, not the standard 69. Point devices at port 6969, or add a port forward from UDP 69 to 6969 in the router's firewall.
- TFTP has no passwords. Anyone who can reach the port can read the storage folder (and write to it if uploads are on). Use it on trusted networks only.
- Supports the `blksize`, `timeout` and `tsize` options and files larger than 32 MB.

## Appdata Fields

All fields are optional. The web page sets them for you, and you can also set them per group in NCM SDK Data.

| Field | Required | Description |
|-------|----------|-------------|
| `ftp_port` | No | FTP port. Default 2121. |
| `ftp_storage` | No | `auto` (default), `internal`, or a USB mount path such as `/var/media/sda1`. |
| `ftp_autostart` | No | `true` to start the FTP server when the app starts. Default off. |
| `ftp_anonymous` | No | `true` to allow anonymous read-only access. Default off. |
| `ftp_passive_ports` | No | Passive port range, for example `60000-60010`. Default: any port. |
| `ftp_users` | No | JSON of users, for example `{"alice": {"password": "secret", "perm": "rw"}}`. `perm` is `rw` or `r`. Users added in the web page store a `hash` instead of a `password`. |
| `ftp_min_free_mb` | No | Free space to keep on the storage, in MB. Default 20. |
| `ftp_web_user` | No | Username for the web page login. Login is on when this is set. |
| `ftp_web_password` | No | Password for the web page login. |
| `ftp_servers` | No | Saved remote servers (JSON). Written by Save server. Passwords are stored in plain text. |
| `tftp_enabled` | No | `true` to run the TFTP server. Default off. |
| `tftp_port` | No | UDP port for TFTP. Default 6969. |
| `tftp_write` | No | `true` to let TFTP clients upload. Default read-only. |
| `ftp_client_server_web_port` | No | Pins the web page port. Delete it to rediscover. |

## Notes

- Only explicit FTPS (AUTH TLS) is supported by the client, not implicit FTPS on port 990.
- The client copies one file at a time. Folders are not copied recursively.
- Do not send a file to the same server it is stored on. The upload would overwrite the file as it is read.
- This app replaces `ftp_server` and `ftp_client`.

## Technical Details

Uses the bundled `pyftpdlib` and `ftplib` libraries, and a small built-in TFTP server. USB storage is found by reading `/proc/mounts` for mounts under `/var/media`. Internal storage is `tmp/ftp_files` inside the app.
