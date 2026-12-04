using AgenticPrReview.Runtime.Host.State.Lineage;
using AgenticPrReview.Runtime.Host.State.Locator;
using AgenticPrReview.Runtime.Host.State.OpaqueStore;
using AgenticPrReview.Runtime.Host.State.Restore;
using AgenticPrReview.Runtime.Host.State.Transactions;

namespace AgenticPrReview.Runtime.Host.State;

internal enum StateConflictStage
{
    Locator,
    LineageInventory,
    LineageRecovery,
    LineageReset,
    LineageInitialize,
    StateSelection,
    RecoveryInventory,
    RecoveryObservation,
    StickyReadback,
    RecoveryDecision,
    RecoveryConvergence,
    RecoveryCleanup,
    RecoveryCommit,
    RecoveryIntent,
    RecoveryRetry,
    RecoveryAcceptance,
    ReviewSelection,
    RestoredSelection,
    RestoredClaim,
    ContextImport,
    ContextCapture,
    CandidatePreparation,
    CandidatePersistence,
    PublicationOwnership,
    PublicationResult,
    AcceptanceRecovery,
    AcceptancePredecessor,
    AcceptanceEvidence,
    AcceptancePersistence,
    IntentAdmission,
    IntentCandidate,
    IntentOwnership,
    IntentDocument,
    IntentAnchor,
    IntentAnchorUpload,
    IntentAnchorReadback,
    IntentPersistence,
    IntentInventory,
    IntentReadback,
    IntentAuthorization,
    AnchoredAdmission,
    AnchoredCandidate,
    AnchoredSelection,
    AnchoredPersistence,
    IntentCleanupAuthority,
    IntentCleanupCoverage,
    IntentCleanupInventory,
    IntentCleanupDocument,
    IntentCleanupPersistence,
    IntentCleanupReadback,
    IntentCleanupTargetDelete,
    IntentCleanupTargetUnconfirmed,
    IntentCleanupFinalReadback,
    IntentCleanupRecordDelete,
    IntentCleanupRecordUnconfirmed,
    Unclassified,
}

internal enum StateConflictReason
{
    Conflict,
    Incomplete,
    AuthenticationFailed,
    KeyUnavailable,
    RetentionFailed,
    CleanupFailed,
    ScopeMismatch,
    AncestryFailed,
    Incompatible,
    NonCurrent,
    Overflow,
    Stale,
    Invalid,
    Absent,
    Unavailable,
    Denied,
    OutcomeUnknown,
    Cancelled,
    CensusIncomplete,
    StillListed,
    Unknown,
}

internal enum StateReconciliationStage
{
    Unclassified,
    StickyReadback,
    PublicationResultCandidate,
    PublicationResultOwnership,
    PublicationResultPrepare,
    PublicationResultPersist,
    PublicationResultCleanup,
    RecoveryCleanup,
    RecoveryIntent,
    AcceptanceCandidate,
    AcceptanceOwnership,
    AcceptancePrepare,
    AcceptanceRecoveryPrepare,
    AcceptanceRecoveryPersist,
    AcceptanceRecoveryBind,
    AcceptancePredecessor,
    AcceptanceFinalOwnership,
    AcceptanceExactHead,
    AcceptanceEvidence,
    AcceptanceReceipt,
    OwnedCancellation,
    OwnedException,
    AnchorListDuplicate,
    AnchorListDuplicateDescriptorMissing,
    AnchorListDuplicateDescriptorChanged,
    AnchorListDuplicateRepeatedAfterRefresh,
    AnchorListConflict,
    AnchorMetadataConflict,
    AnchorDownloadConflict,
    AnchorInventoryOverflow,
    AnchorMultipleExactMatches,
    UploadNotCommitted,
    CleanupMarkerUploadNotCommitted,
    CleanupMarkerListDuplicate,
    CleanupMarkerListDuplicateDescriptorMissing,
    CleanupMarkerListDuplicateDescriptorChanged,
    CleanupMarkerListDuplicateRepeatedAfterRefresh,
    CleanupMarkerListConflict,
    CleanupMarkerMetadataConflict,
    CleanupMarkerDownloadConflict,
    CleanupMarkerInventoryOverflow,
    CleanupMarkerMultipleExactMatches,
    IntentRecordPreDispatchConflict,
    IntentRecordUploadNotCommitted,
    IntentRecordListDuplicate,
    IntentRecordListDuplicateDescriptorMissing,
    IntentRecordListDuplicateDescriptorChanged,
    IntentRecordListDuplicateRepeatedAfterRefresh,
    IntentRecordListConflict,
    IntentRecordMetadataConflict,
    IntentRecordDownloadConflict,
    IntentRecordInventoryOverflow,
    IntentRecordMultipleExactMatches,
    StateSetup,
    RestoredSelection,
    RestoredClaim,
}

internal enum StateReconciliationDetail
{
    NoDetail,
    StickyCancelled,
    StickyDeadline,
    StickyDenied,
    StickyIncomplete,
    LocatorCoverage,
    LocatorSelection,
    LocatorFinalReadback,
    LineageRefresh,
    ReceiptObservation,
    CleanupInventory,
    CleanupMarkerPersistence,
    CleanupMarkerReadback,
    CleanupTargetDelete,
    CleanupFinalReadback,
    CleanupMarkerDelete,
    ExactHeadUnavailable,
    ExactHeadCancelled,
    ExactHeadInvalid,
    ExactHeadDenied,
    ExactHeadRateLimited,
    ExactHeadDeadline,
    ExactHeadTransport,
    CleanupAuthorizationInventory,
    CleanupAuthorizationList,
    CleanupAuthorizationMetadata,
    CleanupAuthorizationDownload,
    CleanupAuthorizationAuthentication,
    CleanupAuthorizationLineage,
    RestoredClaimPersistence,
}

internal enum StateReadOperation
{
    List,
    Metadata,
    Download,
}

internal readonly record struct StateReadFailure(
    StateReadOperation Operation,
    OpaqueStoreFailure Failure,
    OpaqueStoreReadFailureDetail Detail);

// Invocation-scoped observer that retains only typed state outcomes.
internal sealed class StateConflictTrace : IStateReconciliationDiagnosticSink
{
    private readonly object gate = new();
    private (StateConflictStage Stage, StateConflictReason Reason, StateReconciliationStage Substage)? first;
    private (StateReconciliationStage Stage, StateReconciliationDetail Detail, StateReconciliationTerminal? Terminal)? reconciliation;
    private StateReadFailure? stateReadFailure;
    private StateReadFailure? firstConflictReadFailure;
    private StateReadFailure? firstReconciliationReadFailure;
    private StateReconciliationDetail detail;
    private StateReconciliationTerminal? terminal;

    internal StateConflictTrace(bool observeCleanupAuthorizationReads = false) =>
        ObserveCleanupAuthorizationReads = observeCleanupAuthorizationReads;

    internal bool ObserveCleanupAuthorizationReads { get; }

    internal void NoteCleanupAuthorizationLineageFailure(StateReconciliationDetail step, string code) =>
        NoteReconciliation(step, code switch
        {
            LineageCodes.AuthenticationFailed => StateReconciliationTerminal.AuthenticationFailed,
            LineageCodes.KeyUnavailable => StateReconciliationTerminal.KeyUnavailable,
            LineageCodes.RetentionFailed => StateReconciliationTerminal.RetentionFailed,
            LineageCodes.Conflict => StateReconciliationTerminal.Conflict,
            LineageCodes.CleanupFailed => StateReconciliationTerminal.CleanupFailed,
            LineageCodes.Invalid => StateReconciliationTerminal.Invalid,
            LineageCodes.Unavailable => StateReconciliationTerminal.Unavailable,
            _ => null,
        });

    internal void BeginReconciliationStep()
    {
        lock (gate)
        {
            detail = StateReconciliationDetail.NoDetail;
            terminal = null;
            stateReadFailure = null;
        }
    }

    internal void BeginStateRead()
    {
        lock (gate) stateReadFailure = null;
    }

    internal void NoteStateReadFailure(
        StateReadOperation operation,
        OpaqueStoreFailure failure,
        OpaqueStoreReadFailureDetail readDetail = OpaqueStoreReadFailureDetail.None)
    {
        lock (gate) stateReadFailure = new(operation, failure, readDetail);
    }

    internal StateReadFailure? ReadStateFailure(bool reconciling)
    {
        lock (gate) return reconciling ? firstReconciliationReadFailure : firstConflictReadFailure;
    }

    internal void NoteReconciliation(StateReconciliationDetail value, StateReconciliationTerminal? outcome = null)
    {
        lock (gate)
        {
            detail = value;
            terminal = outcome;
        }
    }

    internal void NoteRestoredClaimTerminal(StateReconciliationTerminal? outcome) =>
        NoteReconciliation(StateReconciliationDetail.RestoredClaimPersistence, outcome);

    void IStateReconciliationDiagnosticSink.Write(StateReconciliationDiagnostic diagnostic)
        => NoteReconciliationTerminal(diagnostic.Terminal);

    internal void NoteReconciliationTerminal(StateReconciliationTerminal? outcome)
    {
        lock (gate)
            if (detail != StateReconciliationDetail.NoDetail && outcome is not null)
                terminal = outcome;
    }

    internal void AttributeReconciliationCancellation(StateReconciliationTerminal? deadline)
    {
        lock (gate)
            if (terminal == StateReconciliationTerminal.Cancelled &&
                deadline is StateReconciliationTerminal.FinalizationDeadline or StateReconciliationTerminal.HostDeadline)
                terminal = deadline;
    }

    internal void RecordReconciliation(StateReconciliationStage stage)
    {
        lock (gate)
        {
            if (reconciliation is not null) return;
            reconciliation = (stage, detail, terminal);
            firstReconciliationReadFailure = stateReadFailure;
        }
    }

    internal (StateReconciliationStage Stage, StateReconciliationDetail Detail, StateReconciliationTerminal? Terminal) ReadReconciliation()
    {
        lock (gate) return reconciliation ?? (StateReconciliationStage.Unclassified, StateReconciliationDetail.NoDetail, null);
    }

    internal void Record(StateConflictStage stage, StateConflictReason reason,
        StateReconciliationStage substage = StateReconciliationStage.Unclassified)
    {
        lock (gate)
        {
            if (first is not null) return;
            first = (stage, reason, substage);
            firstConflictReadFailure = stateReadFailure;
        }
    }

    internal (StateConflictStage Stage, StateConflictReason Reason) Read()
    {
        var (stage, reason, _) = ReadWithSubstage();
        return (stage, reason);
    }

    internal (StateConflictStage Stage, StateConflictReason Reason, StateReconciliationStage Substage) ReadWithSubstage()
    {
        lock (gate) return first ??
            (StateConflictStage.Unclassified, StateConflictReason.Unknown, StateReconciliationStage.Unclassified);
    }

    internal void RecordCode(StateConflictStage stage, string code,
        StateReconciliationStage substage = StateReconciliationStage.Unclassified) => Record(stage, code switch
    {
        LocatorCodes.Conflict or LineageCodes.Conflict or AcceptedStateCodes.Conflict or
            RetainedStateTransactionCodes.Conflict => StateConflictReason.Conflict,
        LocatorCodes.AuthenticationFailed or LineageCodes.AuthenticationFailed or
            AcceptedStateCodes.AuthenticationFailed => StateConflictReason.AuthenticationFailed,
        LocatorCodes.KeyUnavailable or LineageCodes.KeyUnavailable or AcceptedStateCodes.KeyUnavailable or
            RetainedStateTransactionCodes.KeyUnavailable => StateConflictReason.KeyUnavailable,
        LocatorCodes.CleanupFailed or LineageCodes.CleanupFailed or
            RetainedStateTransactionCodes.CleanupDebt => StateConflictReason.CleanupFailed,
        LineageCodes.RetentionFailed or RetainedStateTransactionCodes.RetentionFailed => StateConflictReason.RetentionFailed,
        AcceptedStateCodes.ScopeMismatch => StateConflictReason.ScopeMismatch,
        AcceptedStateCodes.AncestryFailed => StateConflictReason.AncestryFailed,
        AcceptedStateCodes.IncompatibleCurrent => StateConflictReason.Incompatible,
        AcceptedStateCodes.NonCurrent => StateConflictReason.NonCurrent,
        AcceptedStateCodes.Overflow => StateConflictReason.Overflow,
        RetainedStateTransactionCodes.OutcomeUnknown => StateConflictReason.OutcomeUnknown,
        RetainedStateTransactionCodes.Cancelled => StateConflictReason.Cancelled,
        RetainedStateTransactionCodes.Stale => StateConflictReason.Stale,
        LocatorCodes.Invalid or LineageCodes.Invalid or RetainedStateTransactionCodes.Invalid => StateConflictReason.Invalid,
        AcceptedStateCodes.Absent => StateConflictReason.Absent,
        LocatorCodes.Unavailable or LineageCodes.Unavailable => StateConflictReason.Unavailable,
        LocatorCodes.AccessDenied or LineageCodes.AccessDenied or AcceptedStateCodes.AccessDenied or
            RetainedStateTransactionCodes.AccessDenied => StateConflictReason.Denied,
        _ => StateConflictReason.Unknown,
    }, substage);

    internal void RecordLineage(StateConflictStage stage, LineageReadOnlyObservationResult result) =>
        RecordReadback(stage, result.Code, result.DiagnosticTerminal);

    internal void RecordReadback(StateConflictStage stage, string code, StateReconciliationTerminal? terminal,
        StateReconciliationStage substage = StateReconciliationStage.Unclassified)
    {
        if (terminal == StateReconciliationTerminal.CensusUnstable)
            Record(stage, StateConflictReason.CensusIncomplete);
        else if (terminal == StateReconciliationTerminal.Incomplete)
            Record(stage, StateConflictReason.Incomplete);
        else
            RecordCode(stage, code, stage switch
            {
                StateConflictStage.IntentCleanupPersistence => CleanupMarkerSubstage(substage),
                StateConflictStage.IntentPersistence => IntentRecordSubstage(substage),
                _ => substage,
            });
    }

    private static StateReconciliationStage IntentRecordSubstage(StateReconciliationStage substage) => substage switch
    {
        StateReconciliationStage.IntentRecordPreDispatchConflict => substage,
        StateReconciliationStage.UploadNotCommitted => StateReconciliationStage.IntentRecordUploadNotCommitted,
        StateReconciliationStage.AnchorListDuplicate => StateReconciliationStage.IntentRecordListDuplicate,
        StateReconciliationStage.AnchorListDuplicateDescriptorMissing => StateReconciliationStage.IntentRecordListDuplicateDescriptorMissing,
        StateReconciliationStage.AnchorListDuplicateDescriptorChanged => StateReconciliationStage.IntentRecordListDuplicateDescriptorChanged,
        StateReconciliationStage.AnchorListDuplicateRepeatedAfterRefresh => StateReconciliationStage.IntentRecordListDuplicateRepeatedAfterRefresh,
        StateReconciliationStage.AnchorListConflict => StateReconciliationStage.IntentRecordListConflict,
        StateReconciliationStage.AnchorMetadataConflict => StateReconciliationStage.IntentRecordMetadataConflict,
        StateReconciliationStage.AnchorDownloadConflict => StateReconciliationStage.IntentRecordDownloadConflict,
        StateReconciliationStage.AnchorInventoryOverflow => StateReconciliationStage.IntentRecordInventoryOverflow,
        StateReconciliationStage.AnchorMultipleExactMatches => StateReconciliationStage.IntentRecordMultipleExactMatches,
        _ => StateReconciliationStage.Unclassified,
    };

    private static StateReconciliationStage CleanupMarkerSubstage(StateReconciliationStage substage) => substage switch
    {
        StateReconciliationStage.UploadNotCommitted => StateReconciliationStage.CleanupMarkerUploadNotCommitted,
        StateReconciliationStage.AnchorListDuplicate => StateReconciliationStage.CleanupMarkerListDuplicate,
        StateReconciliationStage.AnchorListDuplicateDescriptorMissing => StateReconciliationStage.CleanupMarkerListDuplicateDescriptorMissing,
        StateReconciliationStage.AnchorListDuplicateDescriptorChanged => StateReconciliationStage.CleanupMarkerListDuplicateDescriptorChanged,
        StateReconciliationStage.AnchorListDuplicateRepeatedAfterRefresh => StateReconciliationStage.CleanupMarkerListDuplicateRepeatedAfterRefresh,
        StateReconciliationStage.AnchorListConflict => StateReconciliationStage.CleanupMarkerListConflict,
        StateReconciliationStage.AnchorMetadataConflict => StateReconciliationStage.CleanupMarkerMetadataConflict,
        StateReconciliationStage.AnchorDownloadConflict => StateReconciliationStage.CleanupMarkerDownloadConflict,
        StateReconciliationStage.AnchorInventoryOverflow => StateReconciliationStage.CleanupMarkerInventoryOverflow,
        StateReconciliationStage.AnchorMultipleExactMatches => StateReconciliationStage.CleanupMarkerMultipleExactMatches,
        _ => StateReconciliationStage.Unclassified,
    };
}
