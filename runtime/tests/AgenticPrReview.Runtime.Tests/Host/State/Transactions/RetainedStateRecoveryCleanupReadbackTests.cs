using AgenticPrReview.Runtime.ActionHost.Authorization;
using AgenticPrReview.Runtime.Host.Publishing.GitHub.Sticky;
using AgenticPrReview.Runtime.Host.Publishing.Recovery;
using AgenticPrReview.Runtime.Host.State;
using AgenticPrReview.Runtime.Host.State.Lineage;
using AgenticPrReview.Runtime.Host.State.Locator;
using AgenticPrReview.Runtime.Host.State.OpaqueStore;
using AgenticPrReview.Runtime.Host.State.Transactions;
using AgenticPrReview.Runtime.Tests.Host.Publishing.GitHub.Sticky;
using AgenticPrReview.Runtime.Tests.Host.State.Lineage;
using AgenticPrReview.Runtime.Tests.Host.State.Locator;
using static AgenticPrReview.Runtime.Tests.Host.State.Transactions.RetainedStateTransactionEndToEndTests;

namespace AgenticPrReview.Runtime.Tests.Host.State.Transactions;

public sealed class RetainedStateRecoveryCleanupReadbackTests
{
    [Theory]
    [InlineData("visible-after-retry", 2)]
    [InlineData("not-found", 4)]
    [InlineData("digest-mismatch", 1)]
    [InlineData("unbound-marker", 1)]
    [InlineData("changed-metadata", 0)]
    [InlineData("census-visible-after-retry", 1)]
    [InlineData("census-exhausted", 0)]
    [InlineData("census-incomplete", 0)]
    [InlineData("census-not-found", 0)]
    public async Task CurrentCleanupInventoryRetriesOnlyExactNotFound(string scenario, int expectedReads)
    {
        using var lease = LineageTestData.Context();
        var scope = LineageTestData.Scope();
        Assert.True(LineageBaseScopeCodec.TryEncode(scope, out var scopeBytes));
        Assert.True(LineageBaseScopeCodec.TryDigest(scope, out var scopeDigest));
        Assert.True(lease.Context.TryDeriveOpaqueName(lease.Access, "cleanup", scopeBytes, out var name));
        var store = new ScriptedLocatorStore { FilterListsByName = true };
        var target = store.Add([1], LineageTestData.SentinelExpiry);
        var predecessor = new string('d', 64);
        var epoch = new string('e', 64);
        var session = new string('f', 64);
        Assert.True(RetainedStateCleanupRecordCodec.TryCreate(predecessor, scopeDigest!, epoch, session,
            new string('a', 64), [target], out var document));
        Assert.True(RetainedStateCleanupRecordCodec.TryEncode(document, out var payload));
        var draft = new StateControlHeaderDraft(scopeDigest!, epoch, session, StateObjectClass.Cleanup,
            predecessor, null, store.ProducingRunIdentity, 1, LineageTestData.Now, LineageTestData.LogicalExpiry,
            LineageTestData.SentinelExpiry);
        Assert.True(StateControlEnvelopeV1Codec.TryEncrypt(lease.Context, lease.Access, name!, draft,
            payload, out var envelope, out _, out _));
        var marker = store.Add(envelope, LineageTestData.SentinelExpiry, name: name);
        if (scenario == "census-visible-after-retry")
            store.HideObjectForNextLists(marker, 1);
        if (scenario == "census-exhausted")
            store.HideObjectForNextLists(marker, 4);
        var markerLists = 0;
        store.BeforeList = (request, _) =>
        {
            if (request.Name != marker.Reference.Name)
                return;
            markerLists++;
            if (scenario == "census-incomplete")
                store.ListComplete = false;
            if (scenario == "census-not-found")
                store.ListFailure = OpaqueStoreFailure.NotFound;
        };
        var exactBinding = scenario switch
        {
            "unbound-marker" => null,
            "changed-metadata" => marker with { ExpiresAtUnixSeconds = marker.ExpiresAtUnixSeconds + 1 },
            _ => marker,
        };
        store.DownloadFault = request =>
        {
            Assert.Equal(marker, request.Expected);
            if (scenario == "census-visible-after-retry" ||
                scenario == "visible-after-retry" && store.DownloadCalls == 2)
                return OpaqueStoreFailure.None;
            return scenario == "digest-mismatch" ? OpaqueStoreFailure.DigestMismatch : OpaqueStoreFailure.NotFound;
        };
        var time = new ImmediateCleanupReadbackTime();
        var result = await new ScopedStateInventory(store, exactBinding, time).ReadAsync(
            lease.Context, lease.Access, scope, scopeDigest!, CancellationToken.None);
        try
        {
            Assert.Equal(expectedReads, store.DownloadCalls);
            Assert.Equal(0, store.UploadCalls);
            Assert.Equal(0, store.DeleteCalls);
            Assert.Equal(scenario is "visible-after-retry" or "census-visible-after-retry", result.Succeeded);
            if (result.Succeeded)
            {
                var authenticated = Assert.Single(result.Snapshot!.Authenticated);
                Assert.Equal(marker, authenticated.Metadata);
                Assert.Equal(payload, authenticated.Payload);
            }
            else if (scenario == "changed-metadata")
            {
                Assert.Equal(LineageCodes.Conflict, result.Code);
            }
            else if (scenario == "census-exhausted")
            {
                Assert.Equal(StateReconciliationTerminal.TargetAbsent, result.DiagnosticTerminal);
            }
            else if (scenario == "census-incomplete")
            {
                Assert.Equal(StateReconciliationTerminal.Incomplete, result.DiagnosticTerminal);
            }
            var expectedLists = scenario switch
            {
                "census-visible-after-retry" => 2,
                "census-exhausted" => 4,
                _ => 1,
            };
            Assert.Equal(expectedLists, markerLists);
            var expectedDelays = scenario switch
            {
                "visible-after-retry" or "census-visible-after-retry" => new[] { 250 },
                "not-found" or "census-exhausted" => new[] { 250, 1000, 2000 },
                _ => [],
            };
            Assert.Equal(expectedDelays, time.Delays.ToArray());
        }
        finally
        {
            ScopedStateInventory.Clear(result.Snapshot);
        }
    }

    [Theory]
    [InlineData(1, false, true)]
    [InlineData(40, false, false)]
    [InlineData(1, true, false)]
    public async Task SupersededCleanupRequiresAuthenticatedMarkerReadbackBeforeDeletingPriorHead(
        int failedMarkerReads,
        bool digestMismatch,
        bool shouldComplete)
    {
        var first = await CreateFixtureAsync(
            extraRetentionSeconds: 0,
            route: ActionHostAuthorizationRoute.WorkflowDispatch);
        using var firstSupport = first.Support;
        var predecessor = await AcceptGenerationAsync(first, commentId: 700);
        Assert.Equal(0, predecessor.Generation);
        first.Context.Dispose();

        var next = await RestoreFixtureAsync(first, newWorkflowRun: true,
            reviewedHeadSha: new string('f', 40));
        using var nextSupport = next.Support;
        using var context = next.Context;
        var publisher = new FakePublisherTransportFactory();
        var service = new PublicationRecoveryService(new StickyCommentPublisher(publisher));
        using var evaluation = await service.ClassifyBeforeProviderAsync(next.Launch.Inputs.GitHubToken!,
            next.Invocation, next.PublicationScope, context, CancellationToken.None);
        Assert.Equal(PublicationRecoveryAction.CleanupSupersededRecovery, evaluation.Decision.Action);
        Assert.False(evaluation.Decision.AllowsProvider);
        var observation = Assert.IsType<PublicationRecoveryObservation>(evaluation.Observation);
        var targets = observation.HistoricalRecords.Select(record => record.Metadata)
            .Concat(observation.CompletedAnchors.Select(anchor => anchor.AnchorMetadata)).ToArray();
        Assert.NotEmpty(targets);

        var store = next.Store;
        var before = store.Objects;
        var uploads = store.UploadCalls;
        var deletes = store.DeleteCalls;
        OpaqueStoreObjectMetadata? marker = null;
        var markerReads = 0;
        var readsBeforeFirstDelete = 0;
        var uploadsBeforeFirstDelete = 0;
        store.AfterUpload = (request, _) =>
        {
            if (marker is null && request.Name.Value != LocatorRootFormat.StoreName)
                marker = store.Objects.Single(item => item.Reference.Name == request.Name &&
                    item.EncryptedObjectDigest == request.EncryptedObjectDigest);
        };
        store.DownloadFault = request =>
        {
            // Leave the census, exact independent readback and first inventory download
            // intact. Fail the new marker's subsequent download in the cleanup readback.
            if (request.Expected != marker)
                return OpaqueStoreFailure.None;
            markerReads++;
            if (markerReads == 1 || markerReads > failedMarkerReads + 1)
                return OpaqueStoreFailure.None;
            return digestMismatch ? OpaqueStoreFailure.DigestMismatch : OpaqueStoreFailure.NotFound;
        };
        store.BeforeDelete = () =>
        {
            readsBeforeFirstDelete = markerReads;
            uploadsBeforeFirstDelete = store.UploadCalls;
        };

        var cleanup = await PublicationRecoveryService.CleanupHistoricalRecoveryRecordsAsync(
            next.Invocation, context, evaluation, CancellationToken.None);
        Assert.NotNull(marker);
        Assert.True(markerReads >= 2);
        Assert.Equal(0, publisher.Transport.Lists);
        Assert.Equal(0, publisher.Transport.Creates);
        Assert.Equal(0, publisher.Transport.Updates);

        if (!cleanup.Completed)
        {
            Assert.Equal(uploads + 1, store.UploadCalls);
            Assert.Equal(deletes, store.DeleteCalls);
            Assert.Equal(before.ToArray(), store.Objects.Remove(marker!).ToArray());
            Assert.Equal(0, readsBeforeFirstDelete);
            if (digestMismatch)
                Assert.Equal(2, markerReads);
            else
                Assert.Equal(shouldComplete ? 2 : 5, markerReads);
            Assert.False(shouldComplete, cleanup.Code);
            return;
        }

        Assert.True(shouldComplete, cleanup.Code);
        Assert.Equal(uploads + 1, uploadsBeforeFirstDelete);
        Assert.True(readsBeforeFirstDelete >= 3);
        Assert.Equal(uploads + targets.Length, store.UploadCalls);
        Assert.Equal(deletes + 2 * targets.Length, store.DeleteCalls);
        Assert.Equal(before.Where(item => !targets.Contains(item)).ToArray(), store.Objects.ToArray());
        using var after = await service.ClassifyBeforeProviderAsync(next.Launch.Inputs.GitHubToken!,
            next.Invocation, next.PublicationScope, context, CancellationToken.None);
        Assert.Equal(PublicationRecoveryAction.NoPendingWork, after.Decision.Action);
        Assert.True(after.Decision.AllowsProvider);
        var successor = await AcceptGenerationAsync(next, commentId: 701);
        Assert.Equal(predecessor.Generation + 1, successor.Generation);
    }

    private sealed class ImmediateCleanupReadbackTime : TimeProvider
    {
        internal List<int> Delays { get; } = [];

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime,
            TimeSpan period)
        {
            Delays.Add((int)dueTime.TotalMilliseconds);
            return TimeProvider.System.CreateTimer(callback, state, TimeSpan.Zero, period);
        }
    }
}
