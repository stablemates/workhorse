// Package schematls tells the command workhorse-schema that the connection of a schema run uses
// TLS and does not verify the certificate of the server. The command then writes a warning. The
// package is internal, so the TLS state is not a part of the API of package schema.
package schematls

import "context"

type noticeKey struct{}

// WithNotice gives a context whose schema run calls notice one time. Package schema calls it after
// it opens the dedicated connection of [schema.Install] or [schema.Migrate], if that connection
// uses TLS and does not verify the certificate of the server.
func WithNotice(ctx context.Context, notice func()) context.Context {
	return context.WithValue(ctx, noticeKey{}, notice)
}

// Unverified calls the notice of ctx, if ctx has one.
func Unverified(ctx context.Context) {
	if notice, ok := ctx.Value(noticeKey{}).(func()); ok && notice != nil {
		notice()
	}
}
