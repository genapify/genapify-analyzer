"""Run with: cd sidecar && .venv/bin/python -m unittest discover -s tests"""

import asyncio
import sys
import unittest

from analyzer_kernel.kernel import Kernel


class FakeBridge:
    """Stands in for the engine: nothing a cell registers is kept."""

    def register(self, name, table):
        return None

    def query(self, sql):
        raise AssertionError("no cell in these tests asks the engine")


class KernelTest(unittest.TestCase):
    def setUp(self):
        self.messages = []
        self.stdout, self.stderr = sys.stdout, sys.stderr
        self.kernel = Kernel(self.messages.append, FakeBridge())

    def tearDown(self):
        # The kernel sends what a cell prints to the app; here that would be the test runner's output.
        sys.stdout, sys.stderr = self.stdout, self.stderr

    def run_cell(self, source):
        asyncio.run(self.kernel.execute({"cell": "c1", "source": source}))
        return [m for m in self.messages if m["type"] == "status"]

    def test_a_cell_that_runs_ends_with_a_status(self):
        self.assertEqual(
            self.run_cell("x = 1\nx"),
            [
                {"type": "status", "cell": "c1", "state": "running"},
                {"type": "status", "cell": "c1", "state": "done"},
            ],
        )

    def test_a_cell_that_fails_ends_with_a_status(self):
        self.assertEqual(self.run_cell("1 / 0")[-1]["state"], "error")

    def test_source_that_cannot_be_read_ends_with_a_status(self):
        # A NUL byte: on Python 3.11 and earlier ast.parse raises ValueError, which
        # analyze() does not catch.
        statuses = self.run_cell("x = 1\x00")
        self.assertEqual(statuses[-1], {"type": "status", "cell": "c1", "state": "error"})
        self.assertTrue([m for m in self.messages if m["type"] == "error"], "the failure is reported")
        self.assertFalse(self.kernel.executing, "nothing is left running")
        self.assertIsNone(self.kernel.cell)

    def test_source_too_deep_to_parse_ends_with_a_status(self):
        # A long sum is parsed into a tree too deep to build: RecursionError, which
        # analyze() does not catch either.
        statuses = self.run_cell("x = " + "1 + " * 100_000 + "1")
        self.assertEqual(statuses[-1], {"type": "status", "cell": "c1", "state": "error"})
        errors = [m for m in self.messages if m["type"] == "error"]
        self.assertEqual(errors[0]["ename"], "RecursionError")
        self.assertFalse(self.kernel.executing, "nothing is left running")

    def test_a_cell_still_runs_after_one_that_could_not_be_read(self):
        self.run_cell("x = " + "1 + " * 100_000 + "1")
        self.assertEqual(self.run_cell("y = 2\ny")[-1]["state"], "done")
