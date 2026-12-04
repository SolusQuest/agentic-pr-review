using System.Collections.Immutable;
using System.Globalization;
using System.Net;
using System.Text;
using System.Text.Json;
using AgenticPrReview.Runtime.ActionHost;
using AgenticPrReview.Runtime.ActionHost.Authorization;
using AgenticPrReview.Runtime.ActionHost.Contracts;
using AgenticPrReview.Runtime.Host.State;
using AgenticPrReview.Runtime.Host.State.GitHubArtifacts;
using AgenticPrReview.Runtime.Host.State.Lineage;
using AgenticPrReview.Runtime.Host.State.OpaqueStore;
using AgenticPrReview.Runtime.Tests.Host.Action.Authorization;
using AgenticPrReview.Runtime.Tests.Host.State.Lineage;

namespace AgenticPrReview.Runtime.Tests.Host.State.GitHubArtifacts;

public sealed class GitHubArtifactListReadDiagnosticTests
{
    [Theory]
    [InlineData(502, "Http502", false)]
    [InlineData(503, "Http503", true)]
    [InlineData(504, "Http504", true)]
    [InlineData(401, "AuthorizationDenied", true)]
    [InlineData(403, "AuthorizationDenied", true)]
    [InlineData(500, "Io", true)]
    public async Task DefaultOrIneligibleStatusStopsWithoutReplaying(int status, string detail, bool eligible)
    {
        var transport = new Transport(new Reply((HttpStatusCode)status, "{}"));
        using var store = transport.Open();
        var result = await store.ListExactAsync(Request(eligible ? new() : null), default);

        AssertFailure(result, OpaqueStoreFailure.Io, detail);
        Assert.Equal(new[] { 1 }, transport.Pages);
        Assert.Equal(1, store.Rest.Budget.Requests);
    }

    [Theory]
    [InlineData(403, "0", "1700000300", null, "{}", "RatePrimary")]
    [InlineData(429, null, null, "1", "{}", "RateSecondary")]
    [InlineData(429, "0", "1700000300", "1", "{}", "RateCombined")]
    [InlineData(502, "01", null, null, "{}", "RateHeadersInvalid")]
    [InlineData(502, null, null, "1", "{}", "RateResponseInvalid")]
    [InlineData(429, null, null, null, "{", "RateResponseInvalid")]
    public async Task ExistingRateDenialsAndInvalidRateEvidenceNeverReplay(
        int status, string? remaining, string? reset, string? retryAfter, string body, string detail)
    {
        var transport = new Transport(new Reply((HttpStatusCode)status, body, Configure: response =>
        {
            if (remaining is not null) response.Headers.TryAddWithoutValidation("X-RateLimit-Remaining", remaining);
            if (reset is not null) response.Headers.TryAddWithoutValidation("X-RateLimit-Reset", reset);
            if (retryAfter is not null) response.Headers.TryAddWithoutValidation("Retry-After", retryAfter);
        }));
        using var store = transport.Open();
        var result = await store.ListExactAsync(Request(new()), default);

        AssertFailure(result, OpaqueStoreFailure.Io, detail);
        Assert.Equal(new[] { 1 }, transport.Pages);
    }

    [Fact]
    public async Task EligibleExplicitGatewayResponseClosesBeforePacedSamePageReplay()
    {
        var gatewayContent = new UnreadContent();
        var transport = new Transport(new Reply(HttpStatusCode.BadGateway, Content: gatewayContent),
            new(HttpStatusCode.OK, Census(1, 7, 1), Configure: _ => Assert.True(gatewayContent.Disposed)));
        using var store = transport.Open();
        var result = await store.ListExactAsync(Request(new()), default);

        Assert.True(result.Succeeded);
        Assert.Equal("7", Assert.Single(result.Objects).ObjectId.Value);
        Assert.Equal(OpaqueStoreReadFailureDetail.None, result.ReadFailureDetail);
        Assert.Equal(0, gatewayContent.Reads);
        Assert.Equal(new[] { 1, 1 }, transport.Pages);
        Assert.Equal(new double[] { 0, 100 }, transport.DispatchAt);
        Assert.Equal(2, store.Rest.Budget.Requests);
        Assert.Equal(2, store.Rest.Budget.SecondaryPoints);
    }

    [Fact]
    public async Task ResponseSetupFailureClosesUntransferredContent()
    {
        var content = new UnreadContent();
        var transport = new Transport(new Reply(HttpStatusCode.BadGateway,
            Configure: _ => throw new InvalidOperationException("Synthetic response setup failed."), Content: content));
        using var store = transport.Open();
        var result = await store.ListExactAsync(Request(new()), default);

        AssertFailure(result, OpaqueStoreFailure.Invalid, "Invalid");
        Assert.True(content.Disposed);
        Assert.Equal(0, content.Reads);
        Assert.Equal(new[] { 1 }, transport.Pages);
    }

    [Fact]
    public async Task ReplayedPageCanUseOriginalObservationButNotTheGatewayResponse()
    {
        var transport = new Transport(
            new(HttpStatusCode.OK, Census(1, 7, 1), Configure: response => response.Headers.ETag = new("\"known\"")),
            new(HttpStatusCode.BadGateway, Configure: response => response.Headers.ETag = new("\"different\"")),
            new(HttpStatusCode.NotModified));
        using var store = transport.Open();
        Assert.True((await store.ListExactAsync(Request(), default)).Succeeded);
        var result = await store.ListExactAsync(Request(new()), default);

        Assert.True(result.Succeeded);
        Assert.Equal("7", Assert.Single(result.Objects).ObjectId.Value);
        Assert.Equal(new[] { 1, 1, 1 }, transport.Pages);
        Assert.Equal(new string?[] { null, "\"known\"", "\"known\"" }, transport.Etags);
        Assert.Equal(3, store.Rest.Budget.Requests);
        Assert.Equal(2, store.Rest.Budget.Primary);
        Assert.Equal(1, store.Rest.Budget.NotModified);
    }

    [Fact]
    public async Task SharedGrantCannotReplayTwiceAcrossClassLists()
    {
        var transport = new Transport(new Reply(HttpStatusCode.BadGateway), new(HttpStatusCode.OK, Census(0, 1, 0)),
            new(HttpStatusCode.BadGateway));
        using var store = transport.Open();
        var grant = new OpaqueStoreCleanupListRetry();
        Assert.True((await store.ListExactAsync(Request(grant), default)).Succeeded);
        var result = await store.ListExactAsync(Request(grant) with { Name = new("other") }, default);

        AssertFailure(result, OpaqueStoreFailure.Io, "Http502");
        Assert.Equal(new[] { 1, 1, 1 }, transport.Pages);
    }

    [Fact]
    public async Task SecondGatewayFailureDoesNotTryAThirdTime()
    {
        var transport = new Transport(new Reply(HttpStatusCode.BadGateway), new(HttpStatusCode.BadGateway));
        using var store = transport.Open();
        var result = await store.ListExactAsync(Request(new()), default);

        AssertFailure(result, OpaqueStoreFailure.Io, "Http502");
        Assert.Equal(new[] { 1, 1 }, transport.Pages);
    }

    [Fact]
    public async Task RestartForCountSkewDoesNotAcquireGatewayReplay()
    {
        var transport = new Transport(new Reply(HttpStatusCode.OK, Census(0, 1, 1)), new(HttpStatusCode.BadGateway));
        using var store = transport.Open();
        var result = await store.ListExactAsync(Request(new()), default);

        AssertFailure(result, OpaqueStoreFailure.Io, "Http502");
        Assert.Equal(new[] { 1, 1 }, transport.Pages);
        Assert.All(transport.Etags, Assert.Null);
    }

    [Fact]
    public async Task OriginalElevenRequestAllowanceIncludesFailedAndReplacementGatewayCalls()
    {
        var pages = Enumerable.Range(1, 10).Select(page =>
            new Reply(HttpStatusCode.OK, Census(1023, (page - 1) * 100 + 1, 100, "other")));
        var transport = new Transport(pages.Prepend(new(HttpStatusCode.BadGateway)).ToArray());
        using var store = transport.Open();
        var result = await store.ListExactAsync(Request(new()), default);

        AssertFailure(result, OpaqueStoreFailure.Incomplete, "None");
        Assert.Equal(Enumerable.Range(1, 10).Prepend(1), transport.Pages);
        Assert.Equal(11, store.Rest.Budget.Requests);
    }

    [Fact]
    public async Task RepositoryRequestBudgetBlocksReplayBeforeDispatch()
    {
        var transport = new Transport(new Reply(HttpStatusCode.BadGateway));
        using var store = transport.Open(new(1, null, 0));
        var result = await store.ListExactAsync(Request(new()), default);

        AssertFailure(result, OpaqueStoreFailure.Io, "RequestBudget");
        Assert.Equal(new[] { 1 }, transport.Pages);
        Assert.Equal(1, store.Rest.Budget.Requests);
    }

    [Fact]
    public async Task OriginalLatestStartBlocksReplayBeforeDispatch()
    {
        var transport = new Transport(new Reply(HttpStatusCode.BadGateway)) { FirstResponseAt = 90_001 };
        using var store = transport.Open();
        var result = await store.ListExactAsync(Request(new()), default);

        AssertFailure(result, OpaqueStoreFailure.Cancelled, "Timeout");
        Assert.Equal(new[] { 1 }, transport.Pages);
        Assert.Equal(1, store.Rest.Budget.Requests);
    }

    [Theory]
    [InlineData("io")]
    [InlineData("http-status-exception")]
    [InlineData("timeout")]
    [InlineData("cancellation")]
    public async Task RawTransportExceptionCannotProduceAnEligibleGatewayResponse(string reason)
    {
        Exception exception = reason switch
        {
            "io" => new IOException("synthetic transport I/O"),
            "http-status-exception" => new HttpRequestException("synthetic transport status", null, HttpStatusCode.BadGateway),
            "timeout" => new HttpRequestException("synthetic timeout", new TimeoutException()),
            _ => new OperationCanceledException(),
        };
        var transport = new Transport(new Reply(HttpStatusCode.OK, Failure: exception));
        using var store = transport.Open();
        var result = await store.ListExactAsync(Request(new()), default);

        AssertFailure(result, reason == "cancellation" ? OpaqueStoreFailure.Cancelled : OpaqueStoreFailure.Io,
            reason switch { "timeout" => "Timeout", "cancellation" => "Cancelled", _ => "Io" });
        Assert.Equal(new[] { 1 }, transport.Pages);
    }

    [Fact]
    public async Task CallerCancellationStillPropagatesWithNoReplay()
    {
        using var caller = new CancellationTokenSource();
        var transport = new Transport(new Reply(HttpStatusCode.BadGateway, Configure: _ => caller.Cancel()));
        using var store = transport.Open();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => store.ListExactAsync(Request(new()), caller.Token));

        Assert.Equal(new[] { 1 }, transport.Pages);
    }

    [Fact]
    public async Task ScopedObservationUsesOneAuthenticatedPageForTenFamilies()
    {
        using var lease = LineageTestData.Context();
        var scope = LineageTestData.Scope();
        Assert.True(LineageBaseScopeCodec.TryDigest(scope, out var scopeDigest));
        var empty = new Reply(HttpStatusCode.OK, Census(0, 1, 0));
        var currentTransport = new Transport(empty);
        var priorTransport = new Transport(Enumerable.Repeat(empty, StateObjectClasses.Scoped.Length).ToArray());
        using var current = currentTransport.Open(ordinary: true);
        using var prior = priorTransport.Open();
        using var journal = new ActionHostTransactionJournal(ActionHostCancellationState.Active);
        // Exercise the real lifetime wrapper used by the ordinary installed action.
        var batched = await new ScopedStateInventory(new JournaledRestrictedStateStore(current, journal)).ReadAsync(
            lease.Context, lease.Access, scope, scopeDigest, default);
        var individual = await new ScopedStateInventory(new JournaledRestrictedStateStore(prior, journal)).ReadAsync(
            lease.Context, lease.Access, scope, scopeDigest, default);
        try
        {
            Assert.True(batched.Succeeded, batched.Code);
            Assert.True(individual.Succeeded, individual.Code);
            Assert.Equal(10, batched.Snapshot!.Names.Count);
            Assert.Equal(individual.Snapshot!.Names.OrderBy(pair => pair.Key),
                batched.Snapshot.Names.OrderBy(pair => pair.Key));
            Assert.Empty(batched.Snapshot.Authenticated);
            Assert.Empty(batched.Snapshot.Unknown);
            Assert.Equal(new[] { 1 }, currentTransport.Pages);
            Assert.Equal(10, priorTransport.Pages.Count);
            Assert.Equal(1, current.Rest.Budget.Requests);
            Assert.Equal(10, prior.Rest.Budget.Requests);
            Assert.Equal(900d, priorTransport.DispatchAt[^1] - currentTransport.DispatchAt[^1]);
        }
        finally
        {
            ScopedStateInventory.Clear(batched.Snapshot);
            ScopedStateInventory.Clear(individual.Snapshot);
        }
    }

    [Fact]
    public async Task BatchReturnsOnlyExactFamiliesAndRequiresTheNextObservationToReadAgain()
    {
        var allowed = BatchRequests();
        var observations = Enumerable.Range(0, allowed.Length)
            .Select(index => (id: index + 1, family: allowed[index].Name.Value))
            .Append((id: 91, family: "unrelated")).ToArray();
        var transport = new Transport(
            new(HttpStatusCode.OK, MixedCensus(observations), Configure: response => response.Headers.ETag = new("\"old\"")),
            new(HttpStatusCode.OK, MixedCensus([(99, allowed[^1].Name.Value)])));
        using var store = transport.Open(ordinary: true);
        var first = await store.ListExactBatchAsync(allowed, default);
        var second = await store.ListExactBatchAsync(allowed, default);

        Assert.True(first.Succeeded);
        Assert.Equal(allowed.Select(request => request.Name), first.Objects.Select(reference => reference.Name));
        Assert.Equal(Enumerable.Range(1, 10).Select(id => id.ToString(CultureInfo.InvariantCulture)),
            first.Objects.Select(reference => reference.ObjectId.Value));
        Assert.True(second.Succeeded);
        var successor = Assert.Single(second.Objects);
        Assert.Equal(allowed[^1].Name, successor.Name);
        Assert.Equal("99", successor.ObjectId.Value);
        Assert.Equal(new[] { 1, 1 }, transport.Pages);
        Assert.Equal(new string?[] { null, "\"old\"" }, transport.Etags);
    }

    [Theory]
    [InlineData("overflow", "Incomplete")]
    [InlineData("ambiguous-family", "Incomplete")]
    [InlineData("duplicate-id", "Duplicate")]
    public async Task AmbiguousOrOverfullRequestedFamilyCannotSupplyAnyBatchSubset(string fault, string failure)
    {
        var requested = BatchRequests();
        var first = requested[0].Name.Value;
        var later = requested[^1].Name.Value;
        var valid = ArtifactTransportFormat.PhysicalName(first, new string('a', 64));
        var second = fault switch
        {
            "ambiguous-family" => ArtifactTransportFormat.Family(later) + "partial",
            "overflow" => ArtifactTransportFormat.PhysicalName(first, new string('b', 64)),
            _ => ArtifactTransportFormat.PhysicalName(later, new string('c', 64)),
        };
        var transport = new Transport(new Reply(HttpStatusCode.OK, JsonSerializer.Serialize(new
        {
            total_count = 2, artifacts = new[] { new { id = 1, name = valid },
                new { id = fault == "duplicate-id" ? 1 : 2, name = second } },
        })));
        using var store = transport.Open(ordinary: true);
        var result = await store.ListExactBatchAsync(requested, default);

        AssertFailure(result, Enum.Parse<OpaqueStoreFailure>(failure), "None");
        Assert.Equal(new[] { 1 }, transport.Pages);
    }

    [Theory]
    [InlineData(502, "Http502")]
    [InlineData(503, "Http503")]
    [InlineData(429, "RateSecondary")]
    public async Task BatchPreservesFixedFailureAndRateLabels(int status, string detail)
    {
        var response = new Reply((HttpStatusCode)status, "{}", Configure: reply =>
        {
            if (status == 429) reply.Headers.TryAddWithoutValidation("Retry-After", "1");
        });
        var transport = new Transport(response);
        using var store = transport.Open(ordinary: true);
        AssertFailure(await store.ListExactBatchAsync(BatchRequests(), default), OpaqueStoreFailure.Io, detail);
        Assert.Equal(1, store.Rest.Budget.Requests);
    }

    [Fact]
    public async Task BatchRetriesOnlyTheOneGrantedGatewayFailure()
    {
        var allowed = BatchRequests(new());
        var transport = new Transport(new(HttpStatusCode.BadGateway),
            new(HttpStatusCode.OK, MixedCensus([(7, allowed[4].Name.Value)])), new(HttpStatusCode.BadGateway));
        using var store = transport.Open(ordinary: true);
        var result = await store.ListExactBatchAsync(allowed, default);

        Assert.True(result.Succeeded);
        Assert.Equal(allowed[4].Name, Assert.Single(result.Objects).Name);
        AssertFailure(await store.ListExactBatchAsync(allowed, default), OpaqueStoreFailure.Io, "Http502");
        Assert.Equal(new[] { 1, 1, 1 }, transport.Pages);
        Assert.Equal(new double[] { 0, 100, 200 }, transport.DispatchAt);
    }

    [Theory]
    [InlineData("recover", true, "None", 2)]
    [InlineData("unstable", false, "CensusUnstable", 2)]
    [InlineData("hard-shape", false, "None", 1)]
    public async Task ScopedCleanupObservationDistinguishesCountDriftFromHardIncomplete(
        string fault, bool succeeds, string failureDetail, int reads)
    {
        using var lease = LineageTestData.Context();
        var scope = LineageTestData.Scope();
        Assert.True(LineageBaseScopeCodec.TryDigest(scope, out var scopeDigest));
        var unstable = new Reply(HttpStatusCode.OK, Census(0, 1, 1, "unrelated"),
            Configure: response => response.Headers.ETag = new("\"discarded\""));
        var transport = fault switch
        {
            "recover" => new Transport(unstable, new(HttpStatusCode.OK, Census(0, 1, 0))),
            "unstable" => new Transport(unstable, unstable),
            _ => new Transport(new Reply(HttpStatusCode.OK, Census(1025, 1, 0))),
        };
        using var store = transport.Open(ordinary: true);
        using var journal = new ActionHostTransactionJournal(ActionHostCancellationState.Active);
        var trace = new StateConflictTrace(observeCleanupAuthorizationReads: true);
        var result = await new ScopedStateInventory(new JournaledRestrictedStateStore(store, journal)).ReadAsync(
            lease.Context, lease.Access, scope, scopeDigest, default,
            cleanupAuthorizationTrace: trace, stateReadTrace: trace, cleanupAuthorizationRetry: new());
        try
        {
            Assert.Equal(succeeds, result.Succeeded);
            Assert.Equal(reads, store.Rest.Budget.Requests);
            Assert.All(transport.Etags, Assert.Null);
            if (succeeds)
            {
                Assert.Empty(result.Snapshot!.Authenticated);
                return;
            }

            Assert.Null(result.Snapshot);
            Assert.Equal(LineageCodes.Conflict, result.Code);
            trace.RecordCode(StateConflictStage.RecoveryCleanup, result.Code);
            var read = Assert.IsType<StateReadFailure>(trace.ReadStateFailure(reconciling: false));
            Assert.Equal(StateReadOperation.List, read.Operation);
            Assert.Equal(OpaqueStoreFailure.Incomplete, read.Failure);
            Assert.Equal(failureDetail, read.Detail.ToString());
        }
        finally
        {
            ScopedStateInventory.Clear(result.Snapshot);
        }
    }

    [Fact]
    public async Task ScopeRejectsARepeatedThreePageCountDeficitWithoutUsingAnyRows()
    {
        using var lease = LineageTestData.Context();
        var scope = LineageTestData.Scope();
        Assert.True(LineageBaseScopeCodec.TryDigest(scope, out var scopeDigest));
        var replies = new[] { (Start: 1, Count: 100), (Start: 101, Count: 100), (Start: 201, Count: 31) }
            .Select(page => new Reply(HttpStatusCode.OK, Census(232, page.Start, page.Count, "unrelated"),
                Configure: response => response.Headers.ETag = new("\"discarded\"")))
            .ToArray();
        var transport = new Transport(replies.Concat(replies).ToArray());
        using var store = transport.Open(ordinary: true);
        using var journal = new ActionHostTransactionJournal(ActionHostCancellationState.Active);
        var trace = new StateConflictTrace(observeCleanupAuthorizationReads: true);
        var result = await new ScopedStateInventory(new JournaledRestrictedStateStore(store, journal)).ReadAsync(
            lease.Context, lease.Access, scope, scopeDigest, default,
            cleanupAuthorizationTrace: trace, stateReadTrace: trace, cleanupAuthorizationRetry: new());

        Assert.Equal(LineageCodes.Conflict, result.Code);
        Assert.False(result.Succeeded);
        Assert.Null(result.Snapshot);
        Assert.Equal(StateReconciliationTerminal.CensusUnstable, result.DiagnosticTerminal);
        trace.RecordCode(StateConflictStage.RecoveryCleanup, result.Code);
        Assert.Equal(new StateReadFailure(StateReadOperation.List, OpaqueStoreFailure.Incomplete,
            OpaqueStoreReadFailureDetail.CensusUnstable), trace.ReadStateFailure(reconciling: false));
        Assert.Equal(new[] { 1, 2, 3, 1, 2, 3 }, transport.Pages);
        Assert.All(transport.Etags, Assert.Null);
        Assert.Equal(6, store.Rest.Budget.Requests);
        Assert.Equal(6, store.Rest.Budget.SecondaryPoints);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task ScopeAppliesTheCleanupGrantOnlyIfSuppliedToTheObservation(bool initialAuthorization)
    {
        using var lease = LineageTestData.Context();
        var scope = LineageTestData.Scope();
        Assert.True(LineageBaseScopeCodec.TryDigest(scope, out var scopeDigest));
        var transport = new Transport(new(HttpStatusCode.BadGateway), new(HttpStatusCode.OK, Census(0, 1, 0)));
        using var store = transport.Open(ordinary: true);
        using var journal = new ActionHostTransactionJournal(ActionHostCancellationState.Active);
        var trace = new StateConflictTrace(observeCleanupAuthorizationReads: true);
        var result = await new ScopedStateInventory(new JournaledRestrictedStateStore(store, journal)).ReadAsync(
            lease.Context, lease.Access, scope, scopeDigest, default,
            cleanupAuthorizationTrace: initialAuthorization ? trace : null,
            stateReadTrace: trace, cleanupAuthorizationRetry: initialAuthorization ? new() : null);
        try
        {
            Assert.Equal(initialAuthorization, result.Succeeded);
            Assert.Equal(initialAuthorization ? 2 : 1, store.Rest.Budget.Requests);
            Assert.All(transport.Pages, page => Assert.Equal(1, page));
            if (!initialAuthorization)
            {
                Assert.Null(result.Snapshot);
                Assert.Equal(LineageCodes.Unavailable, result.Code);
            }
        }
        finally
        {
            ScopedStateInventory.Clear(result.Snapshot);
        }
    }

    private static ImmutableArray<OpaqueStoreListRequest> BatchRequests(OpaqueStoreCleanupListRetry? grant = null) =>
        Enumerable.Range(1, 10).Select(id => new OpaqueStoreListRequest(new("family-" + id), 1)
        {
            CleanupBadGatewayRetry = grant,
        }).ToImmutableArray();

    private static string MixedCensus((int Id, string Family)[] rows) => JsonSerializer.Serialize(new
    {
        total_count = rows.Length,
        artifacts = rows.Select(row => new { id = row.Id, name = ArtifactTransportFormat.PhysicalName(row.Family, new string('a', 64)) }),
    });

    private static OpaqueStoreListRequest Request(OpaqueStoreCleanupListRetry? grant = null) =>
        new(new("opaque"), 8) { CleanupBadGatewayRetry = grant };

    private static void AssertFailure(OpaqueStoreListResult result, OpaqueStoreFailure failure, string detail)
    {
        Assert.Equal(failure, result.Failure);
        Assert.Equal(detail, result.ReadFailureDetail.ToString());
        Assert.False(result.Complete);
        Assert.Empty(result.Objects);
    }

    private static string Census(int total, int start, int count, string family = "opaque")
    {
        var name = ArtifactTransportFormat.PhysicalName(family, new string('a', 64));
        return JsonSerializer.Serialize(new
        {
            total_count = total,
            artifacts = Enumerable.Range(start, count).Select(id => new { id, name }),
        });
    }

    private sealed record Reply(HttpStatusCode Status, string Body = "",
        System.Action<HttpResponseMessage>? Configure = null, Exception? Failure = null, HttpContent? Content = null);

    private sealed class Transport(params Reply[] replies)
    {
        internal List<int> Pages { get; } = [];
        internal List<string?> Etags { get; } = [];
        internal List<double> DispatchAt { get; } = [];
        internal double? FirstResponseAt { get; init; }
        private double elapsed;

        internal GitHubArtifactRestrictedStateStore Open(ArtifactRestBudgetPolicy? policy = null, bool ordinary = false)
        {
            var launch = ActionHostAuthorizationScenario.Valid(ActionHostAuthorizationRoute.WorkflowDispatch).Launch;
            if (ordinary)
            {
                Assert.True(ActionHostLaunchContract.TryCreate(launch.Inputs, launch.EventJsonPath, launch.EventJsonSha256,
                    launch.RepositoryName, launch.RepositoryId, launch.RunId, launch.RunAttempt, launch.WorkflowPath,
                    launch.WorkflowRef, launch.WorkflowSha, launch.ActionSourceSha, launch.PayloadSha256,
                    RuntimeApplication.ActionHostBuildDiscriminator, launch.Cancellation, launch.ArtifactBridgeEndpoint, out var exact));
                launch = exact!;
            }
            var clock = new ArtifactRestClock
            {
                Milliseconds = () => elapsed,
                UnixSeconds = () => 1_700_000_000,
                Delay = (delay, token) =>
                {
                    token.ThrowIfCancellationRequested();
                    elapsed += delay.TotalMilliseconds;
                    return Task.CompletedTask;
                },
            };
            return new(launch, new GitHubArtifactRestClient(launch, () => new Handler(this), policy, clock));
        }

        private Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            Assert.InRange(Pages.Count, 0, replies.Length - 1);
            var reply = replies[Pages.Count];
            Assert.Equal(HttpMethod.Get, request.Method);
            Assert.Equal("Bearer", request.Headers.Authorization?.Scheme);
            var path = request.RequestUri!.PathAndQuery;
            var pagePrefix = $"/repos/{ActionHostAuthorizationScenario.RepositoryName}/actions/artifacts?per_page=100&page=";
            Assert.StartsWith(pagePrefix, path, StringComparison.Ordinal);
            Pages.Add(int.Parse(path[pagePrefix.Length..], CultureInfo.InvariantCulture));
            Etags.Add(request.Headers.IfNoneMatch.SingleOrDefault()?.ToString());
            DispatchAt.Add(elapsed);
            if (Pages.Count == 1 && FirstResponseAt is { } firstResponseAt) elapsed = firstResponseAt;
            if (reply.Failure is { } failure) return Task.FromException<HttpResponseMessage>(failure);

            var response = new HttpResponseMessage(reply.Status);
            try
            {
                response.Content = reply.Content ?? new StringContent(reply.Body, Encoding.UTF8, "application/json");
                reply.Configure?.Invoke(response);
                return Task.FromResult(response);
            }
            catch
            {
                response.Dispose();
                throw;
            }
        }

        private sealed class Handler(Transport transport) : HttpMessageHandler
        {
            protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
                transport.SendAsync(request, cancellationToken);
        }
    }

    private sealed class UnreadContent : HttpContent
    {
        internal int Reads { get; private set; }
        internal bool Disposed { get; private set; }

        protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context)
        {
            Reads++;
            throw new InvalidOperationException("The gateway body is outside the admitted observation.");
        }

        protected override bool TryComputeLength(out long length)
        {
            length = 0;
            return true;
        }

        protected override void Dispose(bool disposing)
        {
            Disposed |= disposing;
            base.Dispose(disposing);
        }
    }
}
