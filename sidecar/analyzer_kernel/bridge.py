"""Loopback channel to the app's DuckDB engine.

Each frame is a 4-byte big-endian length followed by that many bytes. A request is
a JSON header and an optional payload; the reply is a JSON header and a payload.
"""

from __future__ import annotations

import json
import socket
import struct

import pyarrow as pa


class EngineError(RuntimeError):
    """The engine refused a query or could not register a table."""


class Bridge:
    def __init__(self, addr: str) -> None:
        host, _, port = addr.rpartition(":")
        self._sock = socket.create_connection((host, int(port)))
        self._sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)

    def _recv(self, n: int) -> bytes:
        chunks = []
        while n:
            chunk = self._sock.recv(n)
            if not chunk:
                raise ConnectionError("the app closed the data channel")
            chunks.append(chunk)
            n -= len(chunk)
        return b"".join(chunks)

    def _roundtrip(self, header: dict, payload: bytes = b"") -> bytes:
        head = json.dumps(header).encode()
        self._sock.sendall(struct.pack(">I", len(head)) + head + struct.pack(">I", len(payload)) + payload)
        (n,) = struct.unpack(">I", self._recv(4))
        reply = json.loads(self._recv(n))
        (n,) = struct.unpack(">I", self._recv(4))
        body = self._recv(n) if n else b""
        if not reply.get("ok"):
            raise EngineError(reply.get("error", "unknown engine error"))
        return body

    def query(self, sql: str) -> pa.Table:
        """Runs SQL against the notebook's engine and returns the rows as an Arrow table."""
        with pa.ipc.open_stream(self._roundtrip({"op": "sql", "sql": sql})) as reader:
            return reader.read_all()

    def register(self, name: str, table: pa.Table) -> None:
        """Exposes an Arrow table to SQL cells under `name`."""
        sink = pa.BufferOutputStream()
        with pa.ipc.new_stream(sink, table.schema) as writer:
            writer.write_table(table)
        self._roundtrip({"op": "register", "name": name}, sink.getvalue().to_pybytes())
