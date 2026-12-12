// Command conformance exposes the Go dashboard backend to the shared HTTP fixture runner.
package main

import (
	"context"
	"database/sql"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	_ "github.com/jackc/pgx/v5/stdlib"
	workhorse "github.com/stablemates/workhorse/go"
	"github.com/stablemates/workhorse/go/dashboard"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	config, err := pgxpool.ParseConfig(os.Getenv("DATABASE_URL"))
	if err != nil {
		panic(err)
	}
	config.AfterConnect = func(ctx context.Context, connection *pgx.Conn) error {
		_, err := connection.Exec(ctx, "SET TIME ZONE 'UTC'")
		return err
	}
	pool, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		panic(err)
	}
	defer pool.Close()
	sqlDatabase, err := sql.Open("pgx", os.Getenv("DATABASE_URL"))
	if err != nil {
		panic(err)
	}
	defer sqlDatabase.Close()
	harness := func(executor workhorse.Executor, mode string) http.Handler {
		readOnly := mode == "read-only" || mode == "legacy-read-only"
		procedures := map[string]dashboard.Procedure{}
		if !readOnly {
			queue := workhorse.NewQueue(executor, "conformance-demo")
			procedures["enqueueTest"] = func(ctx context.Context, input any, _ string) (any, error) {
				value := input.(map[string]any)
				priority := 0
				fmt.Sscan(fmt.Sprint(value["priority"]), &priority)
				id, err := queue.Enqueue(ctx, "conformance.demo-"+fmt.Sprint(value["kind"]), map[string]any{}, workhorse.EnqueueOptions{Priority: priority})
				return map[string]any{"taskId": id}, err
			}
			procedures["setSchedulePaused"] = func(ctx context.Context, input any, actor string) (any, error) {
				value := input.(map[string]any)
				rows, err := executor.Query(ctx, `SELECT workhorse.set_schedule_paused_v1($1::text,$2::text,$3::boolean,$4::text,$5::text) AS paused`, value["namespace"], value["name"], value["paused"], actor, "Dashboard operator request")
				if err != nil {
					return nil, err
				}
				if len(rows) == 0 {
					return nil, &dashboard.RPCError{Status: 404, Code: "NOT_FOUND", Message: "Schedule not found"}
				}
				return map[string]any{"paused": rows[0]["paused"]}, nil
			}
		}
		admins := []string{"conformance"}
		if mode == "operator" {
			admins = []string{"browser-operator"}
		}
		options := dashboard.HandlerOptions{Executor: executor,
			Authorize: func(*http.Request) dashboard.Authorization {
				return dashboard.Authorization{Principal: &dashboard.Principal{Actor: "conformance"}}
			},
			Path: "/workhorse", Environment: "conformance", ConfiguredWorkers: []string{"conformance-worker"}, MaintenanceLoops: map[string]int{"tickIntervalMs": 1000}, ReadOnly: readOnly, RedactErrorStacks: mode == "redact-error-stacks", Procedures: procedures, AllowedHosts: []string{"dashboard.conformance.test"},
			// The statementTimeoutMs of the conformance harness.
			StatementTimeout: 5 * time.Second}
		var handler http.Handler
		var err error
		if mode == "legacy" || mode == "legacy-read-only" {
			handler, err = dashboard.NewHandler(options)
		} else {
			handler, err = dashboard.NewHandlerWithAdminActors(options, admins)
		}
		if err != nil {
			panic(err)
		}
		return handler
	}
	deployments := func(executor workhorse.Executor) map[string]http.Handler {
		return map[string]http.Handler{
			"writable":            harness(executor, "writable"),
			"read-only":           harness(executor, "read-only"),
			"operator":            harness(executor, "operator"),
			"legacy":              harness(executor, "legacy"),
			"legacy-read-only":    harness(executor, "legacy-read-only"),
			"redact-error-stacks": harness(executor, "redact-error-stacks"),
		}
	}
	pgxHosts, sqlHosts := deployments(workhorse.NewPGXExecutor(pool)), deployments(workhorse.NewSQLExecutor(sqlDatabase))
	server := &http.Server{
		// Requests inherit the shutdown context so a handler blocked in a query cannot hold shutdown open.
		BaseContext: func(net.Listener) context.Context { return ctx },
		Handler: http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
			// The fixture runner cannot set Host through fetch, so it names the request host here.
			request.Host = request.Header.Get("X-Workhorse-Conformance-Host")
			hosts := pgxHosts
			if request.Header.Get("X-Workhorse-Executor") == "database-sql" {
				hosts = sqlHosts
			}
			selected, ok := hosts[request.Header.Get("X-Workhorse-Conformance-Mode")]
			if !ok {
				selected = hosts["writable"]
			}
			selected.ServeHTTP(response, request)
		})}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}
	fmt.Println(listener.Addr().String())
	// The fixture runner holds stdin open, so EOF means the runner is gone even if it never signaled.
	go func() { _, _ = io.Copy(io.Discard, os.Stdin); stop() }()
	go func() { <-ctx.Done(); _ = server.Shutdown(context.Background()) }()
	if err := server.Serve(listener); err != nil && err != http.ErrServerClosed {
		panic(err)
	}
}
