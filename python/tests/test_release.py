from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tarfile
from pathlib import Path
from typing import Any

import psycopg
import tomli
from distributions import BUILD_CONSTRAINTS, install_distribution

import workhorse
from workhorse._version import WORKHORSE_VERSION


def _repository_file(*parts: str) -> str:
    repository = Path(__file__).parents[2]
    return repository.joinpath(*parts).read_text()


def _repository_json(*parts: str) -> dict[str, Any]:
    return json.loads(_repository_file(*parts))


def _repository_toml(*parts: str) -> dict[str, Any]:
    return tomli.loads(_repository_file(*parts))


def test_readme_example_matches_release_tested_example() -> None:
    readme = _repository_file("python", "README.md")
    match = re.search(r"## Run one task\n\n```python\n(.*?)\n```", readme, re.DOTALL)
    assert match is not None
    # The README shows the program without the docstring that links the example to its page.
    example = _repository_file("python", "examples", "quickstart.py")
    assert match.group(1) == re.sub(r'\A""".*?"""\n', "", example, flags=re.DOTALL).strip()


def test_sdk_version_constant_matches_the_release_manifest() -> None:
    # The worker reports this version to `workhorse.worker_registry`, where an operator reads it to
    # decide which build a worker is running. A constant that drifts from the published package
    # turns that answer into a wrong one.
    manifest = _repository_toml("python", "pyproject.toml")

    assert manifest["project"]["version"] == WORKHORSE_VERSION


def test_public_version_attribute_matches_the_release_manifest() -> None:
    # `pnpm release:verify python` reads `workhorse.__version__` after every publish, so the
    # attribute is public API and must name the version PyPI serves.
    manifest = _repository_toml("python", "pyproject.toml")

    assert "__version__" in workhorse.__all__
    assert workhorse.__version__ == manifest["project"]["version"]


def test_python_support_contract_matches_repository_declarations(database_url: str) -> None:
    manifest = _repository_toml("python", "pyproject.toml")
    support = _repository_json("support.json")["support"]
    python_support = support["python"]
    project = manifest["project"]
    classifier_prefix = "Programming Language :: Python :: "
    classifiers = [
        classifier.removeprefix(classifier_prefix)
        for classifier in project["classifiers"]
        if classifier.startswith(classifier_prefix)
        and classifier != f"{classifier_prefix}3 :: Only"
    ]

    assert project["requires-python"] == f">={python_support['minimum']}"
    assert classifiers == python_support["tested"]
    current_python = f"{sys.version_info.major}.{sys.version_info.minor}"
    assert current_python in classifiers
    assert manifest["tool"]["mypy"]["python_version"] == python_support["minimum"]
    assert manifest["tool"]["ruff"]["target-version"] == (
        f"py{python_support['minimum'].replace('.', '')}"
    )
    assert project["description"] == (
        "Python SDK for the Workhorse durable task queue for PostgreSQL."
    )
    assert project["dependencies"] == [
        "jsonschema>=4.25,<5",
        "psycopg[pool]>=3.3,<4",
    ]
    assert project["optional-dependencies"]["psycopg"] == []
    assert project["optional-dependencies"]["asyncpg"] == ["asyncpg>=0.31,<1"]
    assert project["name"] == "stablemates-workhorse"
    assert project["version"] == "1.4.1"
    assert "Development Status :: 5 - Production/Stable" in project["classifiers"]

    postgres_majors = [str(major) for major in support["postgres"]["tested"]]

    with psycopg.connect(database_url) as connection:
        version_number = connection.execute(
            "SELECT current_setting('server_version_num')::integer"
        ).fetchone()
    assert version_number is not None
    assert str(version_number[0] // 10_000) in postgres_majors


def _application_lines(stdout: str) -> list[str]:
    """The lines of standard output that are not worker records of format 1."""
    lines: list[str] = []
    for line in stdout.splitlines():
        try:
            record = json.loads(line)
        except ValueError:
            record = None
        if not (isinstance(record, dict) and record.get("scope") == {"name": "workhorse"}):
            lines.append(line)
    return lines


def test_sdist_excludes_framework_examples(built_distributions: dict[str, Path]) -> None:
    with tarfile.open(built_distributions["sdist"]) as archive:
        paths = [name.partition("/")[2] for name in archive.getnames()]
    assert "examples/quickstart.py" in paths
    assert not any(
        path.startswith(
            (
                "frameworks/",
                "tests/frameworks/",
                "examples/langgraph_",
                "examples/pydanticai_",
                "examples/sqlalchemy_",
            )
        )
        for path in paths
    )


def test_built_distributions_run_the_documented_examples(
    database_url: str,
    tmp_path: Path,
    installed_distribution_interpreters: dict[str, Path],
) -> None:
    repository = Path(__file__).parents[2]
    environment = os.environ.copy()
    environment.pop("PYTHONPATH", None)
    environment["DATABASE_URL"] = database_url
    quickstart_result = subprocess.run(
        [
            str(installed_distribution_interpreters["wheel"]),
            str(repository / "python" / "examples" / "quickstart.py"),
        ],
        check=False,
        cwd=tmp_path,
        env=environment,
        capture_output=True,
        text=True,
        timeout=20,
    )
    assert quickstart_result.returncode == 0, quickstart_result.stderr
    assert quickstart_result.stdout.strip()

    result = subprocess.run(
        [
            str(installed_distribution_interpreters["wheel"]),
            str(repository / "python" / "examples" / "lifecycle.py"),
            database_url,
        ],
        check=False,
        cwd=tmp_path,
        env=environment,
        capture_output=True,
        text=True,
        timeout=20,
    )
    assert result.returncode == 0, result.stderr
    # The worker of the example writes its records to standard output as JSON lines (ADR 0131).
    assert _application_lines(result.stdout) == ["Python lifecycle example completed"]

    async_result = subprocess.run(
        [
            str(installed_distribution_interpreters["sdist-asyncpg"]),
            str(repository / "python" / "examples" / "async_enqueue.py"),
            database_url,
        ],
        check=False,
        cwd=tmp_path,
        env=environment,
        capture_output=True,
        text=True,
        timeout=20,
    )
    assert async_result.returncode == 0, async_result.stderr
    assert _application_lines(async_result.stdout) == ["Python async driver example completed"]

    version = _repository_toml("python", "pyproject.toml")["project"]["version"]
    for distribution in ("wheel", "sdist"):
        version_result = subprocess.run(
            [
                str(installed_distribution_interpreters[distribution]),
                "-c",
                "import workhorse; print(workhorse.__version__)",
            ],
            check=False,
            cwd=tmp_path,
            env=environment,
            capture_output=True,
            text=True,
            timeout=20,
        )
        assert version_result.returncode == 0, version_result.stderr
        assert version_result.stdout.strip() == version

        for driver in ("psycopg", "asyncpg"):
            interpreter = installed_distribution_interpreters[f"{distribution}-{driver}"]
            import_result = subprocess.run(
                [
                    str(interpreter),
                    "-c",
                    (
                        "from workhorse import Admin, AdminAudit, AsyncAdmin, "
                        "ConcurrencyPolicyDefinition, RateLimit, RateLimitPolicyDefinition"
                    ),
                ],
                check=False,
                cwd=tmp_path,
                env=environment,
                capture_output=True,
                text=True,
                timeout=20,
            )
            assert import_result.returncode == 0, import_result.stderr
            worker_result = subprocess.run(
                [
                    str(interpreter),
                    str(repository / "python" / "examples" / "async_worker.py"),
                    database_url,
                    driver,
                ],
                check=False,
                cwd=tmp_path,
                env=environment,
                capture_output=True,
                text=True,
                timeout=20,
            )
            assert worker_result.returncode == 0, worker_result.stderr
            assert _application_lines(worker_result.stdout) == [
                f"Python {driver} async worker example completed"
            ]


# An older hatchling release that pyproject.toml still accepts. The test pins it so the
# backend that builds a wheel from the sdist is visibly the one the constraints name.
OLDER_HATCHLING = (
    "hatchling==1.27.0 \\\n"
    "    --hash=sha256:d3a2f3567c4f926ea39849cdf924c7e99e6686c9c8e288ae1037c8fa2a5d937b\n"
)


def test_installing_the_sdist_builds_its_wheel_with_the_constrained_backend(
    tmp_path: Path, built_distributions: dict[str, Path]
) -> None:
    pinned = BUILD_CONSTRAINTS.read_text()
    match = re.search(r"^hatchling==.*?\n(?:    --hash=.*\n)+", pinned, re.MULTILINE)
    assert match is not None
    constraints = tmp_path / "build-constraints.txt"
    constraints.write_text(pinned.replace(match.group(0), OLDER_HATCHLING))
    environment_directory = tmp_path / "environment"
    subprocess.run(
        ["uv", "venv", str(environment_directory), "--python", sys.executable], check=True
    )
    interpreter = environment_directory / "bin" / "python"

    install_distribution(
        built_distributions["sdist"], interpreter, None, tmp_path, constraints=constraints
    )

    wheel_metadata = next(
        (environment_directory / "lib").glob(
            "python*/site-packages/stablemates_workhorse-*.dist-info/WHEEL"
        )
    )
    assert "Generator: hatchling 1.27.0\n" in wheel_metadata.read_text()
