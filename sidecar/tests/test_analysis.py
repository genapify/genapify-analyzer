"""Run with: sidecar/.venv/bin/python -m unittest discover -s sidecar/tests"""

import unittest

from analyzer_kernel.analysis import analyze


def defs(source):
    return {d["name"]: d["import"] for d in analyze(source)["defs"]}


class AnalysisTest(unittest.TestCase):
    def test_finds_definitions_and_uses(self):
        source = "import polars as pl\n\ntop = sql('SELECT * FROM top_regions')\ntop.head(10)\n"
        result = analyze(source)
        self.assertEqual(defs(source), {"pl": "polars", "top": None})
        self.assertEqual(result["uses"], ["sql"])
        self.assertEqual(result["sql"], ["SELECT * FROM top_regions"])
        self.assertEqual(result["errors"], [])

    def test_names_inside_functions_are_local(self):
        source = "def clean(df):\n    total = df.sum()\n    return total\n"
        self.assertEqual(defs(source), {"clean": None})
        self.assertEqual(analyze(source)["uses"], [])

    def test_a_function_body_uses_names_from_other_cells(self):
        source = "def clean():\n    return top.height\n"
        self.assertEqual(analyze(source)["uses"], ["top"])

    def test_changing_a_name_from_another_cell_is_an_error(self):
        result = analyze("df['x'] = 1\n")
        self.assertEqual(result["uses"], ["df"])
        self.assertIn("defined in another cell", result["errors"][0])

    def test_changing_a_local_name_is_fine(self):
        self.assertEqual(analyze("df = sql('SELECT 1')\ndf['x'] = 1\n")["errors"], [])

    def test_updating_a_name_from_another_cell_is_an_error(self):
        self.assertIn("cannot update 'total'", analyze("total += 1\n")["errors"][0])

    def test_star_imports_are_rejected(self):
        self.assertIn("import *", analyze("from polars import *\n")["errors"][0])

    def test_syntax_errors_are_reported(self):
        self.assertIn("SyntaxError", analyze("x = (")["errors"][0])

    def test_dynamic_sql_is_not_tracked(self):
        self.assertEqual(analyze("name = 'top'\nsql(f'SELECT * FROM {name}')\n")["sql"], [])


if __name__ == "__main__":
    unittest.main()
