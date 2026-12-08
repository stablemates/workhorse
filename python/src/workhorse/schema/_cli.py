"""The ``workhorse-schema`` command: ``install`` and ``migrate`` without Node.js.

The command gives the report lines, the refusal sentences, the usage errors, and the exit codes of
``workhorse schema install`` and ``workhorse schema migrate`` of the Node.js CLI in
``typescript/core/src/cli/workhorse.ts``. It prints no stack trace for a refusal or a database
error. Two outputs are not the same. For a connection that the command could not open, it never
prints the text of the driver, because that text can quote the database URL. A usage error never
prints the value of an argument, because the argument can be a database URL.
``schema status`` and ``schema contract`` stay in the Node.js CLI.
"""

from __future__ import annotations

import os
import re
import sys
from collections.abc import Mapping, Sequence
from typing import Literal, TextIO

import psycopg

from ._runner import (
    SchemaConnectionError,
    SchemaError,
    SchemaMigrationStepError,
    check_format,
    connect,
    embedded_schema_plan,
    install,
    install_report,
    migrate,
    migrate_report,
)

COMMAND = "workhorse-schema"

USAGE_EXIT_CODE = 64
"""The exit code of a usage error, as ``USAGE_EXIT_CODE`` of the Node.js CLI."""

SCHEMA_HELP = f"""Usage:
  {COMMAND} install [options]
  {COMMAND} migrate [options]

Commands:
  install  Install the Workhorse schema into a clean database.
  migrate  Apply the ordered forward-only migrations to an installed schema.

The "schema contract" and "schema status" commands are in the Node.js CLI of
@stablemates/workhorse: "workhorse schema contract" and "workhorse schema status".

Use "{COMMAND} <command> --help" for command options.
"""

DATABASE_HELP = (
    "  --database-url <url>  Database URL. This takes precedence over all other sources.\n"
    "\n"
    "The fallback order is WORKHORSE_DATABASE_URL, then DATABASE_URL.\n"
)

SCHEMA_INSTALL_HELP = f"""Usage: {COMMAND} install [options]

Options:
{DATABASE_HELP}  --help, -h              Show this help.
"""

SCHEMA_MIGRATE_HELP = f"""Usage: {COMMAND} migrate [options]

Options:
{DATABASE_HELP}  --help, -h              Show this help.

Run this from a deployment step before processes from the new release start. Each migration commits
one version step in its own transaction behind the workhorse:schema-migration advisory lock. An
already-current schema is left unchanged.

The run applies additive steps and stops before a contract step, which only "workhorse schema
contract" of the Node.js CLI applies. The stop is reported, not an error: the schema still serves
every protocol it served.

If a step fails, the first line of the error names the step. The lines after it show the PostgreSQL
message, SQLSTATE, DETAIL, and HINT of the cause, when PostgreSQL gives them. For a SQLSTATE that
starts with 22 or 23, a field that can quote the values of a row or an input is withheld.
"""

_NODE_ONLY_ACTIONS = ("contract", "status")

DatabaseUrlSource = Literal["--database-url", "WORKHORSE_DATABASE_URL", "DATABASE_URL"]


class UsageError(Exception):
    """A command line that the command does not accept. It exits with `USAGE_EXIT_CODE`.

    The message never holds the value of an argument or of an option, because the value can be a
    database URL with its password. The Node.js CLI prints a positional argument, and here the
    message has the word ``argument`` in its place.
    """


UNKNOWN_COMMAND = f'Unknown schema command. Use "{COMMAND} --help" for the commands.'
"""The usage error for an unknown command word. It does not repeat the word."""


_NODE_OPTION_NAME = re.compile(r"--?[A-Za-z0-9_-]+")


def _option_label(option: str) -> str:
    """The name of an option in a usage error, as ``parseCommandArgs`` of Node.js gives it.

    Node.js takes the start of the option that matches ``--?[\\w-]+``, with ASCII word characters,
    and the word ``option`` when the start does not match.
    """
    match = _NODE_OPTION_NAME.match(option)
    return "option" if match is None else match.group(0)


def _parse(command: str, args: Sequence[str], *, database_url: bool) -> tuple[bool, str | None]:
    """Parse the options of one command as ``parseArgs`` of Node.js does in strict mode.

    Give whether ``--help`` is set, and the value of ``--database-url``. The messages are those of
    ``parseCommandArgs`` in ``typescript/core/src/cli/arguments.ts``, with one difference: a
    positional argument is always named ``argument``, and never by its value.
    """
    help_requested = False
    url: str | None = None
    tokens = list(args)
    index = 0
    while index < len(tokens):
        token = tokens[index]
        index += 1
        if token == "--":
            if index < len(tokens):
                raise UsageError(f"Unexpected {command} argument: argument")
            break
        if token.startswith("--"):
            name, has_value, inline = token.partition("=")
            if name == "--help":
                if has_value:
                    # Node.js names the option as its declaration "-h, --help" starts.
                    raise UsageError("-h requires a value")
                help_requested = True
            elif name == "--database-url" and database_url:
                if has_value:
                    url = inline
                    continue
                if index >= len(tokens) or (
                    len(tokens[index]) > 1 and tokens[index].startswith("-")
                ):
                    raise UsageError("--database-url requires a value")
                url = tokens[index]
                index += 1
            else:
                raise UsageError(f"Unknown {command} option: {_option_label(name)}")
        elif token.startswith("-") and len(token) > 1:
            # A short option group: each letter is one short option.
            for letter in token[1:]:
                if letter != "h":
                    raise UsageError(f"Unknown {command} option: {_option_label(f'-{letter}')}")
                help_requested = True
        else:
            raise UsageError(f"Unexpected {command} argument: argument")
    return help_requested, url


def _resolve_database_url(
    option: str | None, environment: Mapping[str, str]
) -> tuple[str, DatabaseUrlSource]:
    """The database URL and its source, in the order of ``resolveDatabaseUrl`` of Node.js."""
    if option is not None:
        if option == "":
            raise UsageError("--database-url requires a value")
        return option, "--database-url"
    # An empty WORKHORSE_DATABASE_URL wins and then fails, so the command never connects to a
    # database that DATABASE_URL names when the operator set the Workhorse variable.
    preferred = environment.get("WORKHORSE_DATABASE_URL")
    url = preferred if preferred is not None else environment.get("DATABASE_URL")
    if not url:
        raise UsageError(
            "No database URL. Pass --database-url, or set WORKHORSE_DATABASE_URL or DATABASE_URL."
        )
    return url, ("DATABASE_URL" if preferred is None else "WORKHORSE_DATABASE_URL")


_CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]")
_CONTROL_AND_LINE_BREAKS = re.compile(r"[\x00-\x1f\x7f-\x9f]")
_MAXIMUM_CAUSE_DEPTH = 8
_WITHHELD = "withheld, because it can quote the values of a row or an input"


def _printable(text: str) -> str:
    """Remove terminal control characters, and indent each continuation line."""
    return _CONTROL.sub("", text).rstrip().replace("\n", "\n  ")


def _first_line(text: str) -> str:
    return _CONTROL_AND_LINE_BREAKS.sub("", text.split("\n", 1)[0]).strip()


def _source_sentence(source: DatabaseUrlSource | None) -> str:
    if source is None:
        return ""
    where = "the --database-url option" if source == "--database-url" else f"${source}"
    return f" The database URL came from {where}."


def _chain(error: BaseException) -> list[BaseException]:
    """The error and its causes, outermost first, with a bound on the depth."""
    chain: list[BaseException] = []
    current: BaseException | None = error
    while current is not None and current not in chain and len(chain) <= _MAXIMUM_CAUSE_DEPTH:
        chain.append(current)
        current = current.__cause__
    return chain


def _server_message(error: psycopg.Error) -> str:
    """The primary message that PostgreSQL sent, or the first line of a client error."""
    primary = error.diag.message_primary
    return primary if primary is not None else _first_line(str(error))


def _describe_database_failure(
    error: BaseException, source: DatabaseUrlSource | None
) -> str | None:
    """One sentence for a connection that the command could not use, as ``describeDatabaseFailure``.

    psycopg gives no socket error code and no SQLSTATE for a failed connection attempt, so that
    failure gives the fixed sentence of `SchemaConnectionError`.
    """
    for link in _chain(error):
        if isinstance(link, SchemaConnectionError):
            return f"{link}{_source_sentence(source)}"
        if isinstance(link, psycopg.Error) and link.sqlstate is not None:
            code = link.sqlstate
            if code.startswith(("08", "28")) or code == "3D000":
                return (
                    f"PostgreSQL refused the connection: {_printable(_server_message(link))}"
                    f" ({code}).{_source_sentence(source)}"
                )
    return None


def _describe_database_cause(error: BaseException) -> str | None:
    """The lines that describe the PostgreSQL cause of ``error``, as ``describeDatabaseCause``."""
    cause = next(
        (
            link
            for link in _chain(error)[1:]
            if isinstance(link, psycopg.Error) and link.diag.message_primary is not None
        ),
        None,
    )
    if cause is None:
        return None
    sqlstate = cause.sqlstate or None
    data_exception = sqlstate is not None and sqlstate.startswith("22")
    withhold_detail = data_exception or (sqlstate is not None and sqlstate.startswith("23"))
    message = _WITHHELD if data_exception else _printable(_server_message(cause))
    lines = [f"Cause: {message}" + ("" if sqlstate is None else f" (SQLSTATE {sqlstate})")]
    detail = cause.diag.message_detail
    if detail:
        lines.append(f"Detail: {_WITHHELD if withhold_detail else _printable(detail)}")
    hint = cause.diag.message_hint
    if hint:
        lines.append(f"Hint: {_WITHHELD if withhold_detail else _printable(hint)}")
    return "\n".join(lines) + "\n"


def _describe_step_cause(error: BaseException, source: DatabaseUrlSource | None) -> str | None:
    """The ``Cause:`` line of a failed step whose cause is not a PostgreSQL error."""
    sentence = _describe_database_failure(error, source)
    if sentence is not None:
        return f"Cause: {sentence}\n"
    cause = error.__cause__
    if cause is None:
        return None
    message = _first_line(str(cause))
    return f"Cause: {message or type(cause).__name__}\n"


def _error_message(error: BaseException) -> str:
    """The text of the ``Error:`` line. A refusal can quote the server, for example its version,
    so each text goes through `_printable`."""
    if isinstance(error, psycopg.Error):
        return _printable(_server_message(error))
    return _printable(str(error))


def _report_failure(error: BaseException, source: DatabaseUrlSource | None, stderr: TextIO) -> None:
    """Write a failure as the Node.js CLI does, without the stack trace."""
    step_failure = isinstance(error, SchemaMigrationStepError)
    failure = None if step_failure else _describe_database_failure(error, source)
    if failure is not None:
        stderr.write(f"Error: {failure}\n")
        return
    stderr.write(f"Error: {_error_message(error)}\n")
    cause = _describe_database_cause(error)
    if cause is None and step_failure:
        cause = _describe_step_cause(error, source)
    if cause is not None:
        stderr.write(cause)


def _run(action: str, args: Sequence[str], environment: Mapping[str, str], stdout: TextIO) -> None:
    help_requested, option = _parse(f"schema {action}", args, database_url=True)
    if help_requested:
        stdout.write(SCHEMA_INSTALL_HELP if action == "install" else SCHEMA_MIGRATE_HELP)
        return
    url, source = _resolve_database_url(option, environment)
    plan = embedded_schema_plan()
    try:
        check_format(plan)
        with connect(url) as connection:
            if action == "install":
                install(connection, plan)
                stdout.write(f"{install_report(plan)}\n")
            else:
                result = migrate(connection, plan, None)
                stdout.write(f"{migrate_report(plan, result)}\n")
    except (SchemaError, psycopg.Error) as error:
        raise _Failure(error, source) from error


class _Failure(Exception):
    """A run that failed, with the input that gave the database URL."""

    def __init__(self, error: BaseException, source: DatabaseUrlSource) -> None:
        super().__init__()
        self.error = error
        self.source = source


def run(
    args: Sequence[str],
    *,
    environment: Mapping[str, str] | None = None,
    stdout: TextIO | None = None,
    stderr: TextIO | None = None,
) -> int:
    """Run the command with ``args``, the arguments after the command name.

    Give the exit code: 0 for success, 1 for a failure, and `USAGE_EXIT_CODE` for a usage error.
    """
    out = sys.stdout if stdout is None else stdout
    err = sys.stderr if stderr is None else stderr
    env = os.environ if environment is None else environment
    try:
        action = args[0] if args else None
        if not action or action in ("--help", "-h"):
            help_requested, _ = _parse("schema", args, database_url=False)
            if help_requested or not args:
                out.write(SCHEMA_HELP)
                return 0
        if action in _NODE_ONLY_ACTIONS:
            raise UsageError(
                f'The schema {action} command is only in the Node.js CLI. Run "workhorse schema '
                f'{action}" from @stablemates/workhorse.'
            )
        if action not in ("install", "migrate"):
            raise UsageError(UNKNOWN_COMMAND)
        _run(action, args[1:], env, out)
        return 0
    except UsageError as error:
        err.write(f"Error: {error}\n")
        return USAGE_EXIT_CODE
    except _Failure as failure:
        _report_failure(failure.error, failure.source, err)
        return 1


def main() -> int:
    """The entry point of the ``workhorse-schema`` console script."""
    return run(sys.argv[1:])
