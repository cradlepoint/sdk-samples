"""
Small TFTP server (RFC 1350, with the blksize, timeout and tsize options of
RFC 2347-2349).

Serves one root folder. Reads are always allowed; writes only when
allow_write is set. TFTP has no login, so anyone who can reach the UDP port
can read the folder. Paths are confined to the root.
"""

import os
import select
import socket
import struct
import threading
from typing import Callable, Dict, Optional, Tuple

RRQ, WRQ, DATA, ACK, ERROR, OACK = 1, 2, 3, 4, 5, 6

E_UNDEFINED, E_NOT_FOUND, E_ACCESS, E_DISK_FULL, E_ILLEGAL, E_TID, E_EXISTS, E_OPTION = range(8)

DEFAULT_BLKSIZE = 512
MAX_BLKSIZE = 65464
RETRIES = 5
DEFAULT_TIMEOUT = 3
MAX_TRANSFERS = 8


def _reuse_port(sock: socket.socket) -> bool:
    """Allow several sockets on one UDP port. False if the OS cannot."""
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    if hasattr(socket, 'SO_REUSEPORT'):
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
            return True
        except OSError:
            pass
    return False


def _tx(sock: socket.socket, data: bytes, addr: Tuple[str, int]) -> None:
    """Send on a socket that may or may not be connected to addr."""
    try:
        sock.sendto(data, addr)
    except OSError as e:
        if e.errno == 56 or e.errno == 106:  # EISCONN (macOS, Linux)
            sock.send(data)
        else:
            raise


def _err(code: int, message: str) -> bytes:
    return struct.pack('!HH', ERROR, code) + message.encode('ascii', 'replace') + b'\0'


class TftpServer:
    """Listens on a UDP port and serves files from root."""

    def __init__(self, root: str, port: int, allow_write: bool, min_free: int,
                 on_event: Callable[[str, str], None]):
        self.root = os.path.realpath(root)
        self.port = port
        self.allow_write = allow_write
        self.min_free = min_free
        self.on_event = on_event
        self.sock = None  # type: Optional[socket.socket]
        self.thread = None  # type: Optional[threading.Thread]
        self.stop_evt = threading.Event()
        self.active = 0
        self.reuse = False
        self.lock = threading.Lock()

    # -- lifecycle --

    def start(self) -> None:
        """Bind the port. Raises OSError if it cannot be used."""
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            self.reuse = _reuse_port(sock)
            sock.bind(('0.0.0.0', self.port))
        except OSError:
            sock.close()
            raise
        self.sock = sock
        self.thread = threading.Thread(target=self._serve, daemon=True)
        self.thread.start()

    def stop(self) -> None:
        self.stop_evt.set()
        if self.thread is not None:
            self.thread.join(3)
        if self.sock is not None:
            try:
                self.sock.close()
            except OSError:
                pass

    @property
    def transfers(self) -> int:
        return self.active

    # -- main loop --

    def _serve(self) -> None:
        sock = self.sock
        while not self.stop_evt.is_set():
            try:
                ready, _, _ = select.select([sock], [], [], 0.5)
                if not ready:
                    continue
                data, addr = sock.recvfrom(2048)
            except OSError:
                break
            if len(data) < 4:
                continue
            opcode = struct.unpack('!H', data[:2])[0]
            if opcode not in (RRQ, WRQ):
                continue  # stray packet for a transfer that already finished
            with self.lock:
                busy = self.active >= MAX_TRANSFERS
                if not busy:
                    self.active += 1
            if busy:
                sock.sendto(_err(E_UNDEFINED, 'Server busy'), addr)
                continue
            threading.Thread(target=self._transfer, args=(opcode, data[2:], addr),
                             daemon=True).start()

    # -- helpers --

    def _resolve(self, name: str) -> str:
        """Map a requested name to a path inside root, or raise PermissionError."""
        name = name.replace('\\', '/').lstrip('/')
        full = os.path.realpath(os.path.join(self.root, name))
        if full != self.root and not full.startswith(self.root + os.sep):
            raise PermissionError(name)
        return full

    @staticmethod
    def _parse_request(body: bytes) -> Tuple[str, str, Dict[str, str]]:
        parts = body.split(b'\0')
        if len(parts) < 3:
            raise ValueError('bad request')
        name = parts[0].decode('utf-8', 'replace')
        mode = parts[1].decode('ascii', 'replace').lower()
        opts = {}  # type: Dict[str, str]
        rest = parts[2:]
        for i in range(0, len(rest) - 1, 2):
            opts[rest[i].decode('ascii', 'replace').lower()] = rest[i + 1].decode('ascii', 'replace')
        return name, mode, opts

    # -- one transfer --

    def _transfer(self, opcode: int, body: bytes, addr: Tuple[str, int]) -> None:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        name = ''
        try:
            # Reply from the port the request came to, not a new random port.
            # Firewalls track one UDP flow and drop replies from other ports.
            if self.reuse and _reuse_port(sock):
                sock.bind(('0.0.0.0', self.port))
                sock.connect(addr)
            else:
                sock.bind(('0.0.0.0', 0))
            try:
                name, mode, opts = self._parse_request(body)
            except ValueError:
                _tx(sock, _err(E_ILLEGAL, 'Malformed request'), addr)
                return
            if mode not in ('octet', 'netascii'):
                _tx(sock, _err(E_ILLEGAL, 'Only octet mode is supported'), addr)
                return
            try:
                path = self._resolve(name)
            except PermissionError:
                _tx(sock, _err(E_ACCESS, 'Access violation'), addr)
                self.on_event('warn', 'TFTP request outside the storage folder from {}'.format(addr[0]))
                return
            if opcode == RRQ:
                self._send_file(sock, addr, path, name, opts)
            else:
                self._receive_file(sock, addr, path, name, opts)
        except Exception as e:
            self.on_event('warn', 'TFTP transfer of "{}" with {} failed: {}'.format(
                name[:80], addr[0], e))
        finally:
            sock.close()
            with self.lock:
                self.active -= 1

    @staticmethod
    def _negotiate(opts: Dict[str, str], tsize_value: Optional[int]) -> Tuple[int, int, bytes]:
        """Return (blksize, timeout, OACK payload or b'')."""
        blksize, timeout, oack = DEFAULT_BLKSIZE, DEFAULT_TIMEOUT, b''
        if 'blksize' in opts:
            try:
                size = int(opts['blksize'])
                if 8 <= size:
                    blksize = min(size, MAX_BLKSIZE)
                    oack += b'blksize\0' + str(blksize).encode() + b'\0'
            except ValueError:
                pass
        if 'timeout' in opts:
            try:
                value = int(opts['timeout'])
                if 1 <= value <= 255:
                    timeout = value
                    oack += b'timeout\0' + str(value).encode() + b'\0'
            except ValueError:
                pass
        if 'tsize' in opts and tsize_value is not None:
            oack += b'tsize\0' + str(tsize_value).encode() + b'\0'
        return blksize, timeout, oack

    def _recv(self, sock: socket.socket, addr: Tuple[str, int], timeout: float) -> Optional[bytes]:
        """Wait for a packet from addr. Returns None on timeout."""
        sock.settimeout(timeout)
        while True:
            try:
                data, src = sock.recvfrom(MAX_BLKSIZE + 8)
            except socket.timeout:
                return None
            if src != addr:
                _tx(sock, _err(E_TID, 'Unknown transfer ID'), src)
                continue
            return data

    def _send_file(self, sock: socket.socket, addr: Tuple[str, int], path: str,
                   name: str, opts: Dict[str, str]) -> None:
        if not os.path.isfile(path):
            _tx(sock, _err(E_NOT_FOUND, 'File not found'), addr)
            return
        size = os.path.getsize(path)
        blksize, timeout, oack = self._negotiate(opts, size)
        with open(path, 'rb') as fh:
            if oack:
                packet = struct.pack('!H', OACK) + oack
                if not self._send_and_wait_ack(sock, addr, packet, 0, timeout):
                    raise IOError('client did not accept the options')
            block = 1
            while True:
                chunk = fh.read(blksize)
                packet = struct.pack('!HH', DATA, block & 0xFFFF) + chunk
                if not self._send_and_wait_ack(sock, addr, packet, block & 0xFFFF, timeout):
                    raise IOError('timed out waiting for the client')
                if len(chunk) < blksize:
                    break
                block += 1
        self.on_event('download', 'TFTP: {} downloaded {} ({} bytes)'.format(addr[0], name, size))

    def _send_and_wait_ack(self, sock: socket.socket, addr: Tuple[str, int],
                           packet: bytes, block: int, timeout: float) -> bool:
        for _ in range(RETRIES):
            _tx(sock, packet, addr)
            while True:
                data = self._recv(sock, addr, timeout)
                if data is None:
                    break  # timed out: resend
                if len(data) >= 4:
                    op, num = struct.unpack('!HH', data[:4])
                    if op == ERROR:
                        raise IOError('client reported an error')
                    if op == ACK and num == block:
                        return True
                # Duplicate or stray ACK: keep waiting rather than resending
        return False

    def _receive_file(self, sock: socket.socket, addr: Tuple[str, int], path: str,
                      name: str, opts: Dict[str, str]) -> None:
        if not self.allow_write:
            _tx(sock, _err(E_ACCESS, 'Uploads are disabled'), addr)
            self.on_event('warn', 'TFTP upload of {} from {} refused (uploads disabled)'.format(
                name[:80], addr[0]))
            return
        folder = os.path.dirname(path)
        if not os.path.isdir(folder) or os.path.isdir(path) or path == self.root:
            _tx(sock, _err(E_ACCESS, 'Cannot write there'), addr)
            return
        if path.endswith('.part'):
            _tx(sock, _err(E_ACCESS, 'Cannot write there'), addr)
            return
        try:
            declared = int(opts.get('tsize', '0'))
        except ValueError:
            declared = 0
        st = os.statvfs(folder)
        if declared and declared + self.min_free > st.f_bavail * st.f_frsize:
            _tx(sock, _err(E_DISK_FULL, 'Not enough free space'), addr)
            return

        blksize, timeout, oack = self._negotiate(opts, None)
        if 'tsize' in opts:
            oack += b'tsize\0' + str(declared).encode() + b'\0'
        first = struct.pack('!H', OACK) + oack if oack else struct.pack('!HH', ACK, 0)
        part = '{}.{}.part'.format(path, threading.get_ident())
        received = 0
        expected = 1
        last_reply = first
        done = False
        try:
            with open(part, 'wb') as fh:
                _tx(sock, first, addr)
                retries = 0
                while not done:
                    data = self._recv(sock, addr, timeout)
                    if data is None:
                        retries += 1
                        if retries >= RETRIES:
                            raise IOError('timed out waiting for the client')
                        _tx(sock, last_reply, addr)
                        continue
                    if len(data) < 4:
                        continue
                    op, num = struct.unpack('!HH', data[:4])
                    if op == ERROR:
                        raise IOError('client reported an error')
                    if op != DATA:
                        continue
                    if num == (expected & 0xFFFF):
                        payload = data[4:]
                        fh.write(payload)
                        received += len(payload)
                        if received // (1024 * 1024) != (received - len(payload)) // (1024 * 1024):
                            st = os.statvfs(folder)
                            if st.f_bavail * st.f_frsize < self.min_free // 2:
                                _tx(sock, _err(E_DISK_FULL, 'Disk full'), addr)
                                raise IOError('ran out of free space')
                        last_reply = struct.pack('!HH', ACK, num)
                        _tx(sock, last_reply, addr)
                        retries = 0
                        expected += 1
                        done = len(payload) < blksize
                    elif num == ((expected - 1) & 0xFFFF):
                        _tx(sock, last_reply, addr)  # client missed our ACK
            os.replace(part, path)
        except Exception:
            try:
                os.remove(part)
            except OSError:
                pass
            raise
        self.on_event('upload', 'TFTP: {} uploaded {} ({} bytes)'.format(addr[0], name, received))
