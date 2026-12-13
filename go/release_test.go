package workhorse_test

import (
	"context"
	"encoding/json"
	"fmt"
	"go/version"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	workhorse "github.com/stablemates/workhorse/go"
	"github.com/stablemates/workhorse/go/internal/testdatabase"
)

func TestExternalModuleCanImportAndEnqueue(t *testing.T) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "module-consumer")
	_, goMod := externalModuleManifest(t, "workhorse-consumer")
	consumerRoot := t.TempDir()
	mainSource := `package main

import (
	"context"
	"fmt"
	"os"

	"github.com/jackc/pgx/v5/pgxpool"
	workhorse "github.com/stablemates/workhorse/go"
)

func main() {
	ctx := context.Background()
pool, err := pgxpool.New(ctx, os.Getenv("DATABASE_URL_TEST"))
	if err != nil {
		panic(err)
	}
	defer pool.Close()

	tx, err := pool.Begin(ctx)
	if err != nil {
		panic(err)
	}
	defer tx.Rollback(ctx)

	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(tx), "module-consumer")
	maxActivePerKey := 1
	if _, err := queue.SyncConcurrencyPolicies(ctx, "module-consumer", []workhorse.ConcurrencyPolicyDefinition{{
		Queue: "module-consumer", MaxActive: 2, MaxActivePerKey: &maxActivePerKey,
	}}); err != nil {
		panic(err)
	}
	if _, err := queue.ListConcurrencyPolicies(ctx, []string{"module-consumer"}); err != nil {
		panic(err)
	}
	if _, err := queue.SyncRateLimitPolicies(ctx, "module-consumer", []workhorse.RateLimitPolicyDefinition{{
		Queue: "module-consumer", Rate: workhorse.RateLimit{Limit: 10, IntervalMS: 1000, Burst: 10},
	}}); err != nil {
		panic(err)
	}
	if _, err := queue.ListRateLimitPolicies(ctx, []string{"module-consumer"}); err != nil {
		panic(err)
	}
	taskID, err := queue.Enqueue(ctx, "consumer.enqueue", map[string]any{"source": "external-module"})
	if err != nil {
		panic(err)
	}
	if err := tx.Commit(ctx); err != nil {
		panic(err)
	}
	admin := workhorse.NewAdmin(workhorse.NewPGXExecutor(pool))
	if _, err := admin.GetTask(ctx, taskID); err != nil {
		panic(err)
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: "module-consumer",
		WorkerName: new("module-consumer"),
		PollingOnly: true,
	})
	if err != nil {
		panic(err)
	}
	worker.Handle("consumer.enqueue", func(context.Context, any, *workhorse.HandlerContext) (any, error) {
		return map[string]any{"externalWorker": true}, nil
	})
	processed, err := worker.RunOnce(ctx)
	if err != nil {
		panic(err)
	}
	if !processed {
		panic("external worker did not process its task")
	}
	fmt.Print(taskID)
}
`
	if err := os.WriteFile(filepath.Join(consumerRoot, "go.mod"), []byte(goMod), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(consumerRoot, "main.go"), []byte(mainSource), 0o600); err != nil {
		t.Fatal(err)
	}

	command := exec.Command("go", "run", "-mod=mod", ".")
	command.Dir = consumerRoot
	// A worker without a logger writes its records to standard output, and this program writes the
	// task ID there, so the worker writes no record (ADR 0131).
	command.Env = append(os.Environ(), "GOWORK=off", "DATABASE_URL_TEST="+databaseURL, "WORKHORSE_LOG_LEVEL=off")
	var stderr strings.Builder
	command.Stderr = &stderr
	output, err := command.Output()
	if err != nil {
		t.Fatalf("run external module: %v\n%s%s", err, output, stderr.String())
	}
	taskID := strings.TrimSpace(string(output))
	if taskID == "" {
		t.Fatal("external module returned an empty task identifier")
	}

	pool, err := pgxpool.New(context.Background(), databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	assertTaskCount(t, pool, taskID, 1)
	var state string
	var externalWorker bool
	if err := pool.QueryRow(context.Background(), `SELECT state, (result->>'externalWorker')::boolean
		FROM workhorse.task_outcome WHERE task_id = $1::uuid`, taskID).Scan(&state, &externalWorker); err != nil {
		t.Fatal(err)
	}
	if state != "succeeded" || !externalWorker {
		t.Fatalf("external worker outcome: state=%s result=%t", state, externalWorker)
	}
}

func TestExamplesCompileAsExternalConsumers(t *testing.T) {
	moduleRoot, goMod := externalModuleManifest(t, "workhorse-examples")
	exampleRoot := filepath.Join(moduleRoot, "examples")
	entries, err := os.ReadDir(exampleRoot)
	if err != nil {
		t.Fatal(err)
	}

	consumerRoot := t.TempDir()
	if err := os.WriteFile(filepath.Join(consumerRoot, "go.mod"), []byte(goMod), 0o600); err != nil {
		t.Fatal(err)
	}

	// An example can keep application code of its own under `internal`, which another module cannot
	// import. The consumer therefore gets the whole example, with the example's import paths moved
	// into the consumer module, so the build reaches Workhorse only through its published API.
	examplePaths := strings.NewReplacer(
		`"github.com/stablemates/workhorse/go/examples/`, `"workhorse-examples/`,
	)
	compiled := 0
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		source := filepath.Join(exampleRoot, entry.Name())
		if _, err := os.Stat(filepath.Join(source, "go.mod")); err == nil {
			continue
		} else if !os.IsNotExist(err) {
			t.Fatal(err)
		}
		if _, err := os.Stat(filepath.Join(source, "main.go")); err != nil {
			t.Fatalf("read %s example: %v", entry.Name(), err)
		}
		err := filepath.WalkDir(source, func(path string, file os.DirEntry, err error) error {
			if err != nil || file.IsDir() {
				return err
			}
			if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
				return nil
			}
			relative, err := filepath.Rel(exampleRoot, path)
			if err != nil {
				return err
			}
			text, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			target := filepath.Join(consumerRoot, relative)
			if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
				return err
			}
			return os.WriteFile(target, []byte(examplePaths.Replace(string(text))), 0o600)
		})
		if err != nil {
			t.Fatalf("copy %s example: %v", entry.Name(), err)
		}
		compiled++
	}
	if compiled == 0 {
		t.Fatal("go/examples contains no buildable main packages")
	}

	command := exec.Command("go", "build", "-mod=mod", "./...")
	command.Dir = consumerRoot
	command.Env = append(os.Environ(), "GOWORK=off", "GOPROXY=off")
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("build examples as external consumers: %v\n%s", err, output)
	}
}

func TestReadmeExampleMatchesReleaseTestedExample(t *testing.T) {
	readme := readRepositoryFile(t, "go", "README.md")
	match := regexp.MustCompile(`(?s)## Run one task\n\n\x60\x60\x60go\n(.*?)\n\x60\x60\x60`).FindStringSubmatch(readme)
	if len(match) != 2 {
		t.Fatal("go/README.md does not contain one Go example under Run one task")
	}
	// The README shows the program without the header comment that links the example to its page.
	source := readRepositoryFile(t, "go", "examples", "quickstart", "main.go")
	example := strings.TrimSpace(regexp.MustCompile(`\A(?://[^\n]*\n)+`).ReplaceAllString(source, ""))
	if match[1] != example {
		t.Fatal("go/README.md example does not match go/examples/quickstart/main.go")
	}
}

// The worker reports workhorse.Version to workhorse.worker_registry, where an operator reads it to
// decide which build a worker is running. The Go module carries no manifest of its own, so the
// constant is checked against the manifest the release tags.
func TestSDKVersionConstantMatchesTheReleaseManifest(t *testing.T) {
	manifest := readRepositoryFile(t, "typescript", "core", "package.json")
	var declared struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal([]byte(manifest), &declared); err != nil {
		t.Fatal(err)
	}
	if workhorse.Version != declared.Version {
		t.Fatalf("workhorse.Version %s does not match typescript/core/package.json %s", workhorse.Version, declared.Version)
	}
}

func TestGoSupportContractMatchesRepositoryDeclarations(t *testing.T) {
	minimumGo, toolchainGo, _ := moduleVersions(t)
	support := readSupportManifest(t)
	if minimumGo != support.Support.Go.Minimum {
		t.Fatalf("go/go.mod minimum %s does not match support.json %s", minimumGo, support.Support.Go.Minimum)
	}
	if toolchainGo != "go"+support.Toolchains.Go {
		t.Fatalf("go/go.mod toolchain %s does not match support.json %s", toolchainGo, support.Toolchains.Go)
	}
	if version.Compare(runtime.Version(), "go"+minimumGo) < 0 {
		t.Fatalf("test lane uses %s below the module minimum Go %s", runtime.Version(), minimumGo)
	}

	postgresMajors := make([]string, len(support.Support.Postgres.Tested))
	for index, major := range support.Support.Postgres.Tested {
		postgresMajors[index] = strconv.Itoa(major)
	}
	if len(postgresMajors) == 0 || support.Support.Postgres.Tested[0] != support.Support.Postgres.Minimum {
		t.Fatalf("PostgreSQL support list %v is not anchored at its declared minimum", postgresMajors)
	}

	// The support checks above need no database. The check below needs the PostgreSQL lane.
	databaseURL := testdatabase.SourceURL(t)
	pool, err := pgxpool.New(context.Background(), databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	var versionNumber int
	if err := pool.QueryRow(context.Background(), "SELECT current_setting('server_version_num')::integer").Scan(&versionNumber); err != nil {
		t.Fatal(err)
	}
	serverMajor := strconv.Itoa(versionNumber / 10_000)
	if !contains(postgresMajors, serverMajor) {
		t.Fatalf("test lane uses undeclared PostgreSQL major %s", serverMajor)
	}
}

func externalModuleManifest(t *testing.T, moduleName string) (moduleRoot string, manifest string) {
	t.Helper()
	minimumGo, _, pgxVersion := moduleVersions(t)
	moduleRoot, err := filepath.Abs(".")
	if err != nil {
		t.Fatal(err)
	}
	manifest = fmt.Sprintf(`module %s

go %s

require (
	github.com/jackc/pgx/v5 %s
	github.com/stablemates/workhorse/go v0.0.0
)

replace github.com/stablemates/workhorse/go => %s
`, moduleName, minimumGo, pgxVersion, filepath.ToSlash(moduleRoot))
	return moduleRoot, manifest
}

func moduleVersions(t *testing.T) (minimumGo string, toolchainGo string, pgxVersion string) {
	t.Helper()
	goMod := readRepositoryFile(t, "go", "go.mod")
	goMatch := regexp.MustCompile(`(?m)^go ([0-9]+\.[0-9]+\.[0-9]+)$`).FindStringSubmatch(goMod)
	if len(goMatch) != 2 {
		t.Fatal("go/go.mod does not declare a three-part minimum Go version")
	}
	toolchainMatch := regexp.MustCompile(`(?m)^toolchain (go[0-9]+\.[0-9]+\.[0-9]+)$`).FindStringSubmatch(goMod)
	if len(toolchainMatch) != 2 {
		t.Fatal("go/go.mod does not declare a three-part Go toolchain version")
	}
	pgxMatch := regexp.MustCompile(`(?m)^require github\.com/jackc/pgx/v5 (v\S+)$`).FindStringSubmatch(goMod)
	if len(pgxMatch) != 2 {
		t.Fatal("go/go.mod does not declare a direct pgx v5 dependency")
	}
	return goMatch[1], toolchainMatch[1], pgxMatch[1]
}

type supportManifest struct {
	Support struct {
		Go struct {
			Minimum string `json:"minimum"`
		} `json:"go"`
		Postgres struct {
			Minimum int   `json:"minimum"`
			Tested  []int `json:"tested"`
		} `json:"postgres"`
	} `json:"support"`
	Toolchains struct {
		Go string `json:"go"`
	} `json:"toolchains"`
}

func readSupportManifest(t *testing.T) supportManifest {
	t.Helper()
	var manifest supportManifest
	if err := json.Unmarshal([]byte(readRepositoryFile(t, "support.json")), &manifest); err != nil {
		t.Fatalf("parse support.json: %v", err)
	}
	return manifest
}

func readRepositoryFile(t *testing.T, path ...string) string {
	t.Helper()
	contents, err := os.ReadFile(filepath.Join(append([]string{".."}, path...)...))
	if err != nil {
		t.Fatal(err)
	}
	return string(contents)
}

func contains(values []string, expected string) bool {
	for _, value := range values {
		if value == expected {
			return true
		}
	}
	return false
}
