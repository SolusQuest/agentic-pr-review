using System.Net;
using System.Text;
using System.Text.Json;
using AgenticPrReview.Runtime.ActionHost;
using AgenticPrReview.Runtime.ActionHost.Authorization;
using AgenticPrReview.Runtime.ActionHost.Contracts;
using AgenticPrReview.Runtime.ActionHost.GitHub;
using AgenticPrReview.Runtime.Host.State.GitHubArtifacts;
using AgenticPrReview.Runtime.Host.State.OpaqueStore;
using AgenticPrReview.Runtime.Host.State.Restore;
using AgenticPrReview.Runtime.Tests.Host.Action.Authorization;

namespace AgenticPrReview.Runtime.Tests.Host.State.GitHubArtifacts;

public sealed class GitHubArtifactRestConformanceTests
{
    [LinuxSdkFact]
    public async Task LostCreateResponseRemainsUnknownWithoutAprReplay()
    {
        await using var fixture = await HybridArtifactFixture.StartAsync(Launch());
        using var store = fixture.Store();
        fixture.Flag("lost-create-response");
        var result = await store.UploadImmutableAsync(HybridArtifactFixture.Upload(), default);
        Assert.Equal(OpaqueStoreFailure.OutcomeUnknown, result.Failure);
        Assert.Equal(1, fixture.Count("capability_requests"));
        Assert.InRange(fixture.Count("sdk"), 1, 2); // SDK-owned retry; never another APR capability call.
        Assert.Equal(0, fixture.Count("sdk_finalizes"));
        Assert.Empty(Directory.GetDirectories(fixture.Staging, "sdk-*"));
    }

    [LinuxSdkFact]
    public async Task ActualSdkBlobRejectionClosesLocalReadersBeforeRecoveryAdmission()
    {
        await using var fixture = await HybridArtifactFixture.StartAsync(Launch());
        using var store = fixture.Store();
        fixture.Flag("blob-failure");
        var bytes = new byte[ArtifactBridgeLimits.MaximumEncryptedObjectBytes];
        var result = await store.UploadImmutableAsync(HybridArtifactFixture.Upload(bytes: bytes), default);
        Assert.Equal(OpaqueStoreFailure.OutcomeUnknown, result.Failure);
        Assert.Equal(1, fixture.Count("sdk"));
        Assert.Empty(Directory.GetDirectories(fixture.Staging, "sdk-*"));
        Assert.Equal(0, fixture.Count("sdk_descendants"));
        // Only this explicit new C# operation may dispatch; no original replay.
        Assert.True((await store.UploadImmutableAsync(HybridArtifactFixture.Upload("recovery"), default)).Succeeded);
        Assert.Equal(2, fixture.Count("sdk"));
        Assert.Equal(0, fixture.Count("sdk_descendants"));
    }

    [LinuxSdkTheory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ActualDotNetHalfCloseRejectsTrailingRequestBeforeSdkDispatch(bool secondFrame)
    {
        await using var fixture = await HybridArtifactFixture.StartAsync(Launch());
        using var malformed = new GitHubArtifactRestrictedStateStore(fixture.Launch,
            new GitHubArtifactRestClient(fixture.Launch, fixture.Handlers, new(null, null, 0), fixture.Clock),
            fixture.Staging, new TrailingUploadConnection(secondFrame));
        var result = await malformed.UploadImmutableAsync(HybridArtifactFixture.Upload(), default);
        Assert.Equal(OpaqueStoreFailure.OutcomeUnknown, result.Failure);
        Assert.Equal(0, fixture.Count("sdk"));
        using var valid = fixture.Store();
        Assert.True((await valid.UploadImmutableAsync(HybridArtifactFixture.Upload(), default)).Succeeded);
        Assert.Equal(1, fixture.Count("sdk"));
    }

    private sealed class TrailingUploadConnection(bool secondFrame) : IArtifactBridgeConnectionFactory
    {
        private readonly ArtifactBridgeEndpointConnectionFactory inner = new();
        public ValueTask<Stream> ConnectAsync(string endpoint, CancellationToken cancellationToken) =>
            inner.ConnectAsync(endpoint, cancellationToken);
        public void CompleteUploadRequest(Stream stream)
        {
            stream.Write(secondFrame ? new byte[] { 0, 0, 0, 2, 123, 125 } : new byte[] { 0 });
            ((System.Net.Sockets.NetworkStream)stream).Socket.Shutdown(System.Net.Sockets.SocketShutdown.Send);
        }
    }

    [LinuxSdkTheory]
    [InlineData("fractional-total")]
    [InlineData("overflow-total")]
    public async Task MalformedNumericCensusFailsClosedAndDoesNotPoisonLaterListing(string fault)
    {
        await using var fixture = await HybridArtifactFixture.StartAsync(Launch());
        using var store = fixture.Store();
        fixture.Flag(fault);
        var result = await store.ListExactAsync(new(new("opaque"), 8), default);
        Assert.Equal(OpaqueStoreFailure.Invalid, result.Failure);
        Assert.False(result.Complete);
        Assert.Empty(result.Objects);
        var recovered = await store.ListExactAsync(new(new("opaque"), 8), default);
        Assert.True(recovered.Succeeded);
        Assert.True(recovered.Complete);
        Assert.Equal(2, store.Rest.Budget.Requests);
    }

    [LinuxSdkTheory]
    [InlineData("fractional-size")]
    [InlineData("overflow-size")]
    public async Task MalformedNumericDescriptorFailsReadsAndRefusesDeleteBeforeDispatch(string fault)
    {
        await using var fixture = await HybridArtifactFixture.StartAsync(Launch());
        using var store = fixture.Store();
        var uploaded = await store.UploadImmutableAsync(HybridArtifactFixture.Upload(), default);
        Assert.True(uploaded.Succeeded);
        var metadata = uploaded.Metadata!;
        foreach (var operation in new[] { "metadata", "download", "readback", "delete" })
        {
            store.Rest.Invalidate(metadata.Reference.ObjectId.Value);
            fixture.Flag(fault);
            switch (operation)
            {
                case "metadata":
                    Assert.Equal(OpaqueStoreFailure.Invalid,
                        (await store.ReadMetadataAsync(new(metadata.Reference), default)).Failure);
                    break;
                case "download":
                    Assert.Equal(OpaqueStoreFailure.Invalid,
                        (await store.DownloadAsync(new(metadata, (int)metadata.Size), default)).Failure);
                    break;
                case "readback":
                    Assert.Equal(OpaqueStoreFailure.Invalid,
                        (await store.ReadBackExactAsync(new(metadata), default)).Failure);
                    break;
                case "delete":
                    var deleted = await store.DeleteExactAsync(new(metadata), default);
                    Assert.Equal(OpaqueStoreFailure.Invalid, deleted.Failure);
                    Assert.Equal(OpaqueStoreMutationState.NotCommitted, deleted.MutationState);
                    break;
            }
            Assert.True((await store.ReadBackExactAsync(new(metadata), default)).Succeeded);
        }
        Assert.Equal(0, fixture.Count("deletes"));
        Assert.Equal(1, fixture.Count("sdk"));
    }

    [LinuxSdkTheory]
    [InlineData("fractional-size")]
    [InlineData("overflow-size")]
    public async Task MalformedNumericPostUploadObservationRemainsUnknownWithoutReplay(string fault)
    {
        await using var fixture = await HybridArtifactFixture.StartAsync(Launch());
        using var store = fixture.Store();
        fixture.Flag(fault);
        var result = await store.UploadImmutableAsync(HybridArtifactFixture.Upload(), default);
        Assert.Equal(OpaqueStoreFailure.OutcomeUnknown, result.Failure);
        Assert.Equal(OpaqueStoreMutationState.OutcomeUnknown, result.MutationState);
        Assert.Null(result.Metadata);
        Assert.Equal(1, fixture.Count("sdk"));
        var listed = await store.ListExactAsync(new(new("opaque"), 8), default);
        Assert.True(listed.Succeeded);
        Assert.Single(listed.Objects);
        Assert.True((await store.ReadMetadataAsync(new(listed.Objects[0]), default)).Succeeded);
        Assert.Equal(1, fixture.Count("sdk"));
    }

    [LinuxSdkFact]
    public async Task SharedConformanceTraversesCSharpRestAndRealPrivateSdkUploadIncludingMaximumCarrier()
    {
        var launch = ActionHostAuthorizationScenario.Valid(ActionHostAuthorizationRoute.WorkflowDispatch).Launch;
        await using var fixture = await HybridArtifactFixture.StartAsync(launch);
        using var store = fixture.Store();
        await RestrictedStateStoreConformanceHarness.VerifyAsync(async action =>
        {
            await action(new(store,
                async expected =>
                {
                    var before = fixture.Requests.Count;
                    fixture.Flag("duplicate-list");
                    var result = await store.ListExactAsync(new(expected.Reference.Name, 8), CancellationToken.None);
                    var request = ("api.github.com",
                        $"/repos/{ActionHostAuthorizationScenario.RepositoryName}/actions/artifacts?per_page=100&page=1", "GET");
                    Assert.Equal(new[] { request, request }, fixture.Requests.Skip(before));
                    return result;
                },
                async expected => { fixture.Flag("missing-readback"); return await store.ReadBackExactAsync(new(expected), CancellationToken.None); },
                async expected =>
                {
                    var saved = fixture.Now; fixture.Now = expected.ExpiresAtUnixSeconds;
                    try { return await store.DownloadAsync(new(expected, (int)expected.Size), CancellationToken.None); }
                    finally { fixture.Now = saved; }
                },
                () => fixture.Flag("may-commit-upload"),
                async expected => { fixture.Flag("delete-unknown"); return await store.DeleteExactAsync(new(expected), CancellationToken.None); },
                provisionalUploadReceipts: true,
                reconcilesOneShotDuplicateList: true));
        });
        Assert.True(fixture.Count("sdk") > 0);
        Assert.True(fixture.Count("rest") > 0);
        Assert.True(fixture.Count("anonymous") > 0);
        Assert.Equal(fixture.Count("sdk"), fixture.Count("historical_reads"));
        Assert.Equal(0, fixture.Count("node_non_upload"));
    }

    [LinuxSdkTheory]
    [InlineData("wrong-name", (int)OpaqueStoreFailure.Invalid)]
    [InlineData("wrong-run", (int)OpaqueStoreFailure.Conflict)]
    [InlineData("missing-run", (int)OpaqueStoreFailure.Invalid)]
    [InlineData("zero-run", (int)OpaqueStoreFailure.Invalid)]
    [InlineData("unsafe-run", (int)OpaqueStoreFailure.Invalid)]
    [InlineData("bad-digest", (int)OpaqueStoreFailure.DigestMismatch)]
    [InlineData("expired", (int)OpaqueStoreFailure.Expired)]
    [InlineData("wrong-attempt", (int)OpaqueStoreFailure.Conflict)]
    [InlineData("unsafe-redirect", (int)OpaqueStoreFailure.Invalid)]
    [InlineData("missing-readback", (int)OpaqueStoreFailure.NotFound)]
    public async Task RejectsUntrustedArtifactObservations(string fault, int expectedFailure)
    {
        await using var fixture = await HybridArtifactFixture.StartAsync(Launch());
        using var store = fixture.Store();
        var uploaded = await store.UploadImmutableAsync(HybridArtifactFixture.Upload(), CancellationToken.None);
        Assert.True(uploaded.Succeeded, uploaded.Failure.ToString());
        store.Rest.Invalidate(uploaded.Metadata!.Reference.ObjectId.Value);
        fixture.Flag(fault);
        var result = await store.ReadBackExactAsync(new(uploaded.Metadata), CancellationToken.None);
        Assert.Equal((OpaqueStoreFailure)expectedFailure, result.Failure);
        Assert.False(result.Succeeded);
        Assert.Equal(0, fixture.Count("node_non_upload"));
    }

    [LinuxSdkFact]
    public async Task LostDeleteAcknowledgementIsUnknownWithoutReplayOrCachedAbsence()
    {
        await using var fixture = await HybridArtifactFixture.StartAsync(Launch());
        using var store = fixture.Store();
        var uploaded = await store.UploadImmutableAsync(HybridArtifactFixture.Upload(), CancellationToken.None);
        Assert.True(uploaded.Succeeded);
        fixture.Flag("may-commit-delete");
        var result = await store.DeleteExactAsync(new(uploaded.Metadata!), CancellationToken.None);
        Assert.Equal(OpaqueStoreMutationState.OutcomeUnknown, result.MutationState);
        Assert.Equal(OpaqueStoreFailure.OutcomeUnknown, result.Failure);
        Assert.Equal(1, fixture.Count("deletes"));
        Assert.Equal(OpaqueStoreFailure.NotFound,
            (await store.ReadMetadataAsync(new(uploaded.Metadata!.Reference), CancellationToken.None)).Failure);
        Assert.Equal(1, fixture.Count("deletes"));
    }

    [LinuxSdkFact]
    public async Task ConditionalMetadataReuseStillChecksUtcExpiryAndInvalidatesRejectedRecords()
    {
        await using var fixture = await HybridArtifactFixture.StartAsync(Launch());
        using var store = fixture.Store();
        var upload = await store.UploadImmutableAsync(HybridArtifactFixture.Upload(), default);
        Assert.True(upload.Succeeded);
        var primary = store.Rest.Budget.Primary;
        var downloads = fixture.Count("anonymous");
        fixture.Flag("not-modified");
        Assert.True((await store.ReadBackExactAsync(new(upload.Metadata!), default)).Succeeded);
        Assert.Equal(primary, store.Rest.Budget.Primary);
        Assert.Equal(1, store.Rest.Budget.NotModified);
        Assert.Equal(downloads, fixture.Count("anonymous"));
        var now = fixture.Now;
        fixture.Now = upload.Metadata!.ExpiresAtUnixSeconds;
        fixture.Flag("not-modified");
        Assert.Equal(OpaqueStoreFailure.Expired, (await store.ReadBackExactAsync(new(upload.Metadata), default)).Failure);
        fixture.Now = now;
        Assert.True((await store.ReadBackExactAsync(new(upload.Metadata), default)).Succeeded);
        Assert.True(fixture.Count("anonymous") > downloads);
    }

    [LinuxSdkTheory]
    [InlineData(2, false)]
    [InlineData(3, true)]
    public async Task UploadReservesAllThreeAuthenticatedObservationsBeforeSdkEntry(int capacity, bool success)
    {
        await using var fixture = await HybridArtifactFixture.StartAsync(Launch());
        using var store = fixture.Store(new(capacity, capacity, 0));
        var result = await store.UploadImmutableAsync(HybridArtifactFixture.Upload(), CancellationToken.None);
        Assert.Equal(success, result.Succeeded);
        Assert.Equal(success ? 1 : 0, fixture.Count("sdk"));
        Assert.Equal(success ? 3 : 0, store.Rest.Budget.Requests);
        Assert.Equal(success ? 3 : 0, store.Rest.Budget.Primary);
        Assert.Equal(success ? 3 : 0, store.Rest.Budget.SecondaryPoints);
        Assert.Equal(success ? 5 : 0, store.Rest.Budget.SdkMutationPoints);
    }

    [LinuxSdkTheory]
    [InlineData("short-retention")]
    [InlineData("wrong-attempt")]
    [InlineData("wrong-name")]
    [InlineData("bad-digest")]
    [InlineData("missing-readback")]
    public async Task ValidSdkReceiptCannotCommitWithoutIndependentMatchingRestReadback(string fault)
    {
        await using var fixture = await HybridArtifactFixture.StartAsync(Launch());
        using var store = fixture.Store();
        fixture.Flag(fault);
        var result = await store.UploadImmutableAsync(HybridArtifactFixture.Upload(), default);
        Assert.Equal(OpaqueStoreFailure.OutcomeUnknown, result.Failure);
        Assert.Equal(OpaqueStoreMutationState.OutcomeUnknown, result.MutationState);
        Assert.Null(result.Metadata);
        Assert.Equal(1, fixture.Count("sdk"));
        Assert.True(store.Rest.Budget.Requests > 0);
        Assert.Equal(0, fixture.Count("deletes"));
    }

    [LinuxSdkTheory]
    [InlineData(5, false)]
    [InlineData(6, true)]
    public async Task DeleteReservesExpectedReadMutationAndFreshAbsenceBeforeAnyDelete(int capacity, bool success)
    {
        await using var fixture = await HybridArtifactFixture.StartAsync(Launch());
        using var store = fixture.Store(new(capacity, capacity, 0));
        var uploaded = await store.UploadImmutableAsync(HybridArtifactFixture.Upload(), default);
        Assert.True(uploaded.Succeeded);
        var result = await store.DeleteExactAsync(new(uploaded.Metadata!), default);
        Assert.Equal(success, result.Succeeded);
        Assert.Equal(success ? 1 : 0, fixture.Count("deletes"));
        Assert.Equal(success ? 6 : 3, store.Rest.Budget.Requests);
        Assert.Equal(success ? OpaqueStoreMutationState.Committed : OpaqueStoreMutationState.NotCommitted, result.MutationState);
    }

    [LinuxSdkTheory]
    [InlineData("may-commit-upload")]
    [InlineData("bad-receipt")]
    public async Task LostOrMalformedSdkReceiptCannotProduceAcceptedMetadataOrDeleteLiveStaging(string fault)
    {
        await using var fixture = await HybridArtifactFixture.StartAsync(Launch());
        using var store = fixture.Store();
        fixture.Flag(fault);
        var result = await store.UploadImmutableAsync(HybridArtifactFixture.Upload(), CancellationToken.None);
        Assert.Equal(OpaqueStoreFailure.OutcomeUnknown, result.Failure);
        Assert.Equal(OpaqueStoreMutationState.OutcomeUnknown, result.MutationState);
        Assert.Null(result.Metadata);
        Assert.Equal(1, fixture.Count("sdk"));
        Assert.Equal(0, store.Rest.Budget.Requests);
        Assert.NotEmpty(Directory.GetFiles(fixture.Staging, "artifact-envelope.json", SearchOption.AllDirectories));
    }

    [AgenticPrReview.Runtime.Tests.Host.Action.LinuxArtifactHostFact]
    public async Task UnsettledSdkRetentionRefusesReplacedDirectoryWithoutUnlinkingEitherIdentity()
    {
        await using var fixture = await HybridArtifactFixture.StartAsync(Launch());
        using var staging = new ArtifactBridgeStaging(fixture.Staging);
        var scope = await staging.StageUploadAsync(new byte[] { 1, 2, 3 }, default);
        var operation = Path.GetDirectoryName(scope.FullPath)!;
        if (!OperatingSystem.IsWindows())
            File.SetUnixFileMode(operation, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        var retained = operation + "-original";
        Directory.Move(operation, retained);
        Directory.CreateDirectory(operation);
        var marker = Path.Join(operation, "foreign-marker");
        await File.WriteAllTextAsync(marker, "keep");
        scope.RetainForBridgeCleanup();
        Assert.False(scope.CleanupSucceeded);
        await scope.DisposeAsync();
        Assert.Equal("keep", await File.ReadAllTextAsync(marker));
        Assert.Equal(new byte[] { 1, 2, 3 }, await File.ReadAllBytesAsync(Path.Join(retained, "object.bin")));
    }

    [LinuxSdkFact]
    public async Task InvocationOwnerSharesRepeatedFactoryCallsAndDisposesWithoutLeakingBudgetToNextInvocation()
    {
        await using var fixture = await HybridArtifactFixture.StartAsync(Launch());
        var factory = new AcceptedStateProductionDependencies(new ActionHostGitHubAuthorizationTransportFactory(),
            fixture.Handlers, new(3, 3, 0), fixture.Clock);
        using var time = new ActionHostTimeBudget(TimeProvider.System, CancellationToken.None);
        using var journal = new ActionHostTransactionJournal(ActionHostCancellationState.Active, CancellationToken.None, time);
        async Task<OpaqueStoreUploadResult> Upload(IRestrictedStateStore store, string name, ActionHostTransactionJournal current)
        {
            Assert.True(current.TryBeginBusinessOperation(ActionHostOperationKind.StateSetup, CancellationToken.None, out var admitted));
            using (admitted!)
            {
                var result = await store.UploadImmutableAsync(HybridArtifactFixture.Upload(name), CancellationToken.None);
                admitted!.Resolve(result.Succeeded ? ActionHostOperationResolution.ResolvedCommitted : ActionHostOperationResolution.ResolvedNoCommit);
                return result;
            }
        }
        using (var invocation = new JournaledAcceptedStateProductionDependencies(factory, journal))
        {
            var first = invocation.CreateArtifactStore(fixture.Launch);
            var second = invocation.CreateArtifactStore(fixture.Launch);
            Assert.Same(first, second);
            Assert.True((await Upload(first, "first", journal)).Succeeded);
            var refused = await Upload(second, "second", journal);
            Assert.False(refused.Succeeded);
            Assert.Equal(OpaqueStoreMutationState.NotCommitted, refused.MutationState);
            Assert.Equal(1, fixture.Count("sdk"));
        }
        using var nextJournal = new ActionHostTransactionJournal(ActionHostCancellationState.Active, CancellationToken.None, time);
        using var next = new JournaledAcceptedStateProductionDependencies(factory, nextJournal);
        Assert.True((await Upload(next.CreateArtifactStore(fixture.Launch), "next", nextJournal)).Succeeded);
        Assert.Equal(2, fixture.Count("sdk"));
    }

    [Theory]
    [InlineData("http://a.blob.core.windows.net/a")]
    [InlineData("https://token@a.blob.core.windows.net/a")]
    [InlineData("https://a.blob.core.windows.net:444/a")]
    [InlineData("https://a.blob.core.windows.net/a#fragment")]
    [InlineData("https://127.0.0.1/a")]
    [InlineData("https://a.blob.core.windows.net.evil.test/a")]
    public void UnsafeSignedArchiveLocationsRefuse(string location) =>
        Assert.False(GitHubArtifactRestClient.SafeArchiveLocation(new Uri(location)));

    private static ActionHostLaunchContract Launch() =>
        ActionHostAuthorizationScenario.Valid(ActionHostAuthorizationRoute.WorkflowDispatch).Launch;

    [Fact]
    public async Task CountSkewReadsFreshCensusWithoutUsingFirstPageEtag()
    {
        var transport = new CensusTransport(
            (1, Census(0, 10, 1, "opaque")),
            (1, Census(1, 11, 1, "opaque")));
        using var store = transport.CreateStore();

        var result = await store.ListExactAsync(new(new("opaque"), 8), default);

        Assert.True(result.Complete);
        Assert.Equal("11", Assert.Single(result.Objects).ObjectId.Value);
        transport.AssertComplete();
    }

    [Fact]
    public async Task CrossPageCountDriftDiscardsEveryPageBeforeRestart()
    {
        var transport = new CensusTransport(
            (1, Census(101, 1, 100, "other")),
            (2, Census(102, 101, 1, "opaque")),
            (1, Census(101, 101, 100, "other")),
            (2, Census(101, 201, 1, "opaque")));
        using var store = transport.CreateStore();

        var result = await store.ListExactAsync(new(new("opaque"), 8), default);

        Assert.True(result.Complete);
        Assert.Equal("201", Assert.Single(result.Objects).ObjectId.Value);
        transport.AssertComplete();
    }

    [Fact]
    public async Task CrossPageIdenticalDescriptorDiscardsTheCensusBeforeOneFreshRead()
    {
        var (first, overlap) = OverlappingCensus();
        var transport = new CensusTransport((1, first), (2, overlap),
            (1, Census(101, 101, 100, "other")),
            (2, Census(101, 201, 1, "opaque")));
        using var store = transport.CreateStore();

        var result = await store.ListExactAsync(new(new("opaque"), 8), default);

        Assert.True(result.Complete);
        Assert.Equal("201", Assert.Single(result.Objects).ObjectId.Value);
        Assert.Equal(4, store.Rest.Budget.Requests);
        transport.AssertComplete();
    }

    [Theory]
    [InlineData("changed-descriptor", (int)OpaqueStoreFailure.Duplicate)]
    [InlineData("incomplete-descriptor", (int)OpaqueStoreFailure.Duplicate)]
    [InlineData("malformed-tail", (int)OpaqueStoreFailure.Incomplete)]
    [InlineData("repeated-overlap", (int)OpaqueStoreFailure.Duplicate)]
    [InlineData("changed-across-scans", (int)OpaqueStoreFailure.Duplicate)]
    [InlineData("count-skew-then-overlap", (int)OpaqueStoreFailure.Duplicate)]
    [InlineData("replacement-count-skew", (int)OpaqueStoreFailure.Incomplete)]
    [InlineData("mixed-replacement", (int)OpaqueStoreFailure.Incomplete)]
    public async Task CrossPageOverlapNeverAdmitsHardDuplicatesOrAnUnstableReplacement(
        string scenario, int expected)
    {
        var (first, overlap) = OverlappingCensus();
        var member = CensusDescriptor(100);
        var pages = scenario switch
        {
            "changed-descriptor" => new[] { (1, first), (2, DescriptorCensus(101, [CensusDescriptor(100, size: 41)])) },
            "incomplete-descriptor" => new[] { (1, first), (2, Census(101, 100, 1, "opaque")) },
            "malformed-tail" => new[] { (1, first), (2, DescriptorCensus(101,
                [member, new { id = 0, name = "other" }])) },
            "repeated-overlap" => new[] { (1, first), (2, overlap), (1, first), (2, overlap), (1, first), (2, overlap) },
            "changed-across-scans" => new[] { (1, first), (2, overlap),
                (1, DescriptorCensus(1, [CensusDescriptor(100, 41), CensusDescriptor(100, 41)])) },
            "count-skew-then-overlap" => new[] { (1, Census(0, 200, 1, "opaque")),
                (1, DescriptorCensus(1, [member, member])) },
            "replacement-count-skew" => new[] { (1, first), (2, overlap),
                (1, Census(0, 200, 1, "opaque")) },
            "mixed-replacement" => new[] { (1, first), (2, overlap), (1, first),
                (2, DescriptorCensus(102, [member])) },
            _ => throw new ArgumentOutOfRangeException(nameof(scenario)),
        };
        var transport = new CensusTransport(pages);
        using var store = transport.CreateStore();

        var result = await store.ListExactAsync(new(new("opaque"), 8), default);

        Assert.Equal((OpaqueStoreFailure)expected, result.Failure);
        Assert.Equal(scenario switch
        {
            "changed-descriptor" or "changed-across-scans" => OpaqueStoreListDuplicateReason.DescriptorChanged,
            "incomplete-descriptor" => OpaqueStoreListDuplicateReason.DescriptorMissing,
            "repeated-overlap" or "count-skew-then-overlap" => OpaqueStoreListDuplicateReason.RepeatedAfterRefresh,
            _ => (OpaqueStoreListDuplicateReason?)null,
        }, result.DuplicateReason);
        Assert.False(result.CountSkew);
        Assert.False(result.Complete);
        Assert.Empty(result.Objects);
        Assert.Equal(pages.Length, store.Rest.Budget.Requests);
        transport.AssertComplete();
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task SamePageDuplicateOfEquivalentCanonicalDescriptorDiscardsEveryTaintedScan(bool repeatOnSecondPass)
    {
        var original = CensusDescriptor(100);
        var equivalent = original.Reverse().ToDictionary(pair => pair.Key, pair => pair.Value);
        equivalent["expires_at"] = "2026-12-10T09:30:00+01:00";
        var duplicate = (1, DescriptorCensus(1, [original, equivalent]));
        var clean = (1, Census(1, 201, 1, "opaque"));
        var transport = new CensusTransport(repeatOnSecondPass ? [duplicate, duplicate, clean] : [duplicate, clean]);
        using var store = transport.CreateStore();

        var result = await store.ListExactAsync(new(new("opaque"), 8), default);

        Assert.True(result.Succeeded);
        Assert.Null(result.DuplicateReason);
        Assert.Equal("201", Assert.Single(result.Objects).ObjectId.Value);
        Assert.Equal(repeatOnSecondPass ? 3 : 2, store.Rest.Budget.Requests);
        transport.AssertComplete();
    }

    [Fact]
    public async Task TwoCrossPageOverlapsAllowOneFinalUniqueCensus()
    {
        var (first, second) = OverlappingCensus();
        var transport = new CensusTransport((1, first), (2, second), (1, first), (2, second),
            (1, Census(101, 101, 100, "other")),
            (2, Census(101, 201, 1, "opaque")));
        using var store = transport.CreateStore();

        var result = await store.ListExactAsync(new(new("opaque"), 8), default);

        Assert.True(result.Succeeded);
        Assert.Equal("201", Assert.Single(result.Objects).ObjectId.Value);
        Assert.Equal(6, store.Rest.Budget.Requests);
        transport.AssertComplete();
    }

    [Theory]
    [InlineData("name")]
    [InlineData("size_in_bytes")]
    [InlineData("digest")]
    [InlineData("expired")]
    [InlineData("expires_at")]
    [InlineData("workflow_run")]
    public async Task SameIdChangedCheckedIdentityDoesNotRestart(string field)
    {
        var original = CensusDescriptor(100);
        var changed = CensusDescriptor(100);
        changed[field] = field switch
        {
            "name" => "other",
            "size_in_bytes" => 41,
            "digest" => "sha256:" + new string('c', 64),
            "expired" => true,
            "expires_at" => "2026-12-11T08:30:00Z",
            "workflow_run" => new { id = 7002 },
            _ => throw new ArgumentOutOfRangeException(nameof(field)),
        };
        var transport = new CensusTransport((1, DescriptorCensus(1, [original, changed])));
        using var store = transport.CreateStore();

        var result = await store.ListExactAsync(new(new("opaque"), 8), default);

        Assert.Equal(OpaqueStoreFailure.Duplicate, result.Failure);
        Assert.Equal(OpaqueStoreListDuplicateReason.DescriptorChanged, result.DuplicateReason);
        Assert.False(result.Complete);
        Assert.Empty(result.Objects);
        transport.AssertComplete();
    }

    [Theory]
    [InlineData("size_in_bytes")]
    [InlineData("digest")]
    [InlineData("expired")]
    [InlineData("expires_at")]
    [InlineData("workflow_run")]
    public async Task SameIdMissingCheckedIdentityDoesNotRestart(string field)
    {
        var original = CensusDescriptor(100);
        var incomplete = CensusDescriptor(100);
        Assert.True(incomplete.Remove(field));
        var transport = new CensusTransport((1, DescriptorCensus(1, [original, incomplete])));
        using var store = transport.CreateStore();

        var result = await store.ListExactAsync(new(new("opaque"), 8), default);

        Assert.Equal(OpaqueStoreFailure.Duplicate, result.Failure);
        Assert.Equal(OpaqueStoreListDuplicateReason.DescriptorMissing, result.DuplicateReason);
        Assert.False(result.Complete);
        Assert.Empty(result.Objects);
        transport.AssertComplete();
    }

    [Fact]
    public async Task CrossPageOverlapCannotExpandTheOriginalCensusRequestAllowance()
    {
        var first = DescriptorCensus(1024, Enumerable.Range(1, 99)
            .Select(id => (object)new { id, name = "other" }).Append(CensusDescriptor(100)));
        var pages = Enumerable.Range(2, 9).Select(page =>
            (page, Census(1024, (page - 1) * 100 + 1, 100, "other")));
        var transport = new CensusTransport(pages.Prepend((1, first))
            .Append((11, DescriptorCensus(1024, [CensusDescriptor(100)]))).ToArray());
        using var store = transport.CreateStore();

        var result = await store.ListExactAsync(new(new("opaque"), 8), default);

        Assert.Equal(OpaqueStoreFailure.Incomplete, result.Failure);
        Assert.False(result.Complete);
        Assert.Empty(result.Objects);
        Assert.Equal(11, store.Rest.Budget.Requests);
        transport.AssertComplete();
    }

    private static (string First, string Overlap) OverlappingCensus()
    {
        var duplicate = CensusDescriptor(100);
        return (
            DescriptorCensus(101, Enumerable.Range(1, 99)
                .Select(id => (object)new { id, name = "other" }).Append(duplicate)),
            DescriptorCensus(101, [duplicate])
        );
    }

    private static Dictionary<string, object> CensusDescriptor(int id, int size = 40) => new()
    {
        ["id"] = id,
        ["name"] = ArtifactTransportFormat.PhysicalName("opaque", new string('a', 64)),
        ["size_in_bytes"] = size,
        ["digest"] = "sha256:" + new string('b', 64),
        ["expired"] = false,
        ["expires_at"] = "2026-12-10T08:30:00Z",
        ["workflow_run"] = new { id = 7001 },
    };

    private static string DescriptorCensus(int total, IEnumerable<object> artifacts) =>
        JsonSerializer.Serialize(new { total_count = total, artifacts });

    [Theory]
    [InlineData("permanent-count-skew", (int)OpaqueStoreFailure.Incomplete)]
    [InlineData("duplicate", (int)OpaqueStoreFailure.Duplicate)]
    [InlineData("invalid-id", (int)OpaqueStoreFailure.Incomplete)]
    [InlineData("malformed-family", (int)OpaqueStoreFailure.Incomplete)]
    [InlineData("count-out-of-range", (int)OpaqueStoreFailure.Incomplete)]
    [InlineData("object-cap", (int)OpaqueStoreFailure.Incomplete)]
    public async Task CensusNeverAdmitsAmbiguityOrRepeatsAnInvalidRead(string fault, int expected)
    {
        var member = ArtifactTransportFormat.PhysicalName("opaque", new string('a', 64));
        var pages = fault switch
        {
            "permanent-count-skew" => new[] { (1, Census(0, 10, 1, "opaque")), (1, Census(0, 10, 1, "opaque")) },
            "duplicate" => new[] { (1, JsonSerializer.Serialize(new { total_count = 0, artifacts = new[]
                { new { id = 10, name = member }, new { id = 10, name = member } } })) },
            "invalid-id" => new[] { (1, Census(0, 0, 1, "opaque")) },
            "malformed-family" => new[] { (1, JsonSerializer.Serialize(new { total_count = 0, artifacts = new[]
                { new { id = 10, name = ArtifactTransportFormat.Family("opaque") + "bad" } } })) },
            "count-out-of-range" => new[] { (1, Census(1025, 10, 1, "opaque")) },
            "object-cap" => new[] { (1, Census(0, 10, 9, "opaque")) },
            _ => throw new ArgumentOutOfRangeException(nameof(fault)),
        };
        var transport = new CensusTransport(pages);
        using var store = transport.CreateStore();

        var result = await store.ListExactAsync(new(new("opaque"), 8), default);

        Assert.Equal((OpaqueStoreFailure)expected, result.Failure);
        Assert.False(result.Complete);
        Assert.Empty(result.Objects);
        Assert.Equal(fault == "permanent-count-skew", result.CountSkew);
        transport.AssertComplete();
    }

    [Fact]
    public async Task CountSkewCannotExpandTheOriginalCensusRequestAllowance()
    {
        var pages = Enumerable.Range(1, 10).Select(page =>
            (page, Census(1024, (page - 1) * 100 + 1, 100, "other")));
        var transport = new CensusTransport(pages.Append((11, Census(1023, 1001, 23, "other"))).ToArray());
        using var store = transport.CreateStore();

        var result = await store.ListExactAsync(new(new("opaque"), 8), default);

        Assert.Equal(OpaqueStoreFailure.Incomplete, result.Failure);
        Assert.False(result.Complete);
        Assert.Empty(result.Objects);
        transport.AssertComplete();
    }

    private static string Census(int total, int start, int count, string family)
    {
        var name = ArtifactTransportFormat.PhysicalName(family, new string('a', 64));
        return JsonSerializer.Serialize(new { total_count = total,
            artifacts = Enumerable.Range(start, count).Select(id => new { id, name }) });
    }

    private sealed class CensusTransport(params (int Page, string Body)[] responses)
    {
        private readonly (int Page, string Body)[] pages = responses;
        private int next;
        private double elapsed;

        internal GitHubArtifactRestrictedStateStore CreateStore()
        {
            var launch = Launch();
            var clock = new ArtifactRestClock
            {
                Milliseconds = () => elapsed,
                Delay = (delay, token) =>
                {
                    token.ThrowIfCancellationRequested();
                    elapsed += delay.TotalMilliseconds;
                    return Task.CompletedTask;
                },
            };
            return new(launch, new GitHubArtifactRestClient(launch, () => new Handler(this), clock: clock));
        }

        internal void AssertComplete() => Assert.Equal(pages.Length, next);

        private sealed class Handler(CensusTransport transport) : HttpMessageHandler
        {
            protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            {
                Assert.Equal(HttpMethod.Get, request.Method);
                Assert.Empty(request.Headers.IfNoneMatch);
                Assert.InRange(transport.next, 0, transport.pages.Length - 1);
                var (page, body) = transport.pages[transport.next++];
                Assert.Equal($"/repos/{ActionHostAuthorizationScenario.RepositoryName}/actions/artifacts?per_page=100&page={page}",
                    request.RequestUri?.PathAndQuery);
                var response = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(body, Encoding.UTF8, "application/json"),
                };
                response.Headers.ETag = new("\"fixture\"");
                return Task.FromResult(response);
            }
        }
    }

    [LinuxSdkTheory]
    [InlineData(0)]
    [InlineData(100)]
    [InlineData(101)]
    [InlineData(256)]
    [InlineData(1024)]
    public async Task CompleteRepositoryCensusIncludesLaterPages_APV026_027(int count)
    {
        await using var fixture = await HybridArtifactFixture.StartAsync(Launch());
        using var store = fixture.Store();
        var values = Enumerable.Range(1, count).Select(id => new { id, name = ArtifactTransportFormat.PhysicalName(
            count > 256 && id <= count - 256 ? "other" : "opaque", new string('a', 64)) }).ToArray();
        await File.WriteAllBytesAsync(Path.Join(fixture.Control, "listing.json"), System.Text.Json.JsonSerializer.SerializeToUtf8Bytes(values));
        var result = await store.ListExactAsync(new(new("opaque"), 256), CancellationToken.None);
        Assert.True(result.Succeeded, result.Failure.ToString());
        Assert.Equal(Math.Min(count, 256), result.Objects.Length);
        Assert.Equal(Math.Max(1, (count + 99) / 100), store.Rest.Budget.Requests);
    }

    [LinuxSdkFact]
    public async Task OneShotCountDriftRequiresACompleteReplacementCensus()
    {
        await using var fixture = await HybridArtifactFixture.StartAsync(Launch());
        using var store = fixture.Store();
        var values = Enumerable.Range(1, 101).Select(id => new
        {
            id,
            name = ArtifactTransportFormat.PhysicalName(id == 101 ? "opaque" : "other", new string('a', 64)),
        });
        await File.WriteAllBytesAsync(Path.Join(fixture.Control, "listing.json"), JsonSerializer.SerializeToUtf8Bytes(values));
        fixture.Flag("drift-total");

        var result = await store.ListExactAsync(new(new("opaque"), 8), default);

        Assert.True(result.Complete);
        Assert.Equal("101", Assert.Single(result.Objects).ObjectId.Value);
        Assert.Equal(4, store.Rest.Budget.Requests);
    }

    [LinuxSdkTheory]
    [InlineData("duplicate", (int)OpaqueStoreFailure.Duplicate)]
    [InlineData("fail-later", (int)OpaqueStoreFailure.Io)]
    [InlineData("overflow", (int)OpaqueStoreFailure.Incomplete)]
    [InlineData("unsuffixed", (int)OpaqueStoreFailure.Incomplete)]
    [InlineData("malformed-family", (int)OpaqueStoreFailure.Incomplete)]
    public async Task PartialOrAmbiguousCensusNeverBecomesAbsence_APV026_027_028_030(string fault, int failure)
    {
        await using var fixture = await HybridArtifactFixture.StartAsync(Launch());
        using var store = fixture.Store();
        var count = fault == "overflow" ? 1025 : 101;
        var values = Enumerable.Range(1, count).Select(id => new { id = fault == "duplicate" && id == 101 ? 1 : id,
            name = fault == "unsuffixed" && id == 101 ? "opaque" : fault == "malformed-family" && id == 101 ?
                ArtifactTransportFormat.Family("opaque") + "bad" : ArtifactTransportFormat.PhysicalName("other", new string('a', 64)) }).ToArray();
        await File.WriteAllBytesAsync(Path.Join(fixture.Control, "listing.json"), System.Text.Json.JsonSerializer.SerializeToUtf8Bytes(values));
        if (fault == "fail-later") fixture.Flag(fault);
        var result = await store.ListExactAsync(new(new("opaque"), 256), CancellationToken.None);
        Assert.Equal((OpaqueStoreFailure)failure, result.Failure);
        Assert.False(result.Complete);
        Assert.Empty(result.Objects);
    }
}
