using System.Diagnostics;
using System.Diagnostics.Metrics;
using System.Reflection;
using System.Runtime.Loader;
using Workhorse.Internal.Telemetry;

namespace Workhorse.Tests.Telemetry;

/// <summary>
/// A fresh copy of the SDK assembly in a collectible load context. Its static classes have not run,
/// so a test can make a listener throw when the meter of the copy publishes one counter.
/// </summary>
/// <remarks>
/// An unloaded load context does not remove its meter and its activity source from the process.
/// Then a listener that starts later in the process sees the instruments of the copy. So
/// <see cref="Dispose"/> disposes the meter and the source of the copy before it unloads the copy.
/// </remarks>
internal sealed class FreshSdkCopy : IDisposable
{
    private const BindingFlags StaticMembers = BindingFlags.Static | BindingFlags.NonPublic;

    // The copy whose code runs on this flow. Tests of other classes can run in parallel, and each
    // listener sees the sources of every copy. So a copy keeps only a source that its own code creates.
    private static readonly AsyncLocal<FreshSdkCopy?> Running = new();

    private readonly AssemblyLoadContext _context;
    private readonly Assembly _assembly;
    private readonly List<IDisposable> _listeners = [];
    private Meter? _failedMeter;
    private ActivitySource? _source;

    internal FreshSdkCopy(string name)
    {
        _context = new AssemblyLoadContext(name, isCollectible: true);
        _assembly = _context.LoadFromAssemblyPath(typeof(Admin).Assembly.Location);
    }

    /// <summary>The number of times the listener threw for the counter of <see cref="FailPublicationOf"/>.</summary>
    internal int FailedPublications { get; private set; }

    /// <summary>
    /// The meter of the copy, from the publication that failed, or <see langword="null"/> before it.
    /// </summary>
    internal Meter? FailedMeter => _failedMeter;

    /// <summary>
    /// Starts a listener that throws when the meter of the copy publishes <paramref name="counter"/>.
    /// The listener ignores the instruments that exist when it starts, and the default meter.
    /// </summary>
    internal void FailPublicationOf(string counter)
    {
        var armed = false;
        var listener = new MeterListener
        {
            InstrumentPublished = (instrument, _) =>
            {
                if (armed && ReferenceEquals(Running.Value, this) && instrument.Name == counter && !ReferenceEquals(instrument.Meter, Instrumentation.Meter))
                {
                    armed = false;
                    _failedMeter = instrument.Meter;
                    FailedPublications++;
                    throw new InvalidOperationException("counter publication failed");
                }
            },
        };
        _listeners.Add(listener);
        listener.Start();
        armed = true;
    }

    /// <summary>
    /// Samples the spans of the copy, so a span starts also when no listener of another test is
    /// active.
    /// </summary>
    internal void SampleSpans()
    {
        var spans = new ActivityListener
        {
            ShouldListenTo = source =>
            {
                if (source.Name != Instrumentation.Name || ReferenceEquals(source, Instrumentation.Source))
                {
                    return false;
                }

                // Keep the source of this copy. If the static constructor of the copy fails after it
                // created the source, Dispose cannot read the source from its field.
                if (ReferenceEquals(Running.Value, this))
                {
                    _source = source;
                }

                return true;
            },
            Sample = (ref ActivityCreationOptions<ActivityContext> _) => ActivitySamplingResult.AllDataAndRecorded,
        };
        _listeners.Add(spans);
        ActivitySource.AddActivityListener(spans);
    }

    /// <summary>Calls a static method of the copy that is not public.</summary>
    internal object? Invoke(string type, string method, params object[] arguments) =>
        RunInCopy(() => _assembly.GetType(type, throwOnError: true)!
            .GetMethod(method, StaticMembers)!
            .Invoke(null, arguments));

    /// <summary>
    /// Returns the instruments of <paramref name="meter"/> that a listener sees when it starts now.
    /// </summary>
    internal static List<Instrument> PublishedInstrumentsOf(Meter meter)
    {
        var instruments = new List<Instrument>();
        using var listener = new MeterListener
        {
            InstrumentPublished = (instrument, _) =>
            {
                if (ReferenceEquals(instrument.Meter, meter))
                {
                    instruments.Add(instrument);
                }
            },
        };
        listener.Start();
        return instruments;
    }

    public void Dispose()
    {
        try
        {
            foreach (var listener in _listeners)
            {
                listener.Dispose();
            }

            _failedMeter?.Dispose();
            _source?.Dispose();
            (StaticValue("Meter") as Meter)?.Dispose();
            (StaticValue("Source") as ActivitySource)?.Dispose();
        }
        finally
        {
            _context.Unload();
        }
    }

    // Reads a static field of Instrumentation in the copy. The value is null if the static
    // constructor of the copy failed. Reflection gives that failure in a TargetInvocationException.
    private object? StaticValue(string field)
    {
        try
        {
            return RunInCopy(() => _assembly.GetType("Workhorse.Internal.Telemetry.Instrumentation", throwOnError: true)!
                .GetField(field, StaticMembers)!
                .GetValue(null));
        }
        catch (Exception exception) when (exception is TypeInitializationException
            || exception.InnerException is TypeInitializationException)
        {
            return null;
        }
    }

    // Marks this copy as the one whose code runs, for the source listener of SampleSpans.
    private T RunInCopy<T>(Func<T> action)
    {
        var previous = Running.Value;
        Running.Value = this;
        try
        {
            return action();
        }
        finally
        {
            Running.Value = previous;
        }
    }
}
