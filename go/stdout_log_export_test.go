package workhorse

import "io"

// UseStdoutLogOutputForTest makes the standard output writer of the process write each line to
// output, and returns a function that restores the earlier writer. A test uses it so that a worker
// without a logger does not write to the real descriptor.
func UseStdoutLogOutputForTest(output io.Writer) (restore func()) {
	writer := newStdoutLogWriter(func() (stdoutLogOutput, error) { return output, nil }, func(string) {})
	previous := processWriter.Swap(writer)
	return func() { processWriter.Store(previous) }
}

// RecordStdoutLogForTest makes the standard output writer of the process give a copy of each line
// to record, and then the line to the real standard output, through the duplicate of descriptor 1.
func RecordStdoutLogForTest(record io.Writer) (restore func()) {
	writer := newStdoutLogWriter(func() (stdoutLogOutput, error) {
		output, err := openStandardOutput()
		if err != nil {
			return nil, err
		}
		return recordingStdoutLogOutput{record: record, output: output}, nil
	}, reportToStandardError)
	previous := processWriter.Swap(writer)
	return func() { processWriter.Store(previous) }
}

type recordingStdoutLogOutput struct {
	record io.Writer
	output stdoutLogOutput
}

func (output recordingStdoutLogOutput) Write(contents []byte) (int, error) {
	if _, err := output.record.Write(contents); err != nil {
		return 0, err
	}
	return output.output.Write(contents)
}
