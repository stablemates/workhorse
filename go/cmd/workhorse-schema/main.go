// Command workhorse-schema installs and migrates the Workhorse schema with no Node.js.
//
// It mirrors the workhorse schema command of the Node.js CLI for two of its commands, with the
// same options, output, and exit codes:
//
//	workhorse-schema install [--database-url <url>]
//	workhorse-schema migrate [--database-url <url>]
//
// The database URL comes from --database-url, then WORKHORSE_DATABASE_URL, then DATABASE_URL.
// The command runs the schema plan that the github.com/stablemates/workhorse/go/schema package
// embeds, so its schema version is the version of the module.
//
// Inside a module that requires github.com/stablemates/workhorse/go, run it at the version of
// that requirement:
//
//	go run github.com/stablemates/workhorse/go/cmd/workhorse-schema migrate
//
// The status and contract commands stay in the Node.js CLI. workhorse-schema refuses them with the
// usage exit code.
package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"

	"github.com/stablemates/workhorse/go/schema"
)

// Exit codes, as the Node.js CLI gives them.
const (
	successExitCode = 0
	failureExitCode = 1
	usageExitCode   = 64
)

const program = "workhorse-schema"

// unknownCommand is the usage error for an unknown command word. It does not repeat the word,
// because the word can be a database URL. The Python workhorse-schema command gives the same text.
const unknownCommand = `Unknown schema command. Use "` + program + ` --help" for the commands.`

// The help texts are those of the Python workhorse-schema command, and they follow the help of
// workhorse schema in the Node.js CLI.
const schemaHelp = `Usage:
  ` + program + ` install [options]
  ` + program + ` migrate [options]

Commands:
  install  Install the Workhorse schema into a clean database.
  migrate  Apply the ordered forward-only migrations to an installed schema.

The "schema contract" and "schema status" commands are in the Node.js CLI of
@stablemates/workhorse: "workhorse schema contract" and "workhorse schema status".

Use "` + program + ` <command> --help" for command options.
`

const databaseHelp = `  --database-url <url>  Database URL. This takes precedence over all other sources.

The fallback order is WORKHORSE_DATABASE_URL, then DATABASE_URL.
`

const schemaInstallHelp = `Usage: ` + program + ` install [options]

Options:
` + databaseHelp + `  --help, -h              Show this help.
`

const schemaMigrateHelp = `Usage: ` + program + ` migrate [options]

Options:
` + databaseHelp + `  --help, -h              Show this help.

Run this from a deployment step before processes from the new release start. Each migration commits
one version step in its own transaction behind the workhorse:schema-migration advisory lock. An
already-current schema is left unchanged.

The run applies additive steps and stops before a contract step, which only "workhorse schema
contract" of the Node.js CLI applies. The stop is reported, not an error: the schema still serves
every protocol it served.

If a step fails, the first line of the error names the step. The lines after it show the PostgreSQL
message, SQLSTATE, DETAIL, and HINT of the cause, when PostgreSQL gives them. For a SQLSTATE that
starts with 22 or 23, a field that can quote the values of a row or an input is withheld.
`

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	code := run(ctx, os.Args[1:], os.LookupEnv, os.Stdout, os.Stderr)
	stop()
	os.Exit(code)
}

// run runs one command line and gives its exit code.
func run(ctx context.Context, args []string, lookup func(string) (string, bool), stdout, stderr io.Writer) int {
	source, err := dispatch(ctx, args, lookup, stdout)
	if err == nil {
		return successExitCode
	}
	var usage *usageError
	if errors.As(err, &usage) {
		_, _ = fmt.Fprintf(stderr, "Error: %s\n", usage.message)
		return usageExitCode
	}
	_, _ = io.WriteString(stderr, describeFailure(err, source))
	return failureExitCode
}

// dispatch runs one command line, as runSchemaCommand of the Node.js CLI runs the arguments after
// "schema". It gives the source of the database URL, when the command resolved one, so that a
// failure can name the input to edit.
func dispatch(ctx context.Context, args []string, lookup func(string) (string, bool), stdout io.Writer) (string, error) {
	action := ""
	if len(args) > 0 {
		action = args[0]
	}
	// An empty first argument is a positional argument, as it is for the Node.js CLI, so the parse
	// refuses it.
	if action == "" || action == "--help" || action == "-h" {
		parsed, err := parseArguments("schema", args, []option{helpOption})
		if err != nil {
			return "", err
		}
		if parsed.flags[helpOption.name] || len(args) == 0 {
			_, err := io.WriteString(stdout, schemaHelp)
			return "", err
		}
	}
	switch action {
	case "install", "migrate":
	case "status", "contract":
		return "", &usageError{message: fmt.Sprintf(
			`The schema %s command is only in the Node.js CLI. Run "workhorse schema %s" from @stablemates/workhorse.`, action, action)}
	default:
		return "", &usageError{message: unknownCommand}
	}
	parsed, err := parseArguments("schema "+action, args[1:], []option{databaseURLOption, helpOption})
	if err != nil {
		return "", err
	}
	if parsed.flags[helpOption.name] {
		help := schemaInstallHelp
		if action == "migrate" {
			help = schemaMigrateHelp
		}
		_, err := io.WriteString(stdout, help)
		return "", err
	}
	databaseURL, source, err := resolveDatabaseURL(parsed, lookup)
	if err != nil {
		return "", err
	}
	if action == "migrate" {
		// The report starts from the version that the run itself read, so a peer migrator that
		// finished first gives "already current".
		result, err := schema.Migrate(ctx, databaseURL, schema.MigrateOptions{})
		if err != nil {
			return source, err
		}
		_, err = fmt.Fprintln(stdout, result.Report)
		return source, err
	}
	// Installation is clean-database only. It refuses an existing schema that is not current;
	// migrate owns upgrades.
	if err := schema.Install(ctx, databaseURL); err != nil {
		return source, err
	}
	_, err = fmt.Fprintf(stdout, "Installed Workhorse schema v%d.\n", schema.CurrentVersion())
	return source, err
}
