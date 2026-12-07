package schema

// ErrorCode identifies why a schema run refused or failed.
type ErrorCode string

// The codes of an [Error]. Each code except the last two names the sentence of the schema plan
// that the error carries.
const (
	// PlanFormatUnsupported refuses a plan in a format that this runner does not read. The run
	// sends no query.
	PlanFormatUnsupported ErrorCode = "plan-format-unsupported"
	// UnsupportedPostgres refuses a server below the PostgreSQL floor.
	UnsupportedPostgres ErrorCode = "unsupported-postgres"
	// InstallUnversioned refuses to install into a workhorse schema with no version table.
	InstallUnversioned ErrorCode = "install-unversioned"
	// InstallNotClean refuses to install into a workhorse schema that is not a clean copy of the
	// current version.
	InstallNotClean ErrorCode = "install-not-clean"
	// NotInstalled refuses to migrate a database with no workhorse schema. Error.Err holds the
	// driver error of the version read.
	NotInstalled ErrorCode = "not-installed"
	// VersionUnreadable refuses to migrate when the version read fails for another reason.
	// Error.Err holds the driver error of the version read.
	VersionUnreadable ErrorCode = "version-unreadable"
	// VersionAmbiguous refuses to migrate when schema_version holds zero rows or more than one.
	VersionAmbiguous ErrorCode = "version-ambiguous"
	// BelowBaseline refuses to migrate a schema older than the oldest version of the chain.
	BelowBaseline ErrorCode = "below-baseline"
	// NewerThanRuntime refuses to migrate a schema newer than this module.
	NewerThanRuntime ErrorCode = "newer-than-runtime"
	// NoStepStarts refuses to migrate when the chain has no step from the installed version.
	NoStepStarts ErrorCode = "no-step-starts"
	// StepRolledBack reports a failed transactional step. PostgreSQL rolled it back. Error.Err
	// holds the driver error of the failed query.
	StepRolledBack ErrorCode = "step-rolled-back"
	// StepFailedPartWay reports a failed non-transactional step. Its statements are idempotent, and
	// a rerun sends them again from the start. Error.Err holds the driver error of the failed query.
	StepFailedPartWay ErrorCode = "step-failed-part-way"
	// StepFinishedShort reports a step after which the schema version is not at least the target
	// version of the step.
	StepFinishedShort ErrorCode = "step-finished-short"
	// ConnectionInTransaction refuses a caller connection that is inside a transaction. The Go
	// runner adds this refusal. The schema plan has no sentence for it.
	ConnectionInTransaction ErrorCode = "connection-in-transaction"
	// InvalidLockTimeout refuses a lock timeout that is negative and not NoLockTimeout, that is
	// not a whole number of milliseconds, or that is above 2147483647 milliseconds. The Go runner adds this
	// refusal before it connects. The schema plan has no sentence for it.
	InvalidLockTimeout ErrorCode = "invalid-lock-timeout"
)

// Error is a refusal or a failure of a schema run.
//
// Error returns Message, the sentence of the schema plan, so the text is the same in each SDK and
// in the Node.js CLI. Unwrap returns the driver error under it, when there is one: use errors.As
// with *pgconn.PgError to read its SQLSTATE. errors.Is matches an Error by its code:
//
//	errors.Is(err, &schema.Error{Code: schema.StepRolledBack})
type Error struct {
	// Code identifies the refusal or the failure.
	Code ErrorCode
	// Message is the sentence of the schema plan with its values filled in.
	Message string
	// Step is the migration file of a failed step, or empty.
	Step string
	// Err is the driver error that caused the failure, or nil.
	Err error
}

func (err *Error) Error() string { return err.Message }

// Unwrap returns the driver error under the failure, or nil.
func (err *Error) Unwrap() error { return err.Err }

// Is matches schema errors by code.
func (err *Error) Is(target error) bool {
	other, ok := target.(*Error)
	return ok && other != nil && err.Code == other.Code
}
