"""Entry point: `python -m analyzer_kernel`.

Speaks newline-delimited JSON with the app over stdin and a private copy of stdout.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import threading
import traceback

from .bridge import Bridge
from .kernel import Kernel


def main() -> None:
    # Keep a private copy of stdout for the protocol. Anything else that prints to
    # stdout goes to stderr, so it cannot corrupt the message stream.
    proto = os.fdopen(os.dup(1), "w", buffering=1, encoding="utf-8")
    os.dup2(2, 1)

    def emit(msg: dict) -> None:
        try:
            proto.write(json.dumps(msg) + "\n")
            proto.flush()
        except Exception:
            pass

    def on_thread_crash(args) -> None:
        emit({"type": "log", "text": "".join(traceback.format_exception(args.exc_type, args.exc_value, args.exc_traceback))})

    threading.excepthook = on_thread_crash

    bridge = Bridge(os.environ["ANALYZER_DATA_ADDR"])
    kernel = Kernel(emit, bridge)
    emit({"type": "ready", "version": sys.version.split()[0]})
    asyncio.run(kernel.serve())


if __name__ == "__main__":
    main()
