using System.Runtime.CompilerServices;

namespace Workhorse.Examples.Tests.Testing;

/// <summary>
/// A worker without a logger factory writes its records to standard output (ADR 0131). The examples
/// create such workers, and the records would fill the output of the test runner. Before the first
/// test, the module initializer sets <c>WORKHORSE_LOG_LEVEL=off</c> for this process, unless the
/// environment already sets a value.
/// </summary>
internal static class QuietWorkerRecords
{
    [ModuleInitializer]
    internal static void Initialize()
    {
        if (string.IsNullOrEmpty(Environment.GetEnvironmentVariable("WORKHORSE_LOG_LEVEL")))
        {
            Environment.SetEnvironmentVariable("WORKHORSE_LOG_LEVEL", "off");
        }
    }
}
