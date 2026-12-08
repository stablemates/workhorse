using System.Reflection;

namespace Workhorse.Tests;

/// <summary>
/// A caller of 1.1.0 can bind a factory of <see cref="RetryPolicy"/> to <c>var</c>. A second
/// overload of the same name gives the method group no natural type, and that code then fails to
/// compile with CS8917 (ADR 0130). A new option must be an <c>init</c> property, not a new
/// overload.
/// </summary>
public sealed class RetryPolicyFactoryTests
{
    [Fact]
    public void EachFactoryBindsToVarAsAMethodGroup()
    {
        var fixedPolicy = RetryPolicy.Fixed;
        var exponential = RetryPolicy.Exponential;
        var decorrelatedJitter = RetryPolicy.DecorrelatedJitter;

        Assert.Equal(RetryPolicyKind.Fixed, fixedPolicy(TimeSpan.FromSeconds(1)).Kind);
        Assert.Equal(
            RetryPolicyKind.Exponential,
            exponential(TimeSpan.FromSeconds(20), 2, TimeSpan.FromMinutes(10)).Kind);
        Assert.Equal(
            RetryPolicyKind.DecorrelatedJitter,
            decorrelatedJitter(TimeSpan.FromSeconds(1), TimeSpan.FromSeconds(5)).Kind);
    }

    [Fact]
    public void EachFactoryHasOneOverload()
    {
        var factories = typeof(RetryPolicy)
            .GetMethods(BindingFlags.Public | BindingFlags.Static)
            .Where(method => method.ReturnType == typeof(RetryPolicy) && !method.IsSpecialName)
            .GroupBy(method => method.Name)
            .ToDictionary(group => group.Key, group => group.Count());

        Assert.Equal(
            new Dictionary<string, int> { ["DecorrelatedJitter"] = 1, ["Exponential"] = 1, ["Fixed"] = 1 },
            factories);
    }
}
