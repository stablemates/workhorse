package workhorse

import (
	"fmt"
	"strings"
	"unicode/utf8"
)

// maxNameBytes is the UTF-8 size limit of a task type and of a queue name (ADR 0133).
const maxNameBytes = 256

func validHandlerVersion(version string) bool {
	return validRequiredName(version)
}

func validRequiredName(name string) bool {
	return len(name) > 0 && len(name) <= maxNameBytes && utf8.ValidString(name) && !strings.ContainsRune(name, 0)
}

// NameSizeLimitError reports a task type or a queue name of more than 256 UTF-8 bytes (ADR 0133).
// Workhorse returns it before it sends a statement.
type NameSizeLimitError struct {
	// Kind is "task type" or "queue name".
	Kind        string
	ActualBytes int
	MaxBytes    int
}

func (err *NameSizeLimitError) Error() string {
	return fmt.Sprintf(nameSizeLimitErrorFormat, err.Kind, err.MaxBytes, err.ActualBytes)
}

// checkNameSize refuses a name of more than maxNameBytes bytes in the JSON that a statement carries.
// encoding/json replaces each byte that is not valid UTF-8 with U+FFFD, which has three bytes.
func checkNameSize(kind string, name string) error {
	if size := jsonUTF8Size(name); size > maxNameBytes {
		return &NameSizeLimitError{Kind: kind, ActualBytes: size, MaxBytes: maxNameBytes}
	}
	return nil
}

// jsonUTF8Size returns the UTF-8 size of name after encoding/json replaces its invalid bytes.
func jsonUTF8Size(name string) int {
	if utf8.ValidString(name) {
		return len(name)
	}
	size := 0
	for index := 0; index < len(name); {
		r, width := utf8.DecodeRuneInString(name[index:])
		if r == utf8.RuneError && width == 1 {
			size += utf8.RuneLen(utf8.RuneError)
		} else {
			size += width
		}
		index += width
	}
	return size
}

// checkTaskType refuses a task type of more than 256 UTF-8 bytes.
func checkTaskType(taskType string) error {
	return checkNameSize(taskTypeNameKind, taskType)
}

// checkQueueName refuses a queue name of more than 256 UTF-8 bytes.
func checkQueueName(queueName string) error {
	return checkNameSize(queueNameKind, queueName)
}

// checkEnqueueNames refuses a task type or a queue name of an enqueue request that PostgreSQL
// refuses. An empty queue is the default queue, which the caller checks.
func checkEnqueueNames(taskType string, queueName string) error {
	if err := checkTaskType(taskType); err != nil {
		return err
	}
	return checkQueueName(queueName)
}
