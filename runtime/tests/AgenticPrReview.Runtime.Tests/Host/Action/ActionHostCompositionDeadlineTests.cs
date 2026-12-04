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
    [InlineData(0, 5, true)]
    [InlineData(0, 8, false)]
    [InlineData(37, 2, true)]
    [InlineData(37, 4, true)]
    [InlineData(37, 5, false)]
    public async Task PublicationUsesIndependentWindowAndStopsAcceptanceAtExpiry(
        int prePublicationMinutes, int afterPublicationMinutes, bool accepted)
    {
        var scenario = ActionHostAuthorizationScenario.Valid(ActionHostAuthorizationRoute.WorkflowDispatch);
        var launch = FullLaunch(scenario.Launch);
        var github = new FullPathGitHubFactory(scenario.Transport.PullRequest);
        var clock = new DeadlineTestClock(LocatorTestData.Now);
        var store = FullPathStore(launch);
        store.BeforeList = (_, call) => { if (call == 1) clock.Advance(TimeSpan.FromMinutes(prePublicationMinutes)); };
        var publisher = SuccessfulPublisher(78);
        var mutate = publisher.Transport.OnMutation!;
        publisher.Transport.OnMutation = () => { mutate(); clock.Advance(TimeSpan.FromMinutes(afterPublicationMinutes)); };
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
    [InlineData("outcome-unknown")]
    [InlineData("conflict")]
    public async Task PostPublicationTraceDoesNotChangeAcceptanceOrMutationCounts(string outcome)
    {
        OpaqueStoreMutationState? failure = outcome switch
        {
            "not-committed" or "conflict" => OpaqueStoreMutationState.NotCommitted,
            "outcome-unknown" => OpaqueStoreMutationState.OutcomeUnknown,
            _ => null,
        };
        async Task<(ActionHostStatus Status, int Uploads, int Deletes, int Retained)> RunAsync(StateConflictTrace? trace)
        {
            var scenario = ActionHostAuthorizationScenario.Valid(ActionHostAuthorizationRoute.WorkflowDispatch);
            var launch = FullLaunch(scenario.Launch);
            var github = new FullPathGitHubFactory(scenario.Transport.PullRequest);
            var store = FullPathStore(launch);
            var publisher = SuccessfulPublisher(79);
            var resultUpload = 0;
            var failedUploads = 0;
            var addedResultObjects = 0;
            var priorObjects = store.Objects;
            store.AfterUpload = (request, call) =>
            {
                if (publisher.Transport.Bodies.Count == 0) return;

                if (resultUpload == 0)
                {
                    // The first upload after the sticky write prepares the result anchor.
                    resultUpload = call + 1;
                    if (failure is not { } mutationState) return;

                    priorObjects = store.Objects;
                    store.FailUploadOnUploadCall = resultUpload;
                    store.ScheduledUploadMutationState = mutationState;
                    store.ScheduledUploadFailure = outcome switch
                    {
                        "conflict" => OpaqueStoreFailure.Conflict,
                        "outcome-unknown" => OpaqueStoreFailure.OutcomeUnknown,
                        _ => OpaqueStoreFailure.Io,
                    };
                    if (mutationState == OpaqueStoreMutationState.OutcomeUnknown)
                        store.HideFailedUploadForNextLists = 128;
                }
                else if (call == resultUpload && failure.HasValue)
                {
                    failedUploads++;
                    addedResultObjects = store.Objects.Count(item =>
                        item.Reference.Name == request.Name &&
                        !priorObjects.Any(prior => prior.Reference == item.Reference));
                }
            };
            var completion = await new CurrentHostTestComposition(new ActionHostCompositionDependencies(
                scenario.EventReader, scenario.Factory, github, github, new FullPathStateDependencies(store, github),
                publisher, new FullPathProviderFactory(), new FrozenLocatorTimeProvider(LocatorTestData.Now), StagingPath,
                stateReconciliationDiagnosticSink: trace, stateConflictTrace: trace))
                .RunAsync(launch, default);

            Assert.Single(publisher.Transport.Bodies);
            Assert.Equal(!failure.HasValue, completion.Summary.StateDisposition == ActionHostStateDisposition.Accepted);
            Assert.True(resultUpload > 0);
            Assert.Equal(failure.HasValue ? 1 : 0, failedUploads);
            Assert.Equal(failure == OpaqueStoreMutationState.OutcomeUnknown ? 1 : 0, addedResultObjects);
            if (failure.HasValue) Assert.Equal(resultUpload, store.UploadCalls);
            return (completion.Status, store.UploadCalls, store.DeleteCalls, store.Objects.Length);
        }

        var trace = new StateConflictTrace();
        var observed = await RunAsync(trace);
        Assert.Equal(await RunAsync(null), observed);
        Assert.Equal(outcome switch
        {
            "success" => ActionHostStatus.Reviewed,
            "conflict" => ActionHostStatus.StateConflict,
            _ => ActionHostStatus.OutcomeAmbiguous,
        }, observed.Status);
        Assert.Equal(
            (failure.HasValue && outcome != "conflict"
                ? StateReconciliationStage.PublicationResultPersist : StateReconciliationStage.Unclassified,
                StateReconciliationDetail.NoDetail, (StateReconciliationTerminal?)null),
            trace.ReadReconciliation());
        if (outcome == "conflict")
        {
            Assert.Equal((StateConflictStage.PublicationResult, StateConflictReason.Conflict,
                StateReconciliationStage.PublicationResultPersist), trace.ReadWithSubstage());
        }
    }

    [Theory]
    [InlineData("list-io")]
    [InlineData("list-http502")]
    [InlineData("metadata-missing")]
    [InlineData("download-digest-mismatch")]
    [InlineData("list-cancelled")]
    [InlineData("inventory-cancelled")]
    [InlineData("list-conflict")]
    [InlineData("list-count-skew")]
    public async Task PublicationResultCleanupAuthorizationReadPreservesSettledEffects(string fault)
    {
        async Task<(ActionHostStatus Status, int Uploads, int Deletes, int Retained, int Lists,
            int MetadataReads, int Downloads, int ExactReadbacks)> RunAsync(StateConflictTrace? trace)
        {
            var scenario = ActionHostAuthorizationScenario.Valid(ActionHostAuthorizationRoute.WorkflowDispatch);
            var launch = FullLaunch(scenario.Launch);
            var github = new FullPathGitHubFactory(scenario.Transport.PullRequest);
            var store = FullPathStore(launch);
            var publisher = SuccessfulPublisher(79);
            OpaqueStoreObjectMetadata? anchor = null;
            OpaqueStoreObjectMetadata? result = null;
            OpaqueStoreName? firstFamily = null;
            var postStickyUploads = 0;
            var resultUploadCall = 0;
            var deletesAtResultUpload = 0;
            var readbacksAtResultUpload = 0;
            var retainedAtResultUpload = store.Objects;
            var authorizationReads = 0;
            OpaqueStoreCleanupListRetry? cleanupListRetry = null;
            var exactResultDownloads = 0;
            var faults = 0;
            store.AfterUpload = (request, call) =>
            {
                if (publisher.Transport.Bodies.Count == 0 || ++postStickyUploads > 2)
                    return;
                var uploaded = store.Objects.SingleOrDefault(metadata => metadata.Reference.Name == request.Name &&
                    metadata.EncryptedObjectDigest == request.EncryptedObjectDigest);
                if (postStickyUploads == 1)
                {
                    anchor = uploaded;
                    return;
                }
                result = uploaded;
                resultUploadCall = call;
                deletesAtResultUpload = store.DeleteCalls;
                readbacksAtResultUpload = store.ReadBackCalls;
                retainedAtResultUpload = store.Objects;
            };
            store.ListFault = request =>
            {
                if (result is null)
                    return null;
                firstFamily ??= request.Name;
                if (request.Name != firstFamily || exactResultDownloads != 1)
                    return null;
                authorizationReads++;
                cleanupListRetry = request.CleanupBadGatewayRetry;
                switch (fault)
                {
                    case "metadata-missing":
                        faults++;
                        store.MetadataFailure = OpaqueStoreFailure.NotFound;
                        return null;
                    case "download-digest-mismatch":
                        return null;
                    case "inventory-cancelled":
                        faults++;
                        throw new OperationCanceledException();
                    default:
                        faults++;
                        return fault switch
                        {
                            "list-io" => OpaqueStoreListResult.Fail(OpaqueStoreFailure.Io),
                            "list-http502" => OpaqueStoreListResult.Fail(OpaqueStoreFailure.Io) with
                            {
                                ReadFailureDetail = OpaqueStoreReadFailureDetail.Http502,
                            },
                            "list-cancelled" => OpaqueStoreListResult.Fail(OpaqueStoreFailure.Cancelled),
                            "list-count-skew" => OpaqueStoreListResult.Fail(OpaqueStoreFailure.Incomplete) with { CountSkew = true },
                            _ => OpaqueStoreListResult.Fail(OpaqueStoreFailure.Conflict),
                        };
                }
            };
            store.DownloadFault = request =>
            {
                if (request.Expected != result)
                    return OpaqueStoreFailure.None;
                exactResultDownloads++;
                if (fault != "download-digest-mismatch" || authorizationReads != 1)
                    return OpaqueStoreFailure.None;
                faults++;
                return OpaqueStoreFailure.DigestMismatch;
            };
            var completion = await new CurrentHostTestComposition(new ActionHostCompositionDependencies(
                scenario.EventReader, scenario.Factory, github, github, new FullPathStateDependencies(store, github),
                publisher, new FullPathProviderFactory(), new FrozenLocatorTimeProvider(LocatorTestData.Now), StagingPath,
                stateReconciliationDiagnosticSink: trace, stateConflictTrace: trace))
                .RunAsync(launch, default);

            Assert.Single(publisher.Transport.Bodies);
            Assert.Equal(1, publisher.Transport.Creates);
            Assert.Equal(0, publisher.Transport.Updates);
            Assert.Equal(fault is "list-conflict" or "list-count-skew"
                ? ActionHostStateDisposition.Conflict : ActionHostStateDisposition.NotCommitted,
                completion.Summary.StateDisposition);
            Assert.Equal(1, authorizationReads);
            Assert.NotNull(cleanupListRetry);
            Assert.Equal(1, faults);
            Assert.Equal(fault == "download-digest-mismatch" ? 2 : 1, exactResultDownloads);
            Assert.Equal(2, postStickyUploads);
            Assert.Equal(resultUploadCall, store.UploadCalls);
            Assert.Equal(deletesAtResultUpload, store.DeleteCalls);
            Assert.True(store.ReadBackCalls > readbacksAtResultUpload);
            Assert.NotNull(anchor);
            Assert.NotNull(result);
            Assert.NotEqual(anchor.Reference, result.Reference);
            Assert.Contains(anchor, store.Objects);
            Assert.Contains(result, store.Objects);
            Assert.Equal(retainedAtResultUpload.AsEnumerable(), store.Objects.AsEnumerable());
            return (completion.Status, store.UploadCalls, store.DeleteCalls, store.Objects.Length,
                store.ListCalls, store.MetadataCalls, store.DownloadCalls, store.ReadBackCalls);
        }

        var trace = new StateConflictTrace(observeCleanupAuthorizationReads: true);
        var previousTrace = new StateConflictTrace();
        var observed = await RunAsync(trace);
        Assert.Equal(await RunAsync(previousTrace), observed);
        Assert.Equal(await RunAsync(null), observed);
        if (fault == "list-http502")
        {
            Assert.Equal(new StateReadFailure(StateReadOperation.List, OpaqueStoreFailure.Io,
                OpaqueStoreReadFailureDetail.Http502), trace.ReadStateFailure(reconciling: true));
            Assert.Null(previousTrace.ReadStateFailure(reconciling: true));
        }
        if (fault is "list-conflict" or "list-count-skew")
        {
            Assert.Equal(ActionHostStatus.StateConflict, observed.Status);
            Assert.Equal((StateConflictStage.PublicationResult, StateConflictReason.Conflict,
                StateReconciliationStage.PublicationResultCleanup), trace.ReadWithSubstage());
            Assert.Equal(StateReconciliationStage.Unclassified, trace.ReadReconciliation().Stage);
            return;
        }

        Assert.Equal(ActionHostStatus.OutcomeAmbiguous, observed.Status);
        Assert.Equal((StateReconciliationStage.PublicationResultCleanup, StateReconciliationDetail.NoDetail,
            (StateReconciliationTerminal?)null), previousTrace.ReadReconciliation());
        var (detail, terminal) = fault switch
        {
            "metadata-missing" => (StateReconciliationDetail.CleanupAuthorizationMetadata, StateReconciliationTerminal.TargetAbsent),
            "download-digest-mismatch" => (StateReconciliationDetail.CleanupAuthorizationDownload, StateReconciliationTerminal.AuthenticationFailed),
            "list-cancelled" => (StateReconciliationDetail.CleanupAuthorizationList, StateReconciliationTerminal.Cancelled),
            "inventory-cancelled" => (StateReconciliationDetail.CleanupAuthorizationInventory, StateReconciliationTerminal.Cancelled),
            _ => (StateReconciliationDetail.CleanupAuthorizationList, StateReconciliationTerminal.Unavailable),
        };
        Assert.Equal((StateReconciliationStage.PublicationResultCleanup, detail, (StateReconciliationTerminal?)terminal),
            trace.ReadReconciliation());
    }

    [Theory]
    [InlineData(241, true)]
    [InlineData(479, true)]
    [InlineData(480, false)]
    public async Task PriorAcceptanceRecoveryHasEightMinutesFromSelection(int seconds, bool accepted)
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
    [InlineData(false, false, 8, false)]
    [InlineData(true, false, 8, false)]
    [InlineData(true, true, 8, false)]
    [InlineData(true, true, 42, false)]
    [InlineData(false, true, 8, true)]
    [InlineData(true, true, 8, true)]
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
                seedClock.Advance(ActionHostTimeBudget.FinalizationAllowance);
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
