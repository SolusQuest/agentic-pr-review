using System.Text;
using AgenticPrReview.Runtime.ActionHost.Contracts;
using AgenticPrReview.Runtime.ActionHost.Serialization;
using AgenticPrReview.Runtime.Host.State;
using AgenticPrReview.Runtime.Host.State.OpaqueStore;
using AgenticPrReview.Runtime.Host.State.Transactions;

namespace AgenticPrReview.Runtime.Tests.Host.Action.Contracts;

public sealed class ActionHostStateDiagnosticProjectionTests
{
    [Fact]
    public void StateConflictIncludesOnlyTheFirstTypedStopInItsSummary()
    {
        var trace = new StateConflictTrace();
        var completion = CreateFailure(ActionHostStatus.StateConflict);
        trace.RecordCode(StateConflictStage.IntentAuthorization, "UNAPPROVED::error::private-canary");
        trace.Record(StateConflictStage.RecoveryInventory, StateConflictReason.Conflict);
        Assert.True(ActionHostJsonCodec.TryWriteCompletion(completion, out var plainBytes));
        Assert.True(ActionHostJsonCodec.TryWriteCompletion(completion, out var diagnosedBytes, trace));
        var plain = FinalProjectionAssertions.Read(plainBytes);
        var diagnosed = FinalProjectionAssertions.Read(diagnosedBytes);
        Assert.Equal(plain.Outputs, diagnosed.Outputs);
        Assert.Equal(plain.ProcessExitCode, diagnosed.ProcessExitCode);
        Assert.Equal(plain.Summary + "State diagnostic: stage=IntentAuthorization;reason=Unknown\n", diagnosed.Summary);
        Assert.DoesNotContain("private-canary", Encoding.UTF8.GetString(diagnosedBytes), StringComparison.Ordinal);
    }

    [Theory]
    [InlineData((int)StateConflictStage.PublicationResult, (int)StateReconciliationStage.PublicationResultPersist, "PublicationResultPersist")]
    [InlineData((int)StateConflictStage.PublicationResult, (int)StateReconciliationStage.Unclassified, null)]
    [InlineData((int)StateConflictStage.PublicationResult, (int)StateReconciliationStage.AcceptanceExactHead, null)]
    [InlineData((int)StateConflictStage.PublicationResult, (int)StateReconciliationStage.AnchorListDuplicate, null)]
    [InlineData((int)StateConflictStage.IntentAnchorReadback, (int)StateReconciliationStage.PublicationResultPersist, null)]
    [InlineData((int)StateConflictStage.IntentAnchorReadback, (int)StateReconciliationStage.AnchorListDuplicate, "AnchorListDuplicate")]
    [InlineData((int)StateConflictStage.IntentAnchorReadback, (int)StateReconciliationStage.AnchorListDuplicateDescriptorMissing, "AnchorListDuplicateDescriptorMissing")]
    [InlineData((int)StateConflictStage.IntentAnchorReadback, (int)StateReconciliationStage.AnchorListDuplicateDescriptorChanged, "AnchorListDuplicateDescriptorChanged")]
    [InlineData((int)StateConflictStage.IntentAnchorReadback, (int)StateReconciliationStage.AnchorListDuplicateRepeatedAfterRefresh, "AnchorListDuplicateRepeatedAfterRefresh")]
    [InlineData((int)StateConflictStage.IntentAnchorReadback, (int)StateReconciliationStage.AnchorDownloadConflict, "AnchorDownloadConflict")]
    [InlineData((int)StateConflictStage.IntentAnchorReadback, (int)StateReconciliationStage.AnchorInventoryOverflow, "AnchorInventoryOverflow")]
    [InlineData((int)StateConflictStage.IntentPersistence, (int)StateReconciliationStage.IntentRecordPreDispatchConflict, "IntentRecordPreDispatchConflict")]
    [InlineData((int)StateConflictStage.IntentPersistence, (int)StateReconciliationStage.IntentRecordListDuplicateRepeatedAfterRefresh, "IntentRecordListDuplicateRepeatedAfterRefresh")]
    [InlineData((int)StateConflictStage.IntentPersistence, (int)StateReconciliationStage.AnchorListDuplicate, null)]
    [InlineData((int)StateConflictStage.IntentAnchorReadback, (int)StateReconciliationStage.IntentRecordListDuplicateRepeatedAfterRefresh, null)]
    public void StateConflictAppendsOnlyAnApprovedSubstage(int stage, int substage, string? label)
    {
        var trace = new StateConflictTrace();
        trace.Record((StateConflictStage)stage, StateConflictReason.Conflict, (StateReconciliationStage)substage);
        trace.Record(StateConflictStage.PublicationResult, StateConflictReason.Conflict,
            StateReconciliationStage.PublicationResultCleanup);
        var completion = CreateFailure(ActionHostStatus.StateConflict);
        Assert.True(ActionHostJsonCodec.TryWriteCompletion(completion, out var plainBytes));
        Assert.True(ActionHostJsonCodec.TryWriteCompletion(completion, out var diagnosedBytes, trace));
        var plain = FinalProjectionAssertions.Read(plainBytes);
        var diagnosed = FinalProjectionAssertions.Read(diagnosedBytes);
        Assert.Equal(plain.Outputs, diagnosed.Outputs);
        var stateLine = $"State diagnostic: stage={(StateConflictStage)stage};reason=Conflict\n";
        Assert.Equal(plain.Summary + stateLine +
            (label is null ? "" : $"State diagnostic substage: {label}\n"), diagnosed.Summary);
    }

    [Theory]
    [InlineData((int)StateReconciliationStage.UploadNotCommitted, "CleanupMarkerUploadNotCommitted")]
    [InlineData((int)StateReconciliationStage.AnchorListDuplicate, "CleanupMarkerListDuplicate")]
    [InlineData((int)StateReconciliationStage.AnchorListDuplicateDescriptorMissing, "CleanupMarkerListDuplicateDescriptorMissing")]
    [InlineData((int)StateReconciliationStage.AnchorListDuplicateDescriptorChanged, "CleanupMarkerListDuplicateDescriptorChanged")]
    [InlineData((int)StateReconciliationStage.AnchorListDuplicateRepeatedAfterRefresh, "CleanupMarkerListDuplicateRepeatedAfterRefresh")]
    [InlineData((int)StateReconciliationStage.AnchorListConflict, "CleanupMarkerListConflict")]
    [InlineData((int)StateReconciliationStage.AnchorMetadataConflict, "CleanupMarkerMetadataConflict")]
    [InlineData((int)StateReconciliationStage.AnchorDownloadConflict, "CleanupMarkerDownloadConflict")]
    [InlineData((int)StateReconciliationStage.AnchorInventoryOverflow, "CleanupMarkerInventoryOverflow")]
    [InlineData((int)StateReconciliationStage.AnchorMultipleExactMatches, "CleanupMarkerMultipleExactMatches")]
    [InlineData((int)StateReconciliationStage.AcceptanceExactHead, null)]
    public void CleanupMarkerConflictKeepsOriginalDiagnosticAndProjectsOnlyTheObservedSubstage(int substage, string? label)
    {
        var trace = new StateConflictTrace();
        trace.RecordReadback(StateConflictStage.IntentCleanupPersistence, RetainedStateTransactionCodes.Conflict,
            substage == (int)StateReconciliationStage.UploadNotCommitted
                ? StateReconciliationTerminal.NotCommitted : StateReconciliationTerminal.Conflict,
            (StateReconciliationStage)substage);
        var completion = CreateFailure(ActionHostStatus.StateConflict);
        Assert.True(ActionHostJsonCodec.TryWriteCompletion(completion, out var plainBytes));
        Assert.True(ActionHostJsonCodec.TryWriteCompletion(completion, out var bytes, trace));
        var plain = FinalProjectionAssertions.Read(plainBytes);
        var diagnosed = FinalProjectionAssertions.Read(bytes);
        Assert.Equal(plain.Outputs, diagnosed.Outputs);
        Assert.Equal(plain.ProcessExitCode, diagnosed.ProcessExitCode);
        Assert.Equal(plain.Summary + "State diagnostic: stage=IntentCleanupPersistence;reason=Conflict\n" +
            (label is null ? "" : $"State diagnostic substage: {label}\n"), diagnosed.Summary);
    }

    [Fact]
    public void CleanupMarkerPersistentCountSkewUsesTheExistingCensusReason()
    {
        var trace = new StateConflictTrace();
        trace.RecordReadback(StateConflictStage.IntentCleanupPersistence, RetainedStateTransactionCodes.Conflict,
            StateReconciliationTerminal.CensusUnstable, StateReconciliationStage.AnchorListDuplicate);
        Assert.True(ActionHostJsonCodec.TryWriteCompletion(CreateFailure(ActionHostStatus.StateConflict), out var bytes, trace));
        var summary = FinalProjectionAssertions.Read(bytes).Summary;
        Assert.EndsWith("State diagnostic: stage=IntentCleanupPersistence;reason=CensusIncomplete\n", summary, StringComparison.Ordinal);
        Assert.DoesNotContain("State diagnostic substage:", summary, StringComparison.Ordinal);
    }

    [Fact]
    public void AmbiguousStateUsesOnlyTheMatchingReconciliationStage()
    {
        var trace = new StateConflictTrace();
        trace.Record(StateConflictStage.IntentCandidate, StateConflictReason.Invalid);
        trace.NoteReconciliation(StateReconciliationDetail.ExactHeadUnavailable);
        trace.RecordReconciliation(StateReconciliationStage.AcceptanceExactHead);
        Assert.True(ActionHostJsonCodec.TryWriteCompletion(CreateFailure(ActionHostStatus.OutcomeAmbiguous), out var bytes, trace));
        var summary = FinalProjectionAssertions.Read(bytes).Summary;
        Assert.EndsWith("Reconciliation diagnostic: stage=AcceptanceExactHead;detail=ExactHeadUnavailable;terminal=Unknown\n", summary, StringComparison.Ordinal);
        Assert.DoesNotContain("State diagnostic:", summary, StringComparison.Ordinal);
        Assert.DoesNotContain("IntentCandidate", summary, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData((int)StateReconciliationStage.RecoveryCleanup, (int)StateReadOperation.List, (int)OpaqueStoreReadFailureDetail.Http502, "List", "Http502")]
    [InlineData((int)StateReconciliationStage.PublicationResultCleanup, (int)StateReadOperation.Metadata, (int)OpaqueStoreReadFailureDetail.RequestBudget, "Metadata", "RequestBudget")]
    [InlineData((int)StateReconciliationStage.AcceptanceEvidence, (int)StateReadOperation.Download, (int)OpaqueStoreReadFailureDetail.RatePrimary, "Download", "RatePrimary")]
    [InlineData((int)StateReconciliationStage.AcceptanceEvidence, (int)StateReadOperation.Download, (int)OpaqueStoreReadFailureDetail.None, "Download", "Io")]
    [InlineData((int)StateReconciliationStage.AcceptancePrepare, (int)StateReadOperation.List, (int)OpaqueStoreReadFailureDetail.Http502, null, null)]
    [InlineData((int)StateReconciliationStage.RecoveryCleanup, (int)StateReadOperation.List, 999, null, null)]
    public void ScopedStateReadIsFrozenWithTheFirstReconciliationStage(
        int stage, int operation, int detail, string? expectedOperation, string? expectedCause)
    {
        var trace = new StateConflictTrace();
        trace.NoteReconciliation(StateReconciliationDetail.CleanupAuthorizationList, StateReconciliationTerminal.Unavailable);
        trace.NoteStateReadFailure((StateReadOperation)operation, OpaqueStoreFailure.Io, (OpaqueStoreReadFailureDetail)detail);
        trace.RecordReconciliation((StateReconciliationStage)stage);
        trace.BeginReconciliationStep();
        trace.NoteStateReadFailure(StateReadOperation.Metadata, OpaqueStoreFailure.NotFound);
        trace.RecordReconciliation(StateReconciliationStage.RecoveryCleanup);

        Assert.True(ActionHostJsonCodec.TryWriteCompletion(CreateFailure(ActionHostStatus.OutcomeAmbiguous), out var bytes, trace));
        var summary = FinalProjectionAssertions.Read(bytes).Summary;
        var originalLine = $"Reconciliation diagnostic: stage={(StateReconciliationStage)stage};detail=CleanupAuthorizationList;terminal=Unavailable\n";
        var expected = expectedOperation is null ? originalLine :
            originalLine + $"State read diagnostic: operation={expectedOperation};cause={expectedCause}\n";
        Assert.EndsWith(expected, summary, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData((int)StateConflictStage.PublicationResult, (int)StateReconciliationStage.PublicationResultCleanup,
        (int)OpaqueStoreReadFailureDetail.None, "Incomplete")]
    [InlineData((int)StateConflictStage.RecoveryCleanup, (int)StateReconciliationStage.Unclassified,
        (int)OpaqueStoreReadFailureDetail.CensusUnstable, "CensusUnstable")]
    public void CleanupStateConflictRetainsItsOuterStageAndReadCause(
        int stage, int substage, int readDetail, string expectedCause)
    {
        var trace = new StateConflictTrace();
        trace.NoteStateReadFailure(StateReadOperation.List, OpaqueStoreFailure.Incomplete,
            (OpaqueStoreReadFailureDetail)readDetail);
        trace.Record((StateConflictStage)stage, StateConflictReason.Conflict, (StateReconciliationStage)substage);
        Assert.True(ActionHostJsonCodec.TryWriteCompletion(CreateFailure(ActionHostStatus.StateConflict), out var bytes, trace));
        var summary = FinalProjectionAssertions.Read(bytes).Summary;
        var projectedSubstage = substage == (int)StateReconciliationStage.Unclassified
            ? "" : $"State diagnostic substage: {(StateReconciliationStage)substage}\n";
        Assert.EndsWith($"State diagnostic: stage={(StateConflictStage)stage};reason=Conflict\n" +
            projectedSubstage +
            $"State read diagnostic: operation=List;cause={expectedCause}\n", summary, StringComparison.Ordinal);
    }

    [Fact]
    public void RestoredClaimReportsOnlyItsOwnPersistedTerminal()
    {
        var trace = new StateConflictTrace();
        trace.NoteReconciliation(StateReconciliationDetail.LocatorSelection, StateReconciliationTerminal.Unavailable);
        trace.BeginReconciliationStep();
        trace.NoteRestoredClaimTerminal(StateReconciliationTerminal.CensusUnstable);
        trace.RecordReconciliation(StateReconciliationStage.RestoredClaim);

        Assert.True(ActionHostJsonCodec.TryWriteCompletion(CreateFailure(ActionHostStatus.OutcomeAmbiguous), out var bytes, trace));
        var summary = FinalProjectionAssertions.Read(bytes).Summary;
        Assert.EndsWith("Reconciliation diagnostic: stage=RestoredClaim;detail=RestoredClaimPersistence;terminal=CensusUnstable\n",
            summary, StringComparison.Ordinal);
    }

    [Fact]
    public void StateTraceDoesNotChangeUnrelatedCompletions()
    {
        var completion = CreateFailure(ActionHostStatus.ProviderFailed);
        var trace = new StateConflictTrace();
        trace.Record(StateConflictStage.CandidatePreparation, StateConflictReason.Conflict);
        Assert.True(ActionHostJsonCodec.TryWriteCompletion(completion, out var original));
        Assert.True(ActionHostJsonCodec.TryWriteCompletion(completion, out var withTrace, trace));
        Assert.Equal(original, withTrace);
    }

    private static ActionHostCompletion CreateFailure(ActionHostStatus status)
    {
        var disposition = status == ActionHostStatus.StateConflict
            ? ActionHostStateDisposition.Conflict
            : ActionHostStateDisposition.NotCommitted;
        Assert.True(ActionHostStepSummary.TryCreate(null, null, null, disposition, out var summary));
        Assert.True(ActionHostStatusRules.TryClassify(status, out _, out _, out var code));
        Assert.NotNull(code);
        Assert.True(ActionHostAnnotation.TryCreate(code.GetValueOrDefault(), out var annotation));
        Assert.True(ActionHostCompletion.TryCreate("r4-h1", status, summary, [annotation!], out var completion));
        return completion!;
    }
}
