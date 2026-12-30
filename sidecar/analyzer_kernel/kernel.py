"""The Python kernel: an embedded IPython shell that runs cells and reports what they produce."""

from __future__ import annotations

import asyncio
import base64
import inspect
import json
import queue
import signal
import sys
import threading
import traceback
from typing import Callable

import pyarrow as pa
from IPython.core.displayhook import DisplayHook
from IPython.core.displaypub import DisplayPublisher
from IPython.core.interactiveshell import InteractiveShell

from .analysis import analyze
from .bridge import Bridge

Emit = Callable[[dict], None]


def _as_arrow(value: object) -> pa.Table | None:
    """An Arrow table for a DataFrame-like value, or None for anything else."""
    try:
        import polars as pl

        if isinstance(value, pl.DataFrame):
            return value.to_arrow()
    except Exception:
        pass
    try:
        import pandas as pd

        if isinstance(value, pd.DataFrame):
            return pa.Table.from_pandas(value, preserve_index=False)
    except Exception:
        pass
    if isinstance(value, pa.Table):
        return value
    if isinstance(value, pa.RecordBatch):
        return pa.Table.from_batches([value])
    return None


def _clean(data: dict) -> dict:
    """Makes a MIME bundle JSON-safe."""
    out = {}
    for mime, value in data.items():
        if isinstance(value, bytes):
            # Inline images already arrive as base64 text.
            value = value.decode("ascii") if mime.startswith("image/") else base64.b64encode(value).decode()
        elif value is not None and not isinstance(value, (str, dict, list, int, float, bool)):
            value = repr(value)
        out[mime] = value
    return out


class _Stream:
    """Stands in for stdout or stderr and forwards what is written to the app."""

    def __init__(self, emit: Emit, name: str, cell: Callable[[], str | None]) -> None:
        self._emit, self._name, self._cell = emit, name, cell
        self._lock = threading.Lock()

    def write(self, text: str) -> int:
        cell = self._cell()
        if cell and text:
            with self._lock:
                self._emit({"type": "stream", "cell": cell, "name": self._name, "text": text})
        return len(text)

    def flush(self) -> None:
        pass

    def isatty(self) -> bool:
        return False

    def writable(self) -> bool:
        return True


class _Publisher(DisplayPublisher):
    """Forwards `display(...)` calls to the app."""

    def __init__(self, emit: Emit, cell: Callable[[], str | None]) -> None:
        super().__init__()
        self._emit, self._cell = emit, cell

    def publish(self, data, metadata=None, source=None, *, transient=None, update=False) -> None:
        cell = self._cell()
        if cell:
            self._emit({"type": "display", "cell": cell, "data": _clean(data)})

    def clear_output(self, wait: bool = False) -> None:
        pass


class _Hook(DisplayHook):
    """Captures the value of the cell's last expression."""

    def __init__(self, shell: InteractiveShell, emit: Emit, cell: Callable[[], str | None]) -> None:
        super().__init__(shell=shell)
        self._emit, self._cell = emit, cell
        self.bundle: dict | None = None

    def write_output_prompt(self) -> None:
        pass

    def write_format_data(self, format_dict, md_dict=None) -> None:
        self.bundle = format_dict

    def finish_displayhook(self) -> None:
        result = self.exec_result.result if self.exec_result else None
        # A frame is shown as a table by the kernel, not as text.
        if self.bundle is not None and self._cell() and _as_arrow(result) is None:
            self._emit({"type": "display", "cell": self._cell(), "data": _clean(self.bundle)})
        self.bundle = None


class Kernel:
    def __init__(self, emit: Emit, bridge: Bridge) -> None:
        self.emit = emit
        self.bridge = bridge
        self.cell: str | None = None
        self.requests: "queue.Queue[dict | None]" = queue.Queue()
        self.loop: asyncio.AbstractEventLoop | None = None
        self.executing = False
        self.cell_defs: dict[str, list[str]] = {}

        self.shell = InteractiveShell.instance()
        self.shell.display_pub = _Publisher(emit, lambda: self.cell)
        hook = _Hook(self.shell, emit, lambda: self.cell)
        self.shell.displayhook = hook
        # Cells call sys.displayhook, which the trap installed with the hook it had at startup.
        self.shell.display_trap.hook = hook
        sys.stdout = _Stream(emit, "stdout", lambda: self.cell)
        sys.stderr = _Stream(emit, "stderr", lambda: self.cell)
        self.shell.user_ns["sql"] = self.sql

    def sql(self, query: str, as_: str = "polars"):
        """Runs SQL against the notebook's engine. Returns a Polars frame, or `as_="pandas"` / `as_="arrow"`."""
        table = self.bridge.query(query)
        if as_ == "arrow":
            return table
        if as_ == "pandas":
            return table.to_pandas()
        import polars as pl

        return pl.from_arrow(table)

    async def serve(self) -> None:
        self.loop = asyncio.get_running_loop()

        def on_sigint(signum, frame):
            if self.executing:
                raise KeyboardInterrupt

        signal.signal(signal.SIGINT, on_sigint)
        threading.Thread(target=self._read_stdin, daemon=True).start()
        running: asyncio.Task | None = None
        while True:
            msg = await self.loop.run_in_executor(None, self.requests.get)
            if msg is None:
                break
            kind = msg.get("type")
            if kind == "analyze":
                try:
                    self.emit({"type": "analysis", "id": msg["id"], **analyze(msg["source"])})
                except Exception as exc:
                    # Source that cannot be parsed at all still gets an answer, so the app is not left waiting for one.
                    self.emit({
                        "type": "analysis",
                        "id": msg["id"],
                        "defs": [],
                        "uses": [],
                        "sql": [],
                        "errors": [f"{type(exc).__name__}: {exc}"],
                    })
            elif kind == "execute":
                # The cell runs beside the loop, so that a request to analyse a cell is
                # answered while it runs. Only one cell runs at a time, though.
                if running is not None:
                    try:
                        await running
                    except Exception:
                        pass
                running = asyncio.create_task(self.execute(msg))
                running.add_done_callback(self._cell_ended)
            elif kind == "shutdown":
                break

    def _read_stdin(self) -> None:
        # Whatever happens, the main loop must learn that no more requests are coming.
        try:
            for line in sys.__stdin__:
                line = line.strip()
                if line:
                    try:
                        self.requests.put(json.loads(line))
                    except ValueError:
                        self.emit({"type": "log", "text": f"ignored input: {line[:200]}"})
        except Exception:
            self.emit({"type": "log", "text": f"stdin reader failed: {traceback.format_exc()}"})
        self.requests.put(None)

    async def execute(self, msg: dict) -> None:
        """Runs one cell.

        However the run fails, it ends with a status: the app waits for one for as long
        as it takes, so a cell that reported nothing would leave the notebook running.
        """
        cell = msg["cell"]
        self.cell = cell
        self.emit({"type": "status", "cell": cell, "state": "running"})
        try:
            await self._run(cell, msg["source"])
        except BaseException as exc:  # nothing below got to report it
            self._report_error(cell, exc)
            self.emit({"type": "status", "cell": cell, "state": "error"})
        finally:
            self.executing = False
            self.cell = None

    def _cell_ended(self, task: asyncio.Task) -> None:
        """Says so when a cell ended by raising, which nothing else would have seen."""
        if task.cancelled():
            return
        exc = task.exception()
        if exc is not None:
            self.emit({"type": "log", "text": f"a cell ended unexpectedly: {''.join(traceback.format_exception(exc))}"})

    async def _run(self, cell: str, source: str) -> None:
        # Reading the source can fail before the cell runs at all: a NUL byte in it, or
        # nesting too deep to parse.
        try:
            defs = [d["name"] for d in analyze(source)["defs"]]
        except BaseException as exc:
            self._report_error(cell, exc)
            self.emit({"type": "status", "cell": cell, "state": "error"})
            return
        # Names this cell used to define and no longer does leave the namespace.
        for name in set(self.cell_defs.get(cell, [])) - set(defs):
            self.shell.user_ns.pop(name, None)
        self.cell_defs[cell] = defs

        failed = False
        self.executing = True
        try:
            # IPython 9 wants the transformed cell passed in; older versions do it themselves.
            kwargs = {}
            if "transformed_cell" in inspect.signature(self.shell.run_cell_async).parameters:
                try:
                    kwargs["transformed_cell"] = self.shell.transform_cell(source)
                    kwargs["preprocessing_exc_tuple"] = None
                except Exception:
                    kwargs["transformed_cell"] = source
                    kwargs["preprocessing_exc_tuple"] = sys.exc_info()
            result = await self.shell.run_cell_async(source, store_history=False, silent=False, **kwargs)
            error = result.error_before_exec or result.error_in_exec
            if error is not None:
                failed = True
                self._report_error(cell, error)
            shown = result.result
        except BaseException as exc:  # KeyboardInterrupt and SystemExit must not stop the kernel.
            failed = True
            shown = None
            self._report_error(cell, exc)
        finally:
            self.executing = False

        registered = []
        for name in defs:
            table = _as_arrow(self.shell.user_ns.get(name))
            if table is None:
                continue
            try:
                self.bridge.register(name, table)
                registered.append(name)
            except Exception as exc:
                self.emit({"type": "log", "text": f"could not expose '{name}' to SQL: {exc}"})
        if registered:
            self.emit({"type": "registered", "cell": cell, "names": registered})

        # The value of the cell's last expression, if it had one.
        table = _as_arrow(shown) if shown is not None else None
        if table is not None:
            name = f"_out_{cell.replace('-', '_')}"
            try:
                self.bridge.register(name, table)
                self.emit({
                    "type": "result",
                    "cell": cell,
                    "table": {
                        "name": name,
                        "rows": table.num_rows,
                        "columns": [{"name": f.name, "type": str(f.type)} for f in table.schema],
                    },
                })
            except Exception as exc:
                self.emit({"type": "log", "text": f"could not show the result as a table: {exc}"})

        self.emit({"type": "status", "cell": cell, "state": "error" if failed else "done"})

    def _report_error(self, cell: str, exc: BaseException) -> None:
        lines = traceback.format_exception(type(exc), exc, exc.__traceback__)
        self.emit({
            "type": "error",
            "cell": cell,
            "ename": type(exc).__name__,
            "evalue": str(exc),
            "traceback": [line.rstrip("\n") for line in lines],
        })
