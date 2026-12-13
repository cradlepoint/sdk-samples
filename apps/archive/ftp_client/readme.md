# ftp_client
A web file manager for your router's local storage, with HTTP upload and download for anyone who can reach it, plus a built-in FTP/FTPS client for moving files to and from remote servers.

## Features
- Store files on the router and manage them in a browser: folders, rename, delete, drag-and-drop upload with progress.
- Download any file over plain HTTP, or upload from the command line: `curl -T myfile.bin http://router_ip:<port>/files/myfile.bin`
- Connect to an FTP or FTPS (explicit TLS) server, browse it, and copy files in either direction between the server and router storage.
- Transfers run in the background with progress, speed and cancel.
- Save servers for one-click reconnect.
- Keeps a free-space reserve so uploads cannot fill the router.
- Web UI at `http://router_ip:<port>`. The port is in the app log, or in `ftp_client_web_port` if you set it.

## Steps to Use
1. Deploy the app and open `http://router_ip:<port>`. LAN clients need a firewall zone forwarding rule from the Primary LAN Zone to the Router Zone.
2. **Router Files**: click Upload or drop files onto the list. Click a file name to download it.
3. **FTP Server**: enter the address, username and password, then Connect. Tick "Use FTPS" for TLS.
4. In the server listing, click Download to copy a file into the Router Files folder you last viewed.
5. In Router Files, click Send on a file to upload it to the folder open in the FTP Server page.
6. **Transfers** shows progress for every FTP transfer.

## Settings
Everything below is optional and is set as appdata (NCM group or device SDK Data).

## Appdata Fields
| Field | Required | Description |
|-------|----------|-------------|
| `ftp_client_web_port` | No | Pin the web UI port. If unset, port 8000 is used, or the next free port. |
| `ftp_client_web_user` | No | Require this username (HTTP Basic login) for the web UI and for `/files/` uploads and downloads. |
| `ftp_client_web_password` | No | Password for the web login. If both user and password are unset, there is no login. |
| `ftp_client_min_free_mb` | No | Free space to always leave on the router, in MB. Default 20. |
| `ftp_client_servers` | No | Saved FTP servers (JSON). Written by the "Save server" button; saved passwords are stored here in plain text. |

Saving or deleting a server changes appdata, so the router restarts the app for a few seconds. Transfers running at that moment are lost.

## Command line
```
curl -T report.pdf http://router_ip:8000/files/reports/report.pdf    # upload (folders are created)
curl -O http://router_ip:8000/files/reports/report.pdf               # download
curl -X DELETE http://router_ip:8000/files/reports/report.pdf        # delete
```
Add `-u user:password` if a web login is set. Uploads need a known file size, so use `-T file` rather than piping from stdin.

## Notes
- Files are stored in the app's own `tmp/files` folder. They survive app restarts and reboots, but redeploying or reinstalling the app clears them.
- Only explicit FTPS (AUTH TLS) is supported, not implicit FTPS on port 990. FTP file names and listings are UTF-8.
- Without a web login, anyone who can reach the port can read, add and delete files. Set `ftp_client_web_user` and `ftp_client_web_password` on shared networks.
- Folders are not copied recursively; transfer files one at a time.

## Technical Details
Uses Python's `http.server` and `ftplib`. Remote listings use MLSD, falling back to parsing `LIST`.
