using AgenticPrReview.Runtime.ActionHost.Authorization;
using AgenticPrReview.Runtime.Host.Publishing.GitHub.Common;
using AgenticPrReview.Runtime.Host.Publishing.GitHub.Sticky;
using AgenticPrReview.Runtime.Host.Publishing.Recovery;
using AgenticPrReview.Runtime.Host.Publishing.Rendering;
using AgenticPrReview.Runtime.Host.State.Transactions;
using AgenticPrReview.Runtime.Tests.Host.Publishing.GitHub.Sticky;
using AgenticPrReview.Runtime.Tests.Host.State.Transactions;
using AgenticPrReview.Runtime.Host.State;
using AgenticPrReview.Runtime.Host.State.Lineage;
using AgenticPrReview.Runtime.Host.State.OpaqueStore;
using AgenticPrReview.Runtime.Host.State.Locator;
using AgenticPrReview.Runtime.Host.State.Restore;
using AgenticPrReview.Runtime.Tests.Host.State.Lineage;
using AgenticPrReview.Runtime.Tests.Host.State.Locator;

namespace AgenticPrReview.Runtime.Tests.Host.State;

public sealed class PreviewStateConflictTraceTests
{
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task LocatorFinalReadbackAfterOldAbsenceIsRecordedWithoutChangingMutationCounts(bool failFinalReadback)
    {
        async Task<(string Code, int Uploads, int Deletes)> RunAsync(StateConflictTrace? trace)
        {
            using var access = LocatorTestData.Access();
            using var keys = LocatorTestData.KeyRing(access);
            var store = new ScriptedLocatorStore();
            var service = new LocatorRootService(store, keys, new FrozenLocatorTimeProvider(LocatorTestData.Now), trace);
            var seeded = await service.ResolveAsync(access, 0, default);
            using var initial = seeded.Context;
            Assert.True(seeded.Succeeded, seeded.Code);
            var predecessor = Assert.Single(store.Objects);
            store.ResetCounts();
            if (failFinalReadback)
                store.AfterDelete = () => store.ReadBackFailure = OpaqueStoreFailure.Io;
            var dependent = predecessor.ExpiresAtUnixSeconds - StateRetentionRequirements.SentinelDependentMarginSeconds + 1;
            var final = await service.ResolveAsync(access, dependent, default);
            using var successor = final.Context;

            Assert.NotEqual(predecessor, Assert.Single(store.Objects));
            Assert.Equal(!failFinalReadback, final.Succeeded);
            if (!final.Succeeded)
                trace?.RecordReconciliation(StateReconciliationStage.AcceptancePrepare);
            return (final.Code, store.UploadCalls, store.DeleteCalls);
        }

        var trace = new StateConflictTrace();
        var observed = await RunAsync(trace);
        Assert.Equal(await RunAsync(null), observed);
        Assert.Equal((1, 1), (observed.Uploads, observed.Deletes));
        var (stage, detail, terminal) = trace.ReadReconciliation();
        Assert.Equal(failFinalReadback ? StateReconciliationStage.AcceptancePrepare : StateReconciliationStage.Unclassified, stage);
        Assert.Equal(failFinalReadback ? StateReconciliationDetail.LocatorFinalReadback : StateReconciliationDetail.NoDetail, detail);
        Assert.Equal<StateReconciliationTerminal?>(failFinalReadback ? StateReconciliationTerminal.Unavailable : null, terminal);
    }

    [Fact]
    public async Task PreviewStateTraceRetainsOnlyTheFirstFixedLocatorRefusal()
    {
        using var access = LocatorTestData.Access();
        using var keys = LocatorTestData.KeyRing(access);
        var store = new ScriptedLocatorStore { ListComplete = false };
        var result = await new LocatorRootService(store, keys, new FrozenLocatorTimeProvider(LocatorTestData.Now))
            .ResolveAsync(access, 0, CancellationToken.None);
        Assert.False(result.Succeeded);
        Assert.Equal(0, store.UploadCalls);
        var trace = new StateConflictTrace();
        trace.RecordReadback(StateConflictStage.Locator, result.Code, result.DiagnosticTerminal);
        trace.RecordCode(StateConflictStage.StateSelection, "unadmitted diagnostic value");
        Assert.Equal((StateConflictStage.Locator, StateConflictReason.Incomplete), trace.Read());
        Assert.Equal((StateConflictStage.Unclassified, StateConflictReason.Unknown), new StateConflictTrace().Read());
    }

    [Fact]
    public async Task LineageObservationKeepsItsIncompleteInventoryClassification()
    {
        using var lease = LineageTestData.Context();
        var store = new ScriptedLocatorStore { ListComplete = false };
        var service = new LineageService(store, lease.Time);
        var result = await service.ObserveReadOnlyAsync(
            lease.Context, LineageTestData.Request(lease.Access), CancellationToken.None);
        Assert.Equal(LineageCodes.Conflict, result.Code);
        Assert.Null(result.Context);
        var trace = new StateConflictTrace();
        trace.RecordLineage(StateConflictStage.LineageInventory, result);
        Assert.Equal((StateConflictStage.LineageInventory, StateConflictReason.Incomplete), trace.Read());
        Assert.Equal(0, store.UploadCalls);
        Assert.Equal(0, store.DeleteCalls);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task PublicationRecoveryTraceDistinguishesInventoryAndStickyReadback(bool inventoryFails)
    {
        var fixture = await RetainedStateTransactionEndToEndTests.CreateFixtureAsync();
        using var support = fixture.Support;
        using var context = fixture.Context;
        if (inventoryFails)
        {
            fixture.Store.ListComplete = false;
        }
        else
        {
            var run = await RetainedStateTransactionEndToEndTests.CompleteRunAsync(fixture);
            Assert.True(R4PreparedPublication.TryCreate(run.Outcome, fixture.PublicationScope, out var publication));
            var prepared = await SolusTransactionTestSupport.PrepareAsync(context, publication!, CancellationToken.None);
            using var candidate = Assert.IsType<RetainedStatePreparedCandidate>(prepared.Value);
            var persisted = await RestrictedStateService.PersistRetainedCandidateAsync(context, candidate, CancellationToken.None);
            Assert.True(persisted.Succeeded, persisted.Code);
        }

        // The empty transport script refuses the sticky read. It never writes.
        var factory = new FakePublisherTransportFactory();
        var recovery = new PublicationRecoveryService(new StickyCommentPublisher(factory));
        var trace = new StateConflictTrace();
        using var evaluation = await recovery.ClassifyBeforeProviderAsync(fixture.Launch.Inputs.GitHubToken!,
            fixture.Invocation, fixture.PublicationScope, context, CancellationToken.None, trace);
        Assert.Equal(PublicationRecoveryAction.Conflict, evaluation.Decision.Action);
        Assert.Equal(inventoryFails ? StateConflictStage.RecoveryInventory : StateConflictStage.StickyReadback,
            trace.Read().Stage);
        Assert.Equal(0, factory.Transport.Creates);
        Assert.Equal(0, factory.Transport.Updates);
    }

    [Theory]
    [InlineData("success")]
    [InlineData("admission")]
    [InlineData("candidate")]
    [InlineData("anchor-upload")]
    [InlineData("intent-upload")]
    [InlineData("target-visible")]
    [InlineData("target-census")]
    [InlineData("record-visible")]
    public async Task PublicationIntentTracePreservesRealP5OutcomeAndMutationCounts(string scenario)
    {
        async Task<(string Code, int Uploads, int Deletes)> RunAsync(StateConflictTrace? trace)
        {
            var fixture = await RetainedStateTransactionEndToEndTests.CreateFixtureAsync();
            using var support = fixture.Support;
            using var context = fixture.Context;
            var persisted = await PersistSyntheticCandidateAsync(fixture);
            using var candidate = persisted.Prepared;

            var publisher = new FakePublisherTransportFactory();
            publisher.Transport.Enqueue();
            using var evaluation = await new PublicationRecoveryService(new StickyCommentPublisher(publisher))
                .ClassifyBeforeProviderAsync(fixture.Launch.Inputs.GitHubToken!, fixture.Invocation, fixture.PublicationScope,
                    context, CancellationToken.None);
            Assert.Equal(PublicationRecoveryAction.ResumeBeforeIntent, evaluation.Decision.Action);
            Assert.False(evaluation.Decision.AllowsProvider);
            var uploads = fixture.Store.UploadCalls;
            var deletes = fixture.Store.DeleteCalls;

            void RefuseDelete()
            {
                fixture.Store.NextDeleteFailure = OpaqueStoreFailure.OutcomeUnknown;
                fixture.Store.NextDeleteMutationState = OpaqueStoreMutationState.OutcomeUnknown;
                if (scenario == "target-census") fixture.Store.ListComplete = false;
            }

            switch (scenario)
            {
                case "candidate":
                    fixture.Store.ListComplete = false;
                    break;
                case "anchor-upload":
                    fixture.Store.BeforeUpload = () => fixture.Store.NextUploadFailure = OpaqueStoreFailure.Io;
                    break;
                case "intent-upload":
                    fixture.Store.BeforeUpload = () =>
                        fixture.Store.BeforeUpload = () => fixture.Store.NextUploadFailure = OpaqueStoreFailure.Io;
                    break;
                case "target-visible":
                case "target-census":
                    fixture.Store.BeforeDelete = RefuseDelete;
                    break;
                case "record-visible":
                    fixture.Store.AfterDelete = () => fixture.Store.BeforeDelete = RefuseDelete;
                    break;
            }

            var selected = scenario == "admission" ? evaluation with { TargetExpectation = null } : evaluation;
            var result = await PublicationRecoveryPersistence.PersistIntentAndAuthorizeAsync(
                context, selected, CancellationToken.None, trace);
            using var intent = result.Value;
            Assert.Equal(0, publisher.Transport.Creates);
            Assert.Equal(0, publisher.Transport.Updates);
            Assert.Equal(scenario == "success", result.Succeeded);
            if (intent is not null)
            {
                Assert.Equal("success", scenario);
                Assert.Null(intent.StickyWriteAuthorization.PreviousTarget);
            }
            else
            {
                Assert.Equal(RetainedStateTransactionCodes.Conflict, result.Code);
            }
            return (result.Code, fixture.Store.UploadCalls - uploads, fixture.Store.DeleteCalls - deletes);
        }

        var trace = new StateConflictTrace();
        var traced = await RunAsync(trace);
        Assert.Equal(await RunAsync(null), traced);
        var (stage, reason) = trace.Read();
        Assert.Equal(scenario switch
        {
            "success" => StateConflictStage.Unclassified,
            "admission" => StateConflictStage.IntentAdmission,
            "candidate" => StateConflictStage.IntentCandidate,
            "anchor-upload" => StateConflictStage.IntentAnchorUpload,
            "intent-upload" => StateConflictStage.IntentPersistence,
            "record-visible" => StateConflictStage.IntentCleanupRecordUnconfirmed,
            _ => StateConflictStage.IntentCleanupTargetUnconfirmed,
        }, stage);
        if (scenario is "target-visible" or "record-visible") Assert.Equal(StateConflictReason.StillListed, reason);
        if (scenario == "target-census") Assert.Equal(StateConflictReason.CensusIncomplete, reason);
        Assert.Equal(scenario switch { "success" or "record-visible" => 2, "target-visible" or "target-census" => 1, _ => 0 },
            traced.Deletes);
    }

    [Theory]
    [InlineData("count-skew", 1, true)]
    [InlineData("count-skew", 2, true)]
    [InlineData("count-skew", 3, false)]
    [InlineData("compatible-duplicate", 1, true)]
    [InlineData("compatible-duplicate", 2, true)]
    [InlineData("compatible-duplicate", 3, false)]
    [InlineData("changed-descriptor", 1, false)]
    [InlineData("missing-descriptor", 1, false)]
    [InlineData("unclassified-duplicate", 1, false)]
    [InlineData("incomplete", 1, false)]
    [InlineData("upload-conflict", 0, false)]
    public async Task IntentCleanupReobservesOnlyTypedTransientMarkerCensusWithoutReplayingWrites(
        string scenario, int expectedFaults, bool shouldAuthorize)
    {
        var fixture = await RetainedStateTransactionEndToEndTests.CreateFixtureAsync();
        using var support = fixture.Support;
        using var context = fixture.Context;
        var candidate = await PersistSyntheticCandidateAsync(fixture);
        using var prepared = candidate.Prepared;
        var publisher = new FakePublisherTransportFactory();
        publisher.Transport.Enqueue();
        using var evaluation = await new PublicationRecoveryService(new StickyCommentPublisher(publisher))
            .ClassifyBeforeProviderAsync(fixture.Launch.Inputs.GitHubToken!, fixture.Invocation,
                fixture.PublicationScope, context, CancellationToken.None);
        Assert.Equal(PublicationRecoveryAction.ResumeBeforeIntent, evaluation.Decision.Action);
        Assert.False(evaluation.Decision.AllowsProvider);

        var store = fixture.Store;
        var before = store.Objects;
        var uploads = store.UploadCalls;
        var deletes = store.DeleteCalls;
        var delaysBefore = fixture.Time.ScheduledDelays.Count;
        var added = new List<OpaqueStoreObjectMetadata>();
        OpaqueStoreObjectMetadata? marker = null;
        var faults = 0;
        if (scenario == "upload-conflict")
        {
            store.FailUploadOnUploadCall = uploads + 3;
            store.ScheduledUploadFailure = OpaqueStoreFailure.Conflict;
            store.ScheduledUploadMutationState = OpaqueStoreMutationState.NotCommitted;
        }
        store.AfterUpload = (request, call) =>
        {
            var created = store.Objects.SingleOrDefault(item => item.Reference.Name == request.Name &&
                item.EncryptedObjectDigest == request.EncryptedObjectDigest);
            if (created is not null)
                added.Add(created);
            if (call == uploads + 3)
                marker = created;
        };
        store.ListFault = request =>
        {
            if (marker is null || request.Name != marker.Reference.Name || faults >= expectedFaults)
                return null;
            faults++;
            return scenario switch
            {
                "count-skew" => OpaqueStoreListResult.Fail(OpaqueStoreFailure.Incomplete) with { CountSkew = true },
                "compatible-duplicate" => OpaqueStoreListResult.Fail(OpaqueStoreFailure.Duplicate) with
                {
                    DuplicateReason = OpaqueStoreListDuplicateReason.RepeatedAfterRefresh,
                },
                "changed-descriptor" => OpaqueStoreListResult.Fail(OpaqueStoreFailure.Duplicate) with
                {
                    DuplicateReason = OpaqueStoreListDuplicateReason.DescriptorChanged,
                },
                "missing-descriptor" => OpaqueStoreListResult.Fail(OpaqueStoreFailure.Duplicate) with
                {
                    DuplicateReason = OpaqueStoreListDuplicateReason.DescriptorMissing,
                },
                "unclassified-duplicate" => OpaqueStoreListResult.Fail(OpaqueStoreFailure.Duplicate),
                _ => OpaqueStoreListResult.Fail(OpaqueStoreFailure.Incomplete),
            };
        };
        var deletionOrder = new List<(bool AnchorPresent, bool MarkerPresent)>();
        void ObserveDelete()
        {
            deletionOrder.Add((store.Objects.Contains(added[0]), store.Objects.Contains(marker!)));
            store.AfterDelete = ObserveDelete;
        }
        store.AfterDelete = ObserveDelete;

        var trace = new StateConflictTrace();
        var result = await PublicationRecoveryPersistence.PersistIntentAndAuthorizeAsync(
            context, evaluation, CancellationToken.None, trace);
        using var intent = result.Value;

        Assert.Equal(shouldAuthorize, result.Succeeded);
        Assert.Equal(expectedFaults, faults);
        Assert.Equal(uploads + 3, store.UploadCalls);
        Assert.Equal(scenario == "upload-conflict" ? 2 : 3, added.Count);
        Assert.Equal(0, publisher.Transport.Creates);
        Assert.Equal(0, publisher.Transport.Updates);
        IEnumerable<TimeSpan> expectedDelays = scenario is "count-skew" or "compatible-duplicate"
            ? new[] { TimeSpan.FromSeconds(5), TimeSpan.FromSeconds(10) }.Take(Math.Min(expectedFaults, 2))
            : [];
        Assert.Equal(expectedDelays, fixture.Time.ScheduledDelays.Skip(delaysBefore));
        if (shouldAuthorize)
        {
            Assert.NotNull(intent);
            Assert.Equal(deletes + 2, store.DeleteCalls);
            Assert.Equal(new[] { (false, true), (false, false) }, deletionOrder);
            Assert.Equal(added[1], Assert.Single(store.Objects.Except(before)));
            return;
        }

        Assert.Equal(RetainedStateTransactionCodes.Conflict, result.Code);
        Assert.Equal(deletes, store.DeleteCalls);
        Assert.Empty(deletionOrder);
        Assert.True(added.ToHashSet().SetEquals(store.Objects.Except(before)));
        var reason = scenario switch
        {
            "count-skew" => StateConflictReason.CensusIncomplete,
            "incomplete" => StateConflictReason.Incomplete,
            _ => StateConflictReason.Conflict,
        };
        var substage = scenario switch
        {
            "compatible-duplicate" => StateReconciliationStage.CleanupMarkerListDuplicateRepeatedAfterRefresh,
            "changed-descriptor" => StateReconciliationStage.CleanupMarkerListDuplicateDescriptorChanged,
            "missing-descriptor" => StateReconciliationStage.CleanupMarkerListDuplicateDescriptorMissing,
            "unclassified-duplicate" => StateReconciliationStage.CleanupMarkerListDuplicate,
            "upload-conflict" => StateReconciliationStage.CleanupMarkerUploadNotCommitted,
            _ => StateReconciliationStage.Unclassified,
        };
        Assert.Equal((StateConflictStage.IntentCleanupPersistence, reason, substage), trace.ReadWithSubstage());
    }

    [Theory]
    [InlineData("count-skew", 1)]
    [InlineData("count-skew", 2)]
    [InlineData("count-skew", 3)]
    [InlineData("compatible-duplicate", 1)]
    [InlineData("compatible-duplicate", 2)]
    [InlineData("compatible-duplicate", 3)]
    [InlineData("descriptor-missing", 1)]
    [InlineData("descriptor-changed", 1)]
    [InlineData("unclassified-duplicate", 1)]
    [InlineData("incomplete", 1)]
    [InlineData("upload-conflict", 0)]
    public async Task PublicationIntentAndResultRecordsReobserveTypedCensusWithoutReplayingWrites(
        string fault, int expectedFaults)
    {
        var recoverable = fault is "count-skew" or "compatible-duplicate";
        var shouldPersist = recoverable && expectedFaults < 3;
        IEnumerable<TimeSpan> expectedDelays = recoverable
            ? new[] { TimeSpan.FromSeconds(5), TimeSpan.FromSeconds(10) }.Take(Math.Min(expectedFaults, 2))
            : [];
        var (failureReason, terminal, storageSubstage, intentSubstage) = fault switch
        {
            "count-skew" => (StateConflictReason.CensusIncomplete, (StateReconciliationTerminal?)StateReconciliationTerminal.CensusUnstable,
                StateReconciliationStage.Unclassified, StateReconciliationStage.Unclassified),
            "incomplete" => (StateConflictReason.Incomplete, StateReconciliationTerminal.Incomplete,
                StateReconciliationStage.Unclassified, StateReconciliationStage.Unclassified),
            "compatible-duplicate" => (StateConflictReason.Conflict, StateReconciliationTerminal.Conflict,
                StateReconciliationStage.AnchorListDuplicateRepeatedAfterRefresh, StateReconciliationStage.IntentRecordListDuplicateRepeatedAfterRefresh),
            "descriptor-missing" => (StateConflictReason.Conflict, StateReconciliationTerminal.Conflict,
                StateReconciliationStage.AnchorListDuplicateDescriptorMissing, StateReconciliationStage.IntentRecordListDuplicateDescriptorMissing),
            "descriptor-changed" => (StateConflictReason.Conflict, StateReconciliationTerminal.Conflict,
                StateReconciliationStage.AnchorListDuplicateDescriptorChanged, StateReconciliationStage.IntentRecordListDuplicateDescriptorChanged),
            "upload-conflict" => (StateConflictReason.Conflict, StateReconciliationTerminal.NotCommitted,
                StateReconciliationStage.UploadNotCommitted, StateReconciliationStage.IntentRecordUploadNotCommitted),
            _ => (StateConflictReason.Conflict, StateReconciliationTerminal.Conflict,
                StateReconciliationStage.AnchorListDuplicate, StateReconciliationStage.IntentRecordListDuplicate),
        };

        await RunAsync(faultResult: false);
        await RunAsync(faultResult: true);

        async Task RunAsync(bool faultResult)
        {
            var fixture = await RetainedStateTransactionEndToEndTests.CreateFixtureAsync();
            using var support = fixture.Support;
            using var context = fixture.Context;
            var candidate = await PersistSyntheticCandidateAsync(fixture);
            using var prepared = candidate.Prepared;
            var publisher = new FakePublisherTransportFactory();
            publisher.Transport.Enqueue();
            var sticky = new StickyCommentPublisher(publisher, fixture.Time);
            var recovery = new PublicationRecoveryService(sticky);
            using var evaluation = await recovery.ClassifyBeforeProviderAsync(fixture.Launch.Inputs.GitHubToken!,
                fixture.Invocation, fixture.PublicationScope, context, CancellationToken.None);
            Assert.Equal(PublicationRecoveryAction.ResumeBeforeIntent, evaluation.Decision.Action);

            var store = fixture.Store;
            var trace = new StateConflictTrace();
            var observedWrites = new List<OpaqueStoreObjectMetadata>();
            OpaqueStoreObjectMetadata? semanticRecord = null;
            var faults = 0;

            var before = store.Objects;
            var uploads = store.UploadCalls;
            var deletes = store.DeleteCalls;
            var delays = fixture.Time.ScheduledDelays.Count;
            void ArmFault()
            {
                before = store.Objects;
                uploads = store.UploadCalls;
                deletes = store.DeleteCalls;
                delays = fixture.Time.ScheduledDelays.Count;
                if (fault == "upload-conflict")
                {
                    store.FailUploadOnUploadCall = uploads + 2;
                    store.ScheduledUploadFailure = OpaqueStoreFailure.Conflict;
                    store.ScheduledUploadMutationState = OpaqueStoreMutationState.NotCommitted;
                }
                store.AfterUpload = (request, call) =>
                {
                    var written = store.Objects.SingleOrDefault(item => item.Reference.Name == request.Name &&
                        item.EncryptedObjectDigest == request.EncryptedObjectDigest);
                    if (written is not null)
                        observedWrites.Add(written);
                    if (call == uploads + 2)
                        semanticRecord = written;
                };
                store.ListFault = request =>
                {
                    if (semanticRecord is null || request.Name != semanticRecord.Reference.Name || faults >= expectedFaults)
                        return null;
                    faults++;
                    return fault switch
                    {
                        "count-skew" => OpaqueStoreListResult.Fail(OpaqueStoreFailure.Incomplete) with { CountSkew = true },
                        "compatible-duplicate" => OpaqueStoreListResult.Fail(OpaqueStoreFailure.Duplicate) with
                        {
                            DuplicateReason = OpaqueStoreListDuplicateReason.RepeatedAfterRefresh,
                        },
                        "descriptor-missing" => OpaqueStoreListResult.Fail(OpaqueStoreFailure.Duplicate) with
                        {
                            DuplicateReason = OpaqueStoreListDuplicateReason.DescriptorMissing,
                        },
                        "descriptor-changed" => OpaqueStoreListResult.Fail(OpaqueStoreFailure.Duplicate) with
                        {
                            DuplicateReason = OpaqueStoreListDuplicateReason.DescriptorChanged,
                        },
                        "unclassified-duplicate" => OpaqueStoreListResult.Fail(OpaqueStoreFailure.Duplicate),
                        _ => OpaqueStoreListResult.Fail(OpaqueStoreFailure.Incomplete),
                    };
                };
            }

            if (!faultResult)
                ArmFault();
            var initial = await PublicationRecoveryPersistence.PersistIntentAndAuthorizeAsync(
                context, evaluation, CancellationToken.None, trace);
            using var intent = initial.Value;
            if (!faultResult)
            {
                Assert.Equal(shouldPersist, initial.Succeeded);
                if (shouldPersist)
                {
                    Assert.NotNull(intent);
                    Assert.Null(intent.StickyWriteAuthorization.PreviousTarget);
                    Assert.Equal(intent.Intent.RecordIdentity, intent.Observation.Intent!.RecordIdentity);
                }
                else
                {
                    Assert.Null(intent);
                    Assert.Equal(RetainedStateTransactionCodes.Conflict, initial.Code);
                    Assert.Equal((StateConflictStage.IntentPersistence, failureReason, intentSubstage),
                        trace.ReadWithSubstage());
                }
            }
            else
            {
                Assert.True(initial.Succeeded, initial.Code);
                Assert.NotNull(intent);
                Assert.True(PublicationRecoveryService.TryRestoreRendered(intent.Observation.StoredPublication, out var rendered));
                Assert.True(AuthorizedStickyPublicationRequest.TryCreateRecovery(fixture.Invocation, fixture.PublicationScope,
                    rendered!, intent.Observation, intent.StickyWriteAuthorization, out var authorized));
                var comment = StickyPublicationTestData.Comment(99, rendered!.Comment);
                publisher.Transport.Enqueue();
                publisher.Transport.Enqueue(comment);
                publisher.Transport.Mutation = BoundedGitHubHttpResult<BoundedGitHubIssueComment>.Success(comment);
                publisher.Transport.Read = BoundedGitHubHttpResult<BoundedGitHubIssueComment>.Success(comment);
                var publication = await sticky.PublishAsync(fixture.Launch.Inputs.GitHubToken!, authorized!, CancellationToken.None);
                Assert.Equal(BoundedGitHubPublisherOutcome.WrittenAndReadBack, publication.Outcome);
                Assert.NotNull(publication.Receipt);

                var owned = await RestrictedStateService.RenewRetainedStateOwnershipAsync(
                    context, candidate, prior: null, intent.Observation.Records, CancellationToken.None);
                using var ownership = Assert.IsType<RetainedStateOwnership>(owned.Value);
                Assert.True(PublicationRecoveryPersistence.TryCreateStickyReadbackWrite(candidate, intent.Intent.RecordIdentity,
                    publication.Receipt, fixture.Time.UnixSeconds, prepared.Header.LogicalExpiresAtUnixSeconds,
                    out var expectedResult, out var request));
                ArmFault();
                var attemptResult = await RestrictedStateService.PrepareRetainedOpaqueWriteAsync(
                    context, ownership, request!, CancellationToken.None);
                using var attempt = Assert.IsType<RetainedStateOpaqueWriteAttempt>(attemptResult.Value);
                Assert.Equal(StateObjectClass.PublicationIntent, attempt.ObjectClass);
                var result = await RestrictedStateService.PersistPreparedRetainedOpaqueWriteAsync(
                    context, attempt, CancellationToken.None);
                using var persisted = result.Value;
                Assert.Equal(shouldPersist, result.Succeeded);
                if (shouldPersist)
                {
                    Assert.NotNull(persisted);
                    Assert.Equal(semanticRecord, persisted.Metadata);
                    var cleanup = await PublicationRecoveryPersistence.CleanupCompletedWriteAnchorAsync(
                        context, attempt, CancellationToken.None);
                    Assert.True(cleanup.Completed, cleanup.Code);
                    publisher.Transport.Enqueue(comment);
                    publisher.Transport.Enqueue(comment);
                    using var settled = await recovery.ClassifyBeforeProviderAsync(fixture.Launch.Inputs.GitHubToken!,
                        fixture.Invocation, fixture.PublicationScope, context, CancellationToken.None);
                    Assert.Equal(PublicationRecoveryAction.CompleteAcceptance, settled.Decision.Action);
                    Assert.Equal(expectedResult, settled.Observation!.StickyReadback);
                }
                else
                {
                    Assert.Null(persisted);
                    Assert.Equal(RetainedStateTransactionCodes.Conflict, result.Code);
                    Assert.Equal(terminal, result.DiagnosticTerminal);
                    Assert.Equal(storageSubstage, result.DiagnosticSubstage);
                }
            }

            Assert.Equal(expectedFaults, faults);
            Assert.Equal(expectedDelays, fixture.Time.ScheduledDelays.Skip(delays));
            Assert.Equal(uploads + (shouldPersist ? 3 : 2), store.UploadCalls);
            Assert.Equal(deletes + (shouldPersist ? 2 : 0), store.DeleteCalls);
            Assert.Equal(faultResult ? 1 : 0, publisher.Transport.Creates);
            Assert.Equal(0, publisher.Transport.Updates);
            Assert.Equal(shouldPersist ? 3 : fault == "upload-conflict" ? 1 : 2, observedWrites.Count);
            if (shouldPersist)
                Assert.Equal(semanticRecord, Assert.Single(store.Objects.Except(before)));
            else
            {
                Assert.True(observedWrites.ToHashSet().SetEquals(store.Objects.Except(before)));
                using var pending = await recovery.ClassifyBeforeProviderAsync(fixture.Launch.Inputs.GitHubToken!,
                    fixture.Invocation, fixture.PublicationScope, context, CancellationToken.None);
                Assert.Equal(fault == "upload-conflict"
                    ? PublicationRecoveryAction.Conflict : PublicationRecoveryAction.ResumeAnchoredWrite,
                    pending.Decision.Action);
                Assert.False(pending.Decision.AllowsProvider);
                Assert.Equal(uploads + 2, store.UploadCalls);
                Assert.Equal(deletes, store.DeleteCalls);
            }
        }
    }

    [Theory]
    [InlineData("transient-skew", 1, true, true)]
    [InlineData("two-transient-skews", 2, true, true)]
    [InlineData("upload-reply-lost", 2, true, true)]
    [InlineData("exact-readback-unavailable", 2, true, true)]
    [InlineData("persistent-skew", 3, false, true)]
    [InlineData("incomplete", 1, false, true)]
    [InlineData("duplicate", 1, false, true)]
    [InlineData("duplicate", 1, false, false)]
    [InlineData("duplicate-descriptor-changed", 1, false, true)]
    [InlineData("duplicate-descriptor-changed", 1, false, false)]
    [InlineData("list-conflict", 1, false, true)]
    [InlineData("metadata-conflict", 1, false, true)]
    [InlineData("download-conflict", 1, false, true)]
    [InlineData("download-conflict", 1, false, false)]
    [InlineData("multiple-exact", 1, false, true)]
    [InlineData("multiple-exact", 1, false, false)]
    public async Task RestoredPublicationIntentReconcilesOnlyTransientAnchorCensusSkew(
        string scenario, int expectedFaults, bool shouldAuthorize, bool traceEnabled)
    {
        var first = await RetainedStateTransactionEndToEndTests.CreateFixtureAsync(
            extraRetentionSeconds: 0, route: ActionHostAuthorizationRoute.WorkflowDispatch);
        using var firstSupport = first.Support;
        const long commentId = 700;
        var predecessor = await RetainedStateTransactionEndToEndTests.AcceptGenerationAsync(first, commentId);
        Assert.True(PublicationRecoveryService.TryRestoreRendered(predecessor.Publication, out var rendered));
        var comment = StickyPublicationTestData.Comment(commentId, rendered!.Comment);
        first.Context.Dispose();

        var next = await RetainedStateTransactionEndToEndTests.RestoreFixtureAsync(first,
            newWorkflowRun: true, reviewedHeadSha: new string('f', 40));
        using var nextSupport = next.Support;
        using var context = next.Context;
        var publisher = new FakePublisherTransportFactory();
        publisher.Transport.Enqueue(comment);
        publisher.Transport.Enqueue(comment);
        publisher.Transport.Enqueue(comment);
        publisher.Transport.Read = BoundedGitHubHttpResult<BoundedGitHubIssueComment>.Success(comment);
        var recovery = new PublicationRecoveryService(new StickyCommentPublisher(publisher));
        using var superseded = await recovery.ClassifyBeforeProviderAsync(next.Launch.Inputs.GitHubToken!,
            next.Invocation, next.PublicationScope, context, CancellationToken.None);
        Assert.Equal(PublicationRecoveryAction.CleanupSupersededRecovery, superseded.Decision.Action);
        var cleanup = await PublicationRecoveryService.CleanupHistoricalRecoveryRecordsAsync(
            next.Invocation, context, superseded, CancellationToken.None);
        Assert.True(cleanup.Completed, cleanup.Code);
        var candidate = await PersistSyntheticCandidateAsync(next);
        using var prepared = candidate.Prepared;
        using var evaluation = await recovery.ClassifyBeforeProviderAsync(next.Launch.Inputs.GitHubToken!,
            next.Invocation, next.PublicationScope, context, CancellationToken.None);
        Assert.Equal(PublicationRecoveryAction.ResumeBeforeIntent, evaluation.Decision.Action);
        Assert.False(evaluation.Decision.AllowsProvider);
        Assert.Equal(3, publisher.Transport.Lists);
        Assert.Equal(1, publisher.Transport.Reads);

        var store = next.Store;
        var before = store.Objects.ToArray();
        var uploads = store.UploadCalls;
        var deletes = store.DeleteCalls;
        OpaqueStoreObjectMetadata? anchor = null;
        var observations = 0;
        var faults = 0;
        store.ThrowAfterNextUpload = scenario == "upload-reply-lost";
        store.CopyNextUploadedObject = scenario == "multiple-exact";
        store.AfterUpload = (request, call) =>
        {
            if (call != uploads + 1)
                return;
            anchor = store.Objects.First(item => item.Reference.Name == request.Name &&
                item.EncryptedObjectDigest == request.EncryptedObjectDigest);
            if (scenario == "exact-readback-unavailable")
                store.ReadBackFailure = OpaqueStoreFailure.NotFound;
            if (scenario == "metadata-conflict")
            {
                store.MetadataFailure = OpaqueStoreFailure.Conflict;
                faults++;
            }
            if (scenario == "multiple-exact")
                faults++;
        };
        if (scenario == "download-conflict")
        {
            store.DownloadFault = request =>
            {
                if (anchor is null || request.Expected != anchor)
                    return OpaqueStoreFailure.None;
                faults++;
                return OpaqueStoreFailure.Conflict;
            };
        }
        store.ListFault = request =>
        {
            if (anchor is null || request.Name != anchor.Reference.Name)
                return null;
            observations++;
            if (scenario == "exact-readback-unavailable")
                store.ReadBackFailure = OpaqueStoreFailure.None;
            var refusal = scenario switch
            {
                "transient-skew" when observations == 1 =>
                    OpaqueStoreListResult.Fail(OpaqueStoreFailure.Incomplete) with { CountSkew = true },
                "two-transient-skews" or "upload-reply-lost" or "exact-readback-unavailable"
                    when observations <= 2 =>
                    OpaqueStoreListResult.Fail(OpaqueStoreFailure.Incomplete) with { CountSkew = true },
                "persistent-skew" =>
                    OpaqueStoreListResult.Fail(OpaqueStoreFailure.Incomplete) with { CountSkew = true },
                "duplicate" => OpaqueStoreListResult.Fail(OpaqueStoreFailure.Duplicate),
                "duplicate-descriptor-changed" => OpaqueStoreListResult.Fail(OpaqueStoreFailure.Duplicate) with
                {
                    DuplicateReason = OpaqueStoreListDuplicateReason.DescriptorChanged,
                },
                "list-conflict" => OpaqueStoreListResult.Fail(OpaqueStoreFailure.Conflict),
                "incomplete" => OpaqueStoreListResult.Fail(OpaqueStoreFailure.Incomplete),
                _ => null,
            };
            if (refusal is not null)
                faults++;
            return refusal;
        };

        var trace = traceEnabled ? new StateConflictTrace() : null;
        var result = await PublicationRecoveryPersistence.PersistIntentAndAuthorizeAsync(
            context, evaluation, CancellationToken.None, trace);
        using var intent = result.Value;
        Assert.NotNull(anchor);
        Assert.Equal(0, publisher.Transport.Creates);
        Assert.Equal(0, publisher.Transport.Updates);
        if (!result.Succeeded)
        {
            var reason = scenario switch
            {
                "persistent-skew" => StateConflictReason.CensusIncomplete,
                "incomplete" => StateConflictReason.Incomplete,
                _ => StateConflictReason.Conflict,
            };
            Assert.Equal(RetainedStateTransactionCodes.Conflict, result.Code);
            if (trace is not null)
            {
                var substage = scenario switch
                {
                    "duplicate" => StateReconciliationStage.AnchorListDuplicate,
                    "duplicate-descriptor-changed" => StateReconciliationStage.AnchorListDuplicateDescriptorChanged,
                    "list-conflict" => StateReconciliationStage.AnchorListConflict,
                    "metadata-conflict" => StateReconciliationStage.AnchorMetadataConflict,
                    "download-conflict" => StateReconciliationStage.AnchorDownloadConflict,
                    "multiple-exact" => StateReconciliationStage.AnchorMultipleExactMatches,
                    _ => StateReconciliationStage.Unclassified,
                };
                Assert.Equal((StateConflictStage.IntentAnchorReadback, reason, substage), trace.ReadWithSubstage());
            }
            Assert.Equal(uploads + 1, store.UploadCalls);
            Assert.Equal(deletes, store.DeleteCalls);
            var added = store.Objects.Except(before).ToArray();
            Assert.Equal(scenario == "multiple-exact" ? 2 : 1, added.Length);
            Assert.Contains(anchor!, added);
            Assert.Equal(before, store.Objects.Except(added).ToArray());
        }
        Assert.Equal(shouldAuthorize, result.Succeeded);
        Assert.Equal(expectedFaults, faults);
        if (intent is not null)
        {
            // One anchor, one intent and one cleanup marker. Only the intent remains.
            Assert.Equal(uploads + 3, store.UploadCalls);
            Assert.Equal(deletes + 2, store.DeleteCalls);
            Assert.DoesNotContain(anchor!, store.Objects);
            Assert.Single(store.Objects.Except(before));
            Assert.Equal(commentId, intent.StickyWriteAuthorization.PreviousTarget!.CommentId);
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task AnchoredIntentTracePreservesRecoveryAndRevalidation(bool interruptCandidateRead)
    {
        async Task<(string Code, int Uploads, int Deletes)> RunAsync(StateConflictTrace? trace)
        {
            var fixture = await RetainedStateTransactionEndToEndTests.CreateFixtureAsync();
            using var originalSupport = fixture.Support;
            using (var context = fixture.Context)
            {
                var candidate = await PersistSyntheticCandidateAsync(fixture);
                using var prepared = candidate.Prepared;
                var owned = await RestrictedStateService.RenewRetainedStateOwnershipAsync(
                    context, candidate, prior: null, expectedP5Records: [], CancellationToken.None);
                using var ownership = Assert.IsType<RetainedStateOwnership>(owned.Value);
                Assert.True(PublicationRecoveryPersistence.TryCreateIntentWrite(candidate, fixture.Time.UnixSeconds,
                    prepared.Header.LogicalExpiresAtUnixSeconds, out _, out var request));
                var attemptResult = await RestrictedStateService.PrepareRetainedOpaqueWriteAsync(
                    context, ownership, request!, CancellationToken.None);
                using var attempt = Assert.IsType<RetainedStateOpaqueWriteAttempt>(attemptResult.Value);
                var written = await RestrictedStateService.PersistPreparedRetainedOpaqueWriteAsync(
                    context, attempt, CancellationToken.None);
                using var record = Assert.IsType<RetainedStateOpaqueRecord>(written.Value);
            }

            fixture = await RetainedStateTransactionEndToEndTests.RestoreFixtureAsync(fixture);
            using var restoredSupport = fixture.Support;
            using var restored = fixture.Context;
            var publisher = new FakePublisherTransportFactory();
            publisher.Transport.Enqueue();
            using var evaluation = await new PublicationRecoveryService(new StickyCommentPublisher(publisher))
                .ClassifyBeforeProviderAsync(fixture.Launch.Inputs.GitHubToken!, fixture.Invocation,
                    fixture.PublicationScope, restored, CancellationToken.None);
            Assert.Equal(PublicationRecoveryAction.ResumeAnchoredWrite, evaluation.Decision.Action);
            Assert.False(evaluation.Decision.AllowsProvider);
            var uploads = fixture.Store.UploadCalls;
            var deletes = fixture.Store.DeleteCalls;
            if (interruptCandidateRead) fixture.Store.ListComplete = false;

            var resumed = await PublicationRecoveryService.ResumeInterruptedWriteAsync(
                restored, evaluation, CancellationToken.None, trace);
            using var intent = resumed.Value;
            Assert.Equal(!interruptCandidateRead, resumed.Succeeded);
            Assert.Equal(0, publisher.Transport.Creates);
            Assert.Equal(0, publisher.Transport.Updates);
            return (resumed.Code, fixture.Store.UploadCalls - uploads, fixture.Store.DeleteCalls - deletes);
        }

        var trace = new StateConflictTrace();
        var traced = await RunAsync(trace);
        Assert.Equal(await RunAsync(null), traced);
        Assert.Equal(interruptCandidateRead ? StateConflictStage.AnchoredCandidate : StateConflictStage.Unclassified,
            trace.Read().Stage);
        Assert.Equal(interruptCandidateRead ? 0 : 2, traced.Deletes);
    }

    private static async Task<RetainedStatePersistedCandidate> PersistSyntheticCandidateAsync(
        RetainedStateTransactionEndToEndTests.TransactionFixture fixture)
    {
        var run = await RetainedStateTransactionEndToEndTests.CompleteRunAsync(fixture);
        Assert.True(R4PreparedPublication.TryCreate(run.Outcome, fixture.PublicationScope, out var publication));
        var prepared = await SolusTransactionTestSupport.PrepareAsync(fixture.Context, publication!, CancellationToken.None);
        var candidate = Assert.IsType<RetainedStatePreparedCandidate>(prepared.Value);
        try
        {
            var persisted = await RestrictedStateService.PersistRetainedCandidateAsync(fixture.Context, candidate, CancellationToken.None);
            return Assert.IsType<RetainedStatePersistedCandidate>(persisted.Value);
        }
        catch
        {
            candidate.Dispose();
            throw;
        }
    }

    [Theory]
    [InlineData((int)StateConflictStage.PublicationOwnership, RetainedStateTransactionCodes.Conflict, (int)StateConflictReason.Conflict)]
    [InlineData((int)StateConflictStage.CandidatePersistence, RetainedStateTransactionCodes.RetentionFailed, (int)StateConflictReason.RetentionFailed)]
    [InlineData((int)StateConflictStage.AcceptancePersistence, RetainedStateTransactionCodes.CleanupDebt, (int)StateConflictReason.CleanupFailed)]
    public void LateStateTraceKeepsTheFirstTypedTransactionRefusal(
        int stage, string transactionCode, int reason)
    {
        var trace = new StateConflictTrace();
        trace.RecordCode((StateConflictStage)stage, transactionCode);
        trace.Record(StateConflictStage.RecoveryDecision, StateConflictReason.Conflict);
        Assert.Equal(((StateConflictStage)stage, (StateConflictReason)reason), trace.Read());
    }

    [Fact]
    public void ReceiptCancellationOnlyUsesAnObservedHostDeadline()
    {
        var trace = new StateConflictTrace();
        trace.NoteReconciliation(StateReconciliationDetail.ReceiptObservation, StateReconciliationTerminal.Conflict);
        trace.AttributeReconciliationCancellation(StateReconciliationTerminal.HostDeadline);
        trace.RecordReconciliation(StateReconciliationStage.AcceptanceReceipt);
        Assert.Equal(StateReconciliationTerminal.Conflict, trace.ReadReconciliation().Terminal);

        var cancelled = new StateConflictTrace();
        cancelled.NoteReconciliation(StateReconciliationDetail.ReceiptObservation, StateReconciliationTerminal.Cancelled);
        cancelled.AttributeReconciliationCancellation(null);
        cancelled.AttributeReconciliationCancellation(StateReconciliationTerminal.FinalizationDeadline);
        cancelled.RecordReconciliation(StateReconciliationStage.AcceptanceReceipt);
        Assert.Equal(StateReconciliationTerminal.FinalizationDeadline, cancelled.ReadReconciliation().Terminal);
    }

    [Fact]
    public void SelectionCodesAreMappedWithoutPassingThroughText()
    {
        var incompatible = new StateConflictTrace();
        incompatible.RecordCode(StateConflictStage.StateSelection, AcceptedStateCodes.IncompatibleCurrent);
        Assert.Equal((StateConflictStage.StateSelection, StateConflictReason.Incompatible), incompatible.Read());
        var unknown = new StateConflictTrace();
        unknown.RecordCode(StateConflictStage.RestoredSelection, "unexpected private details");
        Assert.Equal((StateConflictStage.RestoredSelection, StateConflictReason.Unknown), unknown.Read());
    }
}
