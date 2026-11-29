using AgenticPrReview.Runtime.Host.State;
using AgenticPrReview.Runtime.ActionHostTrustedProofPayload;
using AgenticPrReview.Runtime.ActionHost;
using AgenticPrReview.Runtime.ActionHost.Authorization;
using AgenticPrReview.Runtime.ActionHost.Contracts;
using AgenticPrReview.Runtime.Host.State.Locator;
using AgenticPrReview.Runtime.Host.State.OpaqueStore;
using AgenticPrReview.Runtime.Tests.Agent.Loop;
using AgenticPrReview.Runtime.Tests.Host.Action.Authorization;
using AgenticPrReview.Runtime.Tests.Host.Publishing.GitHub.Sticky;
using AgenticPrReview.Runtime.Tests.Host.State.Locator;

namespace AgenticPrReview.Runtime.Tests.Host.Action;

public sealed partial class ActionHostCompositionTests
{
    [Fact]
    public void OriginalPreviewStopKeepsTheWidenedRuntimeAndStopsAtTheParentUnitLimit()
    {
        var clock = new DeadlineTestClock();
        using var stop = OriginalPreviewStop.Create(clock);
        clock.Advance(TimeSpan.FromSeconds(1021));
        Assert.False(stop.IsCancellationRequested);
        clock.Advance(TimeSpan.FromSeconds(1678));
        Assert.False(stop.IsCancellationRequested);
        clock.Advance(TimeSpan.FromSeconds(1));
        Assert.True(stop.IsCancellationRequested);
    }

    [Fact]
    public async Task ProductionCompositionCancelsInFlightStateAtPreStickyDeadline()
    {
        var scenario = ActionHostAuthorizationScenario.Valid(ActionHostAuthorizationRoute.WorkflowDispatch);
        var github = new FullPathGitHubFactory(scenario.Transport.PullRequest);
        var clock = new DeadlineTestClock(LocatorTestData.Now);
        var store = new DeadlineBlockingStore();
        var provider = new FullPathProviderFactory();
        var publisher = new FakePublisherTransportFactory();
        var staging = StagingPath();
        var run = new CurrentHostTestComposition(new ActionHostCompositionDependencies(
            scenario.EventReader, scenario.Factory, github, github,
            new FullPathStateDependencies(store, github), publisher, provider, clock, () => staging))
            .RunAsync(FullLaunch(scenario.Launch), default);
        await store.Entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        clock.Advance(ActionHostTimeBudget.PreStickyAllowance);
        var completion = await run.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.True(store.Observed.IsCancellationRequested);
        Assert.Equal(ActionHostStatus.Cancelled, completion.Status);
        Assert.Equal(0, provider.Creates);
        Assert.Empty(publisher.Transport.Bodies);
        Assert.False(Directory.Exists(staging));
    }

    [Theory]
    [InlineData(30)]
    [InlineData(37)]
    public async Task ProductionStateDelayConsumesAgentHeadroomAndStillCoversLateAcceptance(int minutes)
    {
        var scenario = ActionHostAuthorizationScenario.Valid(ActionHostAuthorizationRoute.WorkflowDispatch);
        var launch = FullLaunch(scenario.Launch);
        var github = new FullPathGitHubFactory(scenario.Transport.PullRequest);
        var clock = new DeadlineTestClock(LocatorTestData.Now);
        var store = FullPathStore(launch);
        store.BeforeList = (_, call) => { if (call == 1) clock.Advance(TimeSpan.FromMinutes(minutes)); };
        var provider = new FullPathProviderFactory();
        var publisher = SuccessfulPublisher(77);
        var staging = StagingPath();
        var completion = await new CurrentHostTestComposition(new ActionHostCompositionDependencies(
            scenario.EventReader, scenario.Factory, github, github,
            new FullPathStateDependencies(store, github), publisher, provider, clock, () => staging))
            .RunAsync(launch, default);
        var request = Assert.Single(provider.Requests);
        Assert.Equal(ActionHostTimeBudget.PreStickyAllowance - TimeSpan.FromMinutes(minutes), request.RemainingHostTime);
        Assert.Equal(ActionHostStateDisposition.Accepted, completion.Summary.StateDisposition);
        Assert.False(Directory.Exists(staging));
    }

    [Theory]
    [InlineData(2, true)]
    [InlineData(4, false)]
    [InlineData(5, false)]
    public async Task PublicationUsesIndependentWindowAndStopsAcceptanceAtExpiry(int minutes, bool accepted)
    {
        var scenario = ActionHostAuthorizationScenario.Valid(ActionHostAuthorizationRoute.WorkflowDispatch);
        var launch = FullLaunch(scenario.Launch);
        var github = new FullPathGitHubFactory(scenario.Transport.PullRequest);
        var clock = new DeadlineTestClock(LocatorTestData.Now);
        var store = FullPathStore(launch);
        store.BeforeList = (_, call) => { if (call == 1) clock.Advance(ActionHostTimeBudget.PreStickyAllowance - TimeSpan.FromMinutes(1)); };
        var publisher = SuccessfulPublisher(78);
        var mutate = publisher.Transport.OnMutation!;
        publisher.Transport.OnMutation = () => { mutate(); clock.Advance(TimeSpan.FromMinutes(minutes)); };
        var completion = await new CurrentHostTestComposition(new ActionHostCompositionDependencies(
            scenario.EventReader, scenario.Factory, github, github,
            new FullPathStateDependencies(store, github), publisher, new FullPathProviderFactory(), clock, StagingPath))
            .RunAsync(launch, default);
        Assert.Single(publisher.Transport.Bodies);
        Assert.Equal(accepted, completion.Summary.StateDisposition == ActionHostStateDisposition.Accepted);
        // A known committed sticky write without accepted state preserves the
        // existing cancellation result; it must not become a clean review.
        Assert.Equal(accepted ? ActionHostStatus.Reviewed : ActionHostStatus.InternalFailure, completion.Status);
    }

    [Theory]
    [InlineData("success")]
    [InlineData("not-committed")]
    [InlineData("final-readback")]
    public async Task PostPublicationTraceDoesNotChangeAcceptanceOrMutationCounts(string scenarioName)
    {
        async Task<(ActionHostStatus Status, int Uploads, int Deletes, int Published)> RunAsync(StateConflictTrace? trace)
        {
            var scenario = ActionHostAuthorizationScenario.Valid(ActionHostAuthorizationRoute.WorkflowDispatch);
            var launch = FullLaunch(scenario.Launch);
            var github = new FullPathGitHubFactory(scenario.Transport.PullRequest);
            var store = FullPathStore(launch);
            var publisher = SuccessfulPublisher(79);
            var publish = publisher.Transport.OnMutation!;
            var sentinelUploads = 0;
            var postSentinelDeletes = 0;
            OpaqueStoreObjectMetadata? previous = null;
            publisher.Transport.OnMutation = () =>
            {
                publish();
                previous = Assert.Single(store.Objects, item => item.Reference.Name.Value == LocatorRootFormat.StoreName);
                if (scenarioName == "not-committed")
                {
                    store.FailNextUploadForName = new(LocatorRootFormat.StoreName);
                    store.ScheduledUploadFailure = OpaqueStoreFailure.Io;
                    store.ScheduledUploadMutationState = OpaqueStoreMutationState.NotCommitted;
                }
                store.AfterUpload = (upload, _) =>
                {
                    if (upload.Name.Value != LocatorRootFormat.StoreName) return;
                    sentinelUploads++;
                    if (scenarioName != "final-readback") return;
                    store.AfterDelete = () =>
                    {
                        postSentinelDeletes++;
                        store.ReadBackFailure = OpaqueStoreFailure.Io;
                    };
                };
            };
            var completion = await new CurrentHostTestComposition(new ActionHostCompositionDependencies(
                scenario.EventReader, scenario.Factory, github, github, new FullPathStateDependencies(store, github),
                publisher, new FullPathProviderFactory(), new DeadlineTestClock(LocatorTestData.Now), StagingPath,
                stateReconciliationDiagnosticSink: trace, stateConflictTrace: trace))
                .RunAsync(launch, default);

            Assert.Single(publisher.Transport.Bodies);
            Assert.Equal(scenarioName == "success", completion.Summary.StateDisposition == ActionHostStateDisposition.Accepted);
            Assert.NotNull(previous);
            var sentinel = Assert.Single(store.Objects, item => item.Reference.Name.Value == LocatorRootFormat.StoreName);
            if (scenarioName == "not-committed")
            {
                Assert.Equal(previous!, sentinel);
            }
            else
            {
                Assert.NotEqual(previous!, sentinel);
            }
            Assert.Equal(1, sentinelUploads);
            Assert.Equal(scenarioName == "final-readback" ? 1 : 0, postSentinelDeletes);
            return (completion.Status, store.UploadCalls, store.DeleteCalls, publisher.Transport.Bodies.Count);
        }

        var trace = new StateConflictTrace();
        var observed = await RunAsync(trace);
        Assert.Equal(await RunAsync(null), observed);
        Assert.Equal(scenarioName == "success" ? ActionHostStatus.Reviewed : ActionHostStatus.OutcomeAmbiguous, observed.Status);
        var (stage, detail, terminal) = trace.ReadReconciliation();
        Assert.Equal(scenarioName == "success" ? StateReconciliationStage.Unclassified : StateReconciliationStage.AcceptancePrepare, stage);
        Assert.Equal(scenarioName switch
        {
            "not-committed" => StateReconciliationDetail.LocatorCoverage,
            "final-readback" => StateReconciliationDetail.LocatorFinalReadback,
            _ => StateReconciliationDetail.NoDetail,
        }, detail);
        Assert.Equal<StateReconciliationTerminal?>(scenarioName switch
        {
            "not-committed" => StateReconciliationTerminal.NotCommitted,
            "final-readback" => StateReconciliationTerminal.Unavailable,
            _ => null,
        }, terminal);
    }

    [Theory]
    [InlineData(239, true)]
    [InlineData(240, false)]
    public async Task PriorAcceptanceRecoveryHasFourMinutesFromSelection(int seconds, bool accepted)
    {
        var scenario = ActionHostAuthorizationScenario.Valid(ActionHostAuthorizationRoute.WorkflowDispatch);
        var launch = FullLaunch(scenario.Launch);
        var github = new FullPathGitHubFactory(scenario.Transport.PullRequest);
        var store = FullPathStore(launch);
        var publisher = SuccessfulPublisher(79);
        var provider = new FullPathProviderFactory();
        var armed = false;
        store.AfterUpload = (_, call) =>
        {
            if (armed || publisher.Transport.Bodies.Count == 0) return;
            armed = true;
            store.FailUploadOnUploadCall = call + 1;
            store.ScheduledUploadFailure = OpaqueStoreFailure.OutcomeUnknown;
            store.ScheduledUploadMutationState = OpaqueStoreMutationState.OutcomeUnknown;
            store.HideFailedUploadForNextLists = 128;
        };
        var first = await new CurrentHostTestComposition(new ActionHostCompositionDependencies(
            scenario.EventReader, scenario.Factory, github, github,
            new FullPathStateDependencies(store, github), publisher, provider,
            new FrozenLocatorTimeProvider(LocatorTestData.Now), StagingPath)).RunAsync(launch, default);
        Assert.True(armed);
        Assert.Equal(ActionHostStatus.OutcomeAmbiguous, first.Status);
        var clock = new DeadlineTestClock(LocatorTestData.Now);
        var advanced = false;
        store.HideNextUploadedObjectForNextLists = 0;
        store.AfterUpload = (_, _) =>
        {
            if (advanced) return;
            advanced = true;
            clock.Advance(TimeSpan.FromSeconds(seconds));
        };
        var resumed = await new CurrentHostTestComposition(new ActionHostCompositionDependencies(
            scenario.EventReader, scenario.Factory, github, github,
            new FullPathStateDependencies(store, github), publisher, provider, clock, StagingPath))
            .RunAsync(WithoutProviderKey(launch), default);
        Assert.True(advanced);
        Assert.Equal(accepted, resumed.Summary.StateDisposition == ActionHostStateDisposition.Accepted);
        Assert.Equal(1, provider.Runs);
        Assert.Single(publisher.Transport.Bodies);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ExistingStateClassificationCancellationPreservesConflictWithoutNewWrites(bool callerCancellation)
    {
        var scenario = ActionHostAuthorizationScenario.Valid(ActionHostAuthorizationRoute.WorkflowDispatch);
        var launch = FullLaunch(scenario.Launch);
        var github = new FullPathGitHubFactory(scenario.Transport.PullRequest);
        var store = FullPathStore(launch);
        var publisher = SuccessfulPublisher(80);
        var provider = new FullPathProviderFactory();
        var first = await new CurrentHostTestComposition(new ActionHostCompositionDependencies(
            scenario.EventReader, scenario.Factory, github, github,
            new FullPathStateDependencies(store, github), publisher, provider,
            new FrozenLocatorTimeProvider(LocatorTestData.Now), StagingPath)).RunAsync(launch, default);
        Assert.Equal(ActionHostStatus.Reviewed, first.Status);
        var uploads = store.UploadCalls;
        var clock = new DeadlineTestClock(LocatorTestData.Now);
        using var caller = new CancellationTokenSource();
        CancellationToken observed = default;
        publisher.Transport.OnList = () =>
        {
            observed = publisher.Transport.ListCancellationTokens[^1];
            if (callerCancellation) caller.Cancel();
            else clock.Advance(ActionHostTimeBudget.PreStickyAllowance);
        };
        var resumed = await new CurrentHostTestComposition(new ActionHostCompositionDependencies(
            scenario.EventReader, scenario.Factory, github, github,
            new FullPathStateDependencies(store, github), publisher, provider, clock, StagingPath))
            .RunAsync(WithoutProviderKey(launch), caller.Token);
        Assert.True(observed.IsCancellationRequested);
        Assert.Equal(ActionHostStatus.StateConflict, resumed.Status);
        Assert.Equal(uploads, store.UploadCalls);
        Assert.Equal(1, provider.Runs);
        Assert.Single(publisher.Transport.Bodies);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task CurrentCandidateStickyReadbackCancellationPreservesConflict(bool callerCancellation)
    {
        var scenario = ActionHostAuthorizationScenario.Valid(ActionHostAuthorizationRoute.WorkflowDispatch);
        var launch = FullLaunch(scenario.Launch);
        var github = new FullPathGitHubFactory(scenario.Transport.PullRequest);
        var store = FullPathStore(launch);
        var publisher = EmptyPublisher();
        var provider = new FullPathProviderFactory();
        var clock = new DeadlineTestClock(LocatorTestData.Now);
        using var caller = new CancellationTokenSource();
        publisher.Transport.OnList = () =>
        {
            if (callerCancellation) caller.Cancel();
            else clock.Advance(ActionHostTimeBudget.PreStickyAllowance);
        };
        var completion = await new CurrentHostTestComposition(new ActionHostCompositionDependencies(
            scenario.EventReader, scenario.Factory, github, github,
            new FullPathStateDependencies(store, github), publisher, provider, clock, StagingPath))
            .RunAsync(launch, caller.Token);
        Assert.Equal(ActionHostStatus.StateConflict, completion.Status);
        Assert.True(store.UploadCalls > 0);
        Assert.Equal(1, provider.Runs);
        Assert.Empty(publisher.Transport.Bodies);
        Assert.True(publisher.Transport.ListCancellationTokens[^1].IsCancellationRequested);
    }

    [Theory]
    [InlineData(false, false, 4, false)]
    [InlineData(true, false, 4, false)]
    [InlineData(true, true, 4, false)]
    [InlineData(true, true, 42, false)]
    [InlineData(false, true, 4, true)]
    [InlineData(true, true, 4, true)]
    public async Task VerifiedAcceptanceSurvivesOptionalWorkDeadline(bool resume, bool throwCancellation, int minutes, bool inlineExpiry)
    {
        var scenario = ActionHostAuthorizationScenario.Valid(ActionHostAuthorizationRoute.WorkflowDispatch);
        var launch = FullLaunch(scenario.Launch);
        var github = new FullPathGitHubFactory(scenario.Transport.PullRequest, withInlineFile: true);
        var store = FullPathStore(launch);
        var publisher = SuccessfulPublisher(81);
        var provider = new FullPathProviderFactory(withFinding: true);
        if (resume)
        {
            // Leave genuine optional cleanup debt by expiring the first Host
            // after its verified acceptance. Recovery retains only the public
            // finding count, so it cannot recreate the old private inline map.
            var seedClock = new DeadlineTestClock(LocatorTestData.Now);
            var seedExpired = false;
            var seedHook = new DeadlineAcceptedInlineHook(() => store.BeforeList = (_, _) =>
            {
                seedExpired = true;
                seedClock.Advance(TimeSpan.FromMinutes(4));
                throw new OperationCanceledException();
            });
            var seeded = await new CurrentHostTestComposition(new ActionHostCompositionDependencies(
                scenario.EventReader, scenario.Factory, github, github,
                new FullPathStateDependencies(store, github), publisher, provider,
                seedClock, StagingPath, seedHook)).RunAsync(launch, default);
            Assert.True(seedExpired);
            Assert.Equal(ActionHostStateDisposition.Accepted, seeded.Summary.StateDisposition);
            store.BeforeList = null;
        }
        var clock = new DeadlineTestClock(LocatorTestData.Now);
        var expired = false;
        (int, int, int, int, int, int) Counts() => (store.ListCalls, store.MetadataCalls,
            store.DownloadCalls, store.UploadCalls, store.ReadBackCalls, store.DeleteCalls);
        var atExpiry = Counts();
        var inline = new DeadlineAcceptedInlineHook(() =>
        {
            if (inlineExpiry)
            {
                expired = true;
                clock.Advance(TimeSpan.FromMinutes(minutes));
                atExpiry = Counts();
                throw new OperationCanceledException();
            }
            store.BeforeList = (_, _) =>
            {
                Assert.False(expired);
                expired = true;
                clock.Advance(TimeSpan.FromMinutes(minutes));
                atExpiry = Counts();
                if (throwCancellation) throw new OperationCanceledException();
            };
        });
        if (resume)
        {
            // The first real cleanup delete happens only after the durable
            // acceptance was recovered. Expire on its next inventory read.
            store.BeforeDelete = () => store.BeforeList = (_, _) =>
            {
                Assert.False(expired);
                expired = true;
                clock.Advance(TimeSpan.FromMinutes(minutes));
                atExpiry = Counts();
                if (throwCancellation) throw new OperationCanceledException();
            };
        }
        var completion = await new CurrentHostTestComposition(new ActionHostCompositionDependencies(
            scenario.EventReader, scenario.Factory, github, github,
            new FullPathStateDependencies(store, github), publisher, provider, clock, StagingPath, inline))
            .RunAsync(resume ? WithoutProviderKey(launch) : launch, default);
        Assert.True(expired);
        Assert.Equal(ActionHostStateDisposition.Accepted, completion.Summary.StateDisposition);
        Assert.Equal(resume || inlineExpiry ? ActionHostStatus.ReviewedWithInlineWarnings : ActionHostStatus.Reviewed, completion.Status);
        Assert.Equal(resume ? 0 : 1, inline.Calls);
        Assert.Equal(atExpiry, Counts());
        store.BeforeList = null;
        var recovered = await new CurrentHostTestComposition(new ActionHostCompositionDependencies(
            scenario.EventReader, scenario.Factory, github, github,
            new FullPathStateDependencies(store, github), publisher, provider,
            new FrozenLocatorTimeProvider(LocatorTestData.Now), StagingPath, new ConsumingInlineHook()))
            .RunAsync(WithoutProviderKey(launch), default);
        Assert.Equal(ActionHostStateDisposition.Accepted, recovered.Summary.StateDisposition);
        Assert.Equal(1, provider.Runs);
        Assert.Single(publisher.Transport.Bodies);
    }

    private sealed class DeadlineAcceptedInlineHook(System.Action afterAcceptance) : IActionHostPostAcceptanceInlineHook
    {
        internal int Calls { get; private set; }
        public Task<ActionHostInlineHookResult> PublishAsync(
            ActionHostCoordinator.PostAcceptanceInlineRequest request, CancellationToken cancellationToken)
        {
            Assert.True(request.TryConsume(out _));
            Calls++;
            afterAcceptance();
            return Task.FromResult(ActionHostInlineHookResult.Complete);
        }
    }

    private sealed class DeadlineBlockingStore : IRestrictedStateStore
    {
        internal TaskCompletionSource Entered { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        internal CancellationToken Observed { get; private set; }
        public async Task<OpaqueStoreListResult> ListExactAsync(OpaqueStoreListRequest request, CancellationToken token)
        {
            Observed = token;
            Entered.TrySetResult();
            await Task.Delay(Timeout.InfiniteTimeSpan, token);
            throw new InvalidOperationException();
        }
        public Task<OpaqueStoreMetadataResult> ReadMetadataAsync(OpaqueStoreMetadataRequest request, CancellationToken token) => throw new InvalidOperationException();
        public Task<OpaqueStoreDownloadResult> DownloadAsync(OpaqueStoreDownloadRequest request, CancellationToken token) => throw new InvalidOperationException();
        public Task<OpaqueStoreUploadResult> UploadImmutableAsync(OpaqueStoreUploadRequest request, CancellationToken token) => throw new InvalidOperationException();
        public Task<OpaqueStoreReadBackResult> ReadBackExactAsync(OpaqueStoreReadBackRequest request, CancellationToken token) => throw new InvalidOperationException();
        public Task<OpaqueStoreDeleteResult> DeleteExactAsync(OpaqueStoreDeleteRequest request, CancellationToken token) => throw new InvalidOperationException();
    }
}
