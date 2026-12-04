using System.Globalization;
using System.Text;
using AgenticPrReview.Runtime.ActionHost.Contracts;
using AgenticPrReview.Runtime.Host.State;
using AgenticPrReview.Runtime.Host.State.OpaqueStore;

namespace AgenticPrReview.Runtime.ActionHost.Serialization;

internal static partial class ActionHostJsonCodec
{
    internal const string ResultProtocol = "apr.cli.result.cr2";

    private static ActionHostCompletionDocument ProjectCompletion(ActionHostCompletion completion,
        StateConflictTrace? stateConflictTrace)
    {
        var accounting = completion.Accounting;
        var outputs = new ActionHostOutputDocument(
            StatusString(completion.Status), TerminationString(completion.TerminationReason),
            Decimal(accounting.ModelCalls), Decimal(accounting.ProviderAttempts),
            Decimal(accounting.ProviderRetries), Decimal(accounting.ProviderFailedAttempts),
            Decimal(accounting.UnknownUsageAttempts), Decimal(accounting.UnknownCachePartitionAttempts),
            CompletenessString(accounting.AttemptCompleteness), CompletenessString(accounting.UsageCompleteness),
            Decimal(accounting.InputTokens), Decimal(accounting.CacheHitTokens),
            Decimal(accounting.CacheMissTokens), Decimal(accounting.OutputTokens));
        return new ActionHostCompletionDocument(ResultProtocol, completion.BuildDiscriminator,
            completion.ProcessExitCode, outputs, ProjectSummary(completion, outputs, stateConflictTrace),
            completion.Annotations.Select(annotation => new ActionHostAnnotationDocument(
                AnnotationCodeString(annotation.Code), AnnotationSeverityString(annotation.Severity),
                annotation.Message)).ToArray());
    }

    private static string ProjectSummary(ActionHostCompletion completion, ActionHostOutputDocument output,
        StateConflictTrace? stateConflictTrace)
    {
        static string Known(string? value) => value ?? "Not available";
        var summary = string.Join("\n", new[] {
            "Agentic PR Review", "",
            "Status: " + output.Status,
            "Reviewed SHA: " + Known(completion.Summary.ReviewedSha),
            "Publication URL: " + Known(completion.Summary.PublicationUrl),
            "Finding count: " + Known(completion.Summary.FindingCount?.ToString(CultureInfo.InvariantCulture)),
            "State disposition: " + StateDispositionString(completion.Summary.StateDisposition),
            "Review termination: " + output.TerminationReason,
            "Attempt accounting completeness: " + output.AttemptAccountingCompleteness,
            "Usage completeness: " + output.UsageCompleteness,
            "Model calls: " + Known(output.ModelCalls),
            "Provider attempts: " + Known(output.ProviderAttempts),
            "Provider retries: " + Known(output.ProviderRetries),
            "Failed provider attempts: " + Known(output.ProviderFailedAttempts),
            "Attempts with unknown usage: " + Known(output.ProviderUnknownUsageAttempts),
            "Attempts with unknown cache partition: " + Known(output.ProviderUnknownCachePartitionAttempts),
            "Known input token sum: " + Known(output.InputTokens),
            "Known cache hit token sum: " + Known(output.InputCacheHitTokens),
            "Known cache miss token sum: " + Known(output.InputCacheMissTokens),
            "Known output token sum: " + Known(output.OutputTokens), "",
            "Incomplete counts and known token sums are observed lower bounds. Not available means no finalization or an overflowed sum; usage is not billing.", ""
        });
        if (completion.FailureDiagnostic is { } diagnostic)
            summary += "Runtime diagnostic: " + diagnostic.Render() + "\n";
        var projectStateRead = false;
        if (stateConflictTrace is not null && completion.Status == ActionHostStatus.StateConflict)
        {
            var (stage, reason, substage) = stateConflictTrace.ReadWithSubstage();
            projectStateRead = stage is StateConflictStage.RecoveryCleanup or StateConflictStage.AcceptanceEvidence ||
                (stage, substage) is (StateConflictStage.PublicationResult, StateReconciliationStage.PublicationResultCleanup);
            summary += "State diagnostic: stage=" + (Enum.GetName(stage) ?? nameof(StateConflictStage.Unclassified)) +
                ";reason=" + (Enum.GetName(reason) ?? nameof(StateConflictReason.Unknown)) + "\n";
            if (reason == StateConflictReason.Conflict && (stage, substage) is
                (StateConflictStage.PublicationResult, StateReconciliationStage.PublicationResultCandidate or
                    StateReconciliationStage.PublicationResultOwnership or
                    StateReconciliationStage.PublicationResultPrepare or
                    StateReconciliationStage.PublicationResultPersist or
                    StateReconciliationStage.PublicationResultCleanup) or
                (StateConflictStage.IntentAnchorReadback, StateReconciliationStage.AnchorListDuplicate or
                    StateReconciliationStage.AnchorListDuplicateDescriptorMissing or
                    StateReconciliationStage.AnchorListDuplicateDescriptorChanged or
                    StateReconciliationStage.AnchorListDuplicateRepeatedAfterRefresh or
                    StateReconciliationStage.AnchorListConflict or
                    StateReconciliationStage.AnchorMetadataConflict or
                    StateReconciliationStage.AnchorDownloadConflict or
                    StateReconciliationStage.AnchorInventoryOverflow or
                    StateReconciliationStage.AnchorMultipleExactMatches) or
                (StateConflictStage.IntentPersistence, StateReconciliationStage.IntentRecordPreDispatchConflict or
                    StateReconciliationStage.IntentRecordUploadNotCommitted or
                    StateReconciliationStage.IntentRecordListDuplicate or
                    StateReconciliationStage.IntentRecordListDuplicateDescriptorMissing or
                    StateReconciliationStage.IntentRecordListDuplicateDescriptorChanged or
                    StateReconciliationStage.IntentRecordListDuplicateRepeatedAfterRefresh or
                    StateReconciliationStage.IntentRecordListConflict or
                    StateReconciliationStage.IntentRecordMetadataConflict or
                    StateReconciliationStage.IntentRecordDownloadConflict or
                    StateReconciliationStage.IntentRecordInventoryOverflow or
                    StateReconciliationStage.IntentRecordMultipleExactMatches) or
                (StateConflictStage.IntentCleanupPersistence, StateReconciliationStage.CleanupMarkerUploadNotCommitted or
                    StateReconciliationStage.CleanupMarkerListDuplicate or
                    StateReconciliationStage.CleanupMarkerListDuplicateDescriptorMissing or
                    StateReconciliationStage.CleanupMarkerListDuplicateDescriptorChanged or
                    StateReconciliationStage.CleanupMarkerListDuplicateRepeatedAfterRefresh or
                    StateReconciliationStage.CleanupMarkerListConflict or
                    StateReconciliationStage.CleanupMarkerMetadataConflict or
                    StateReconciliationStage.CleanupMarkerDownloadConflict or
                    StateReconciliationStage.CleanupMarkerInventoryOverflow or
                    StateReconciliationStage.CleanupMarkerMultipleExactMatches))
            {
                summary += "State diagnostic substage: " + Enum.GetName(substage) + "\n";
            }
        }
        else if (stateConflictTrace is not null && completion.Status == ActionHostStatus.OutcomeAmbiguous)
        {
            var (stage, detail, terminal) = stateConflictTrace.ReadReconciliation();
            projectStateRead = stage is StateReconciliationStage.RecoveryCleanup or
                StateReconciliationStage.PublicationResultCleanup or StateReconciliationStage.AcceptanceEvidence;
            summary += "Reconciliation diagnostic: stage=" + (Enum.GetName(stage) ?? nameof(StateReconciliationStage.Unclassified)) +
                ";detail=" + (Enum.GetName(detail) ?? nameof(StateReconciliationDetail.NoDetail)) +
                ";terminal=" + (terminal is { } observed ? Enum.GetName(observed) ?? "Unknown" : "Unknown") + "\n";
        }
        if (projectStateRead && stateConflictTrace?.ReadStateFailure(
                completion.Status == ActionHostStatus.OutcomeAmbiguous) is { } read &&
            Enum.GetName(read.Operation) is { } operation &&
            (read.Detail == OpaqueStoreReadFailureDetail.None
                ? Enum.GetName(read.Failure) : Enum.GetName(read.Detail)) is { } cause)
        {
            summary += "State read diagnostic: operation=" + operation + ";cause=" + cause + "\n";
        }
        if (Encoding.UTF8.GetByteCount(summary) > 8 * 1024 || summary.Contains("::", StringComparison.Ordinal))
            throw new InvalidOperationException("Invalid completion presentation.");
        return summary;
    }
}
