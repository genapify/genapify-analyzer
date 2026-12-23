"""Static analysis of a Python cell: what it defines, what it uses, and which rules it breaks.

The notebook is a graph: a cell may only define names no other cell defines, and it
may not change a name defined elsewhere. This module finds those names from the AST.
"""

from __future__ import annotations

import ast
import builtins

_BUILTINS = frozenset(dir(builtins))


def _names(node: ast.AST) -> list[str]:
    """Plain names bound by a target, through tuples and starred items."""
    return [n.id for n in ast.walk(node) if isinstance(n, ast.Name)]


def _root(node: ast.AST) -> str | None:
    """The name an attribute or item target hangs off, such as `df` in `df["x"] = 1`."""
    while isinstance(node, (ast.Attribute, ast.Subscript)):
        node = node.value
    return node.id if isinstance(node, ast.Name) else None


def analyze(source: str) -> dict:
    try:
        tree = ast.parse(source)
    except SyntaxError as exc:
        return {"defs": [], "uses": [], "sql": [], "errors": [f"SyntaxError: {exc.msg} (line {exc.lineno})"]}

    defs: dict[str, str | None] = {}
    errors: list[str] = []

    def define(name: str, module: str | None = None) -> None:
        if name in defs and defs[name] != module:
            errors.append(f"'{name}' is defined twice in this cell")
        defs[name] = module

    def changed(target: ast.AST) -> None:
        root = _root(target)
        if root and root not in defs:
            errors.append(f"cannot change '{root}' here: it is defined in another cell. Assign a new name instead.")

    for stmt in tree.body:
        if isinstance(stmt, (ast.Import, ast.ImportFrom)):
            for alias in stmt.names:
                if alias.name == "*":
                    errors.append("`from ... import *` is not allowed: the cell cannot tell what it defines")
                    continue
                module = alias.name if isinstance(stmt, ast.Import) else (stmt.module or "")
                define(alias.asname or alias.name.split(".")[0], module)
        elif isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            define(stmt.name)
        elif isinstance(stmt, ast.Assign):
            for target in stmt.targets:
                if isinstance(target, (ast.Name, ast.Tuple, ast.List)):
                    for name in _names(target):
                        define(name)
                else:
                    changed(target)
        elif isinstance(stmt, ast.AnnAssign):
            if isinstance(stmt.target, ast.Name):
                define(stmt.target.id)
            else:
                changed(stmt.target)
        elif isinstance(stmt, ast.AugAssign):
            if isinstance(stmt.target, ast.Name):
                if stmt.target.id not in defs:
                    errors.append(
                        f"cannot update '{stmt.target.id}' here: it is defined in another cell. Assign a new name instead."
                    )
            else:
                changed(stmt.target)
        elif isinstance(stmt, (ast.For, ast.AsyncFor)):
            for name in _names(stmt.target):
                define(name)
        elif isinstance(stmt, (ast.With, ast.AsyncWith)):
            for item in stmt.items:
                if item.optional_vars is not None:
                    for name in _names(item.optional_vars):
                        define(name)
        elif isinstance(stmt, ast.Delete):
            for target in stmt.targets:
                changed(target)

    # Every name bound anywhere in the cell, including inside functions, is local to it.
    local = set(defs)
    for node in ast.walk(tree):
        if isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
            local.add(node.id)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            local.add(node.name)
            args = getattr(node, "args", None)
            if args:
                for arg in [*args.posonlyargs, *args.args, *args.kwonlyargs, args.vararg, args.kwarg]:
                    if arg:
                        local.add(arg.arg)
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            for alias in node.names:
                local.add(alias.asname or alias.name.split(".")[0])

    uses = {
        node.id
        for node in ast.walk(tree)
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load) and node.id not in local and node.id not in _BUILTINS
    }

    sql = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "sql" and node.args:
            first = node.args[0]
            if isinstance(first, ast.Constant) and isinstance(first.value, str):
                sql.append(first.value)

    return {
        "defs": [{"name": name, "import": module} for name, module in defs.items()],
        "uses": sorted(uses),
        "sql": sql,
        "errors": errors,
    }
