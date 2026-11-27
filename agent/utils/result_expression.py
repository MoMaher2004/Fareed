"""Evaluate Python-style expressions containing #123 result references."""

import ast
import io
import operator
import re
import tokenize
from collections.abc import Mapping


results = {}

_REFERENCE = re.compile(r"#[0-9]+(?!\w)")
_REFERENCE_PREFIX = "_result_ref_"

_BINARY = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.Div: operator.truediv,
    ast.FloorDiv: operator.floordiv,
    ast.Mod: operator.mod,
    ast.Pow: operator.pow,
}
_UNARY = {ast.Not: operator.not_, ast.UAdd: operator.pos, ast.USub: operator.neg}
_COMPARISON = {
    ast.Eq: operator.eq,
    ast.NotEq: operator.ne,
    ast.Lt: operator.lt,
    ast.LtE: operator.le,
    ast.Gt: operator.gt,
    ast.GtE: operator.ge,
    ast.In: lambda item, container: item in container,
    ast.NotIn: lambda item, container: item not in container,
    ast.Is: operator.is_,
    ast.IsNot: operator.is_not,
}
_ALLOWED_NODES = (
    ast.Expression, ast.Constant, ast.Name, ast.Load, ast.Attribute,
    ast.Subscript, ast.Slice, ast.List, ast.Tuple, ast.Dict,
    ast.BinOp, ast.UnaryOp, ast.Compare, ast.BoolOp, ast.And, ast.Or,
    *_BINARY, *_UNARY, *_COMPARISON,
)


def _rewrite_references(source):
    """Replace references outside quoted text with temporary Python names."""
    line_offsets = [0, *(match.end() for match in re.finditer("\n", source))]
    parts = []
    references = {}
    last_end = 0

    # Mask hashes for tokenization so Python does not see them as comments.
    # Parse the rewritten expression using the untouched original text.
    masked = source.replace("#", "~")
    try:
        for token in tokenize.generate_tokens(io.StringIO(masked).readline):
            if token.type == tokenize.NAME:
                if token.string.startswith(_REFERENCE_PREFIX):
                    raise SyntaxError("Use # followed by a result ID")
            if token.type != tokenize.OP or token.string != "~":
                continue

            line, column = token.start
            offset = line_offsets[line - 1] + column
            if source[offset] != "#":
                continue

            match = _REFERENCE.match(source, offset)
            if match is None:
                raise SyntaxError("Expected an integer result ID after #")

            name = f"{_REFERENCE_PREFIX}{len(references)}"
            references[name] = int(match.group()[1:])
            parts.extend((source[last_end:offset], f"({name})"))
            last_end = match.end()
    except tokenize.TokenError as error:
        raise SyntaxError(error.args[0]) from error

    parts.append(source[last_end:])
    return "".join(parts), references


def _evaluate(node, references, result_values):
    def value(child):
        return _evaluate(child, references, result_values)

    if isinstance(node, ast.Constant):
        return node.value
    if isinstance(node, ast.Name):
        return result_values[references[node.id]]
    if isinstance(node, ast.Attribute):
        target = value(node.value)
        if isinstance(target, Mapping):
            return target[node.attr]
        if node.attr.startswith("_"):
            raise AttributeError(f"Private attribute: {node.attr}")
        return getattr(target, node.attr)
    if isinstance(node, ast.Subscript):
        return value(node.value)[value(node.slice)]
    if isinstance(node, ast.Slice):
        bounds = (node.lower, node.upper, node.step)
        return slice(*(value(bound) if bound is not None else None for bound in bounds))
    if isinstance(node, ast.List):
        return [value(item) for item in node.elts]
    if isinstance(node, ast.Tuple):
        return tuple(value(item) for item in node.elts)
    if isinstance(node, ast.Dict):
        return {value(key): value(item) for key, item in zip(node.keys, node.values)}
    if isinstance(node, ast.BinOp):
        return _BINARY[type(node.op)](value(node.left), value(node.right))
    if isinstance(node, ast.UnaryOp):
        return _UNARY[type(node.op)](value(node.operand))
    if isinstance(node, ast.BoolOp):
        operands = iter(node.values)
        result = value(next(operands))
        stop_on = isinstance(node.op, ast.Or)
        for operand in operands:
            if bool(result) == stop_on:
                return result
            result = value(operand)
        return result
    if isinstance(node, ast.Compare):
        left = value(node.left)
        comparisons = list(zip(node.ops, node.comparators))
        for index, (op, comparator) in enumerate(comparisons):
            right = value(comparator)
            outcome = _COMPARISON[type(op)](left, right)
            if index == len(comparisons) - 1 or not outcome:
                return outcome
            left = right

    raise SyntaxError(f"Unsupported expression: {type(node).__name__}")


def evaluate_expression(expression):
    """Return the value of an expression using this module's global results.

    Supported syntax includes literals, #ID lookups, dot access, indexing,
    arithmetic, comparisons, and short-circuit and/or/not. Dot access reads
    keys on mappings and public attributes on other objects.
    """
    source = expression.strip()
    # Also accept a string literal with escaped outer double quotes.
    if source.startswith(r'\"') and source.endswith(r'\"') and len(source) >= 4:
        source = '"' + source[2:-2] + '"'

    source, references = _rewrite_references(source)
    tree = ast.parse(source, mode="eval")
    for node in ast.walk(tree):
        if not isinstance(node, _ALLOWED_NODES):
            raise SyntaxError(f"Unsupported expression: {type(node).__name__}")
        if isinstance(node, ast.Name) and node.id not in references:
            raise SyntaxError(f"Unknown name: {node.id}")
        if isinstance(node, ast.Dict) and None in node.keys:
            raise SyntaxError("Dictionary unpacking is unsupported")

    return _evaluate(tree.body, references, results)
