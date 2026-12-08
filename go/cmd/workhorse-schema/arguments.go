package main

import (
	"regexp"
	"strings"
)

// usageError is a command line that the program cannot run. It exits with usageExitCode. Its
// message never holds the value of an argument or of an option, because the value can be a
// database URL with its password.
type usageError struct {
	message string
}

func (err *usageError) Error() string { return err.message }

// option is one option that a command declares.
type option struct {
	name string
	// value is true for an option that takes a value, and false for a flag.
	value bool
	// short is the one-letter form, or 0.
	short byte
}

var (
	helpOption        = option{name: "help", short: 'h'}
	databaseURLOption = option{name: "database-url", value: true}
)

// spelled names an option as the messages of node:util parseArgs name it: the short form first,
// when there is one.
func (o option) spelled() string {
	if o.short != 0 {
		return "-" + string(o.short)
	}
	return "--" + o.name
}

// The Node.js CLI reads the name of an unknown option from the message of parseArgs with this
// pattern. A name that does not match gives the word "option". The name is the part before "=", so
// the value of an unknown option is never in the message.
var nodeOptionName = regexp.MustCompile(`^--?[\w-]+`)

// parsedArguments holds the options that a command line gave. A later value of an option takes
// the place of an earlier one.
type parsedArguments struct {
	values map[string]string
	flags  map[string]bool
}

// parseArguments reads the options of one command with the rules of the Node.js CLI: the strict
// mode of node:util parseArgs with no positional argument. Its errors use the text of
// parseCommandArgs of the Node.js CLI, which also names a positional argument only "argument".
// The Python workhorse-schema command gives the same errors.
func parseArguments(command string, args []string, options []option) (parsedArguments, error) {
	parsed := parsedArguments{values: map[string]string{}, flags: map[string]bool{}}
	find := func(match func(option) bool) (option, bool) {
		for _, candidate := range options {
			if match(candidate) {
				return candidate, true
			}
		}
		return option{}, false
	}
	// unknown names the option as parseCommandArgs of the Node.js CLI does: the part of the
	// spelling that its pattern matches.
	unknown := func(spelling string) error {
		name := nodeOptionName.FindString(spelling)
		if name == "" {
			name = "option"
		}
		return &usageError{message: "Unknown " + command + " option: " + name}
	}
	missingValue := func(spec option) error {
		return &usageError{message: spec.spelled() + " requires a value"}
	}
	// unexpected refuses a positional argument. The message names it "argument" and never repeats
	// its value, because the value can be a database URL with its password. The Node.js CLI
	// repeats the value. The Python workhorse-schema command gives the same message as this one.
	unexpected := func() error {
		return &usageError{message: "Unexpected " + command + " argument: argument"}
	}
	// take reads the value of an option from the next argument, as parseArgs does.
	take := func(spec option, index *int) (string, error) {
		if *index >= len(args) {
			return "", missingValue(spec)
		}
		value := args[*index]
		*index++
		// In strict mode, parseArgs refuses a value that looks like an option.
		if len(value) > 1 && value[0] == '-' {
			return "", missingValue(spec)
		}
		return value, nil
	}

	for index := 0; index < len(args); {
		argument := args[index]
		index++
		switch {
		case argument == "--":
			if index < len(args) {
				return parsed, unexpected()
			}
			return parsed, nil
		case strings.HasPrefix(argument, "--"):
			name, inline, hasInline := strings.Cut(argument[2:], "=")
			spec, ok := find(func(candidate option) bool { return candidate.name == name })
			if !ok {
				return parsed, unknown("--" + name)
			}
			if !spec.value {
				if hasInline {
					// parseArgs refuses a value for a flag, and the Node.js CLI reports it this way.
					return parsed, missingValue(spec)
				}
				parsed.flags[name] = true
				continue
			}
			if hasInline {
				parsed.values[name] = inline
				continue
			}
			value, err := take(spec, &index)
			if err != nil {
				return parsed, err
			}
			parsed.values[name] = value
		case len(argument) > 1 && argument[0] == '-':
			// One short option, or a group of short flags such as -hh.
			for position := 1; position < len(argument); position++ {
				letter := argument[position]
				spec, ok := find(func(candidate option) bool { return candidate.short == letter })
				if !ok {
					return parsed, unknown("-" + string(letter))
				}
				if spec.value {
					if position+1 < len(argument) {
						parsed.values[spec.name] = argument[position+1:]
						break
					}
					value, err := take(spec, &index)
					if err != nil {
						return parsed, err
					}
					parsed.values[spec.name] = value
					break
				}
				parsed.flags[spec.name] = true
			}
		default:
			return parsed, unexpected()
		}
	}
	return parsed, nil
}

// The three sources of a database URL, named as the reader sets them.
const (
	sourceOption          = "--database-url"
	sourceWorkhorseEnv    = "WORKHORSE_DATABASE_URL"
	sourceDatabaseURLEnv  = "DATABASE_URL"
	missingDatabaseURLMsg = "No database URL. Pass --database-url, or set WORKHORSE_DATABASE_URL or DATABASE_URL."
)

// resolveDatabaseURL takes --database-url first, then WORKHORSE_DATABASE_URL, then DATABASE_URL.
// It gives the URL and its source. A value that is empty or holds only white space is not a URL:
// pgx reads it as a key/value string with no settings, and takes the database from PGHOST, a
// service file, or its defaults. Thus such a --database-url or WORKHORSE_DATABASE_URL wins and
// fails, so the run does not connect to a database that the operator did not name.
func resolveDatabaseURL(parsed parsedArguments, lookup func(string) (string, bool)) (string, string, error) {
	if value, ok := parsed.values[databaseURLOption.name]; ok {
		if blank(value) {
			return "", "", &usageError{message: "--database-url requires a value"}
		}
		return value, sourceOption, nil
	}
	if value, ok := lookup(sourceWorkhorseEnv); ok {
		if blank(value) {
			return "", "", &usageError{message: missingDatabaseURLMsg}
		}
		return value, sourceWorkhorseEnv, nil
	}
	if value, ok := lookup(sourceDatabaseURLEnv); ok && !blank(value) {
		return value, sourceDatabaseURLEnv, nil
	}
	return "", "", &usageError{message: missingDatabaseURLMsg}
}

// blank reports a value that is empty or holds only white space.
func blank(value string) bool {
	return strings.TrimSpace(value) == ""
}
