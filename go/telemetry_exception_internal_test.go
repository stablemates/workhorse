package workhorse

import (
	"context"
	"errors"
	"strings"
	"testing"

	"go.opentelemetry.io/otel/codes"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
)

// Each handler span error carries only exception.type and exception.escaped, and the span status
// has no description (SM-2116). A task that redacts its error details gives the type
// RedactedTaskError, as in the Python worker, so the span shows the redaction without the text.
func TestAHandlerSpanErrorHoldsOnlyItsType(t *testing.T) {
	const secret = "handler-span-secret"
	for _, testCase := range []struct {
		name     string
		redact   bool
		finish   bool
		wantType string
	}{
		{name: "handler error", wantType: "*errors.errorString"},
		{name: "redacted handler error", redact: true, wantType: redactedHandlerErrorNameValue},
		{name: "unsettled error", finish: true, wantType: "*errors.errorString"},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			recorder := tracetest.NewSpanRecorder()
			provider := sdktrace.NewTracerProvider(sdktrace.WithSpanProcessor(recorder))
			t.Cleanup(func() { _ = provider.Shutdown(context.Background()) })
			ctx, span := provider.Tracer("test").Start(context.Background(), handlerSpanName)
			failure := errors.New("the handler failed " + secret)
			if testCase.finish {
				finishHandlerSpan(ctx, span, handlerOutcomeFailed, failure)
			} else {
				recordSpanError(span, handlerSpanErrorType(failure, testCase.redact))
				span.End()
			}

			ended := recorder.Ended()
			if len(ended) != 1 {
				t.Fatalf("the recorder has %d ended spans, want 1", len(ended))
			}
			events := ended[0].Events()
			if len(events) != 1 || events[0].Name != exceptionEventName || len(events[0].Attributes) != 2 {
				t.Fatalf("the span has the events %v, want one exception event with two fields", events)
			}
			for _, value := range events[0].Attributes {
				switch value.Key {
				case exceptionTypeAttribute:
					if value.Value.AsString() != testCase.wantType {
						t.Errorf("exception.type = %q, want %q", value.Value.AsString(), testCase.wantType)
					}
				case exceptionEscapedAttribute:
					if value.Value.AsBool() {
						t.Error("exception.escaped = true, want false")
					}
				default:
					t.Errorf("the exception event has the field %s", value.Key)
				}
			}
			status := ended[0].Status()
			if status.Code != codes.Error || status.Description != emptyString {
				t.Errorf("the span status is %v %q, want an error without a description", status.Code, status.Description)
			}
			if strings.Contains(status.Description, secret) {
				t.Error("the span status holds the error text")
			}
		})
	}
}
