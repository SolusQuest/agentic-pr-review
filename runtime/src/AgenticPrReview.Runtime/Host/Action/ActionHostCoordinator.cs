using System.Collections.Immutable;
using System.Globalization;
using AgenticPrReview.Runtime.ActionHost.Authorization;
using AgenticPrReview.Runtime.ActionHost.Contracts;
using AgenticPrReview.Runtime.ActionHost.GitHub;
using AgenticPrReview.Runtime.ActionHost.Policy;
using AgenticPrReview.Runtime.ActionHost.Snapshot;
using AgenticPrReview.Runtime.Agent.Core;
using AgenticPrReview.Runtime.Agent;
using AgenticPrReview.Runtime.Agent.Loop;
using AgenticPrReview.Runtime.Agent.Tools;
using AgenticPrReview.Runtime.Host.Publishing.GitHub.Common;
using AgenticPrReview.Runtime.Host.Publishing.GitHub.Sticky;
using AgenticPrReview.Runtime.Host.Publishing.Inline;
using AgenticPrReview.Runtime.Host.Publishing.Recovery;
using AgenticPrReview.Runtime.Host.Publishing.Rendering;
using AgenticPrReview.Runtime.Host.State;
using AgenticPrReview.Runtime.Host.State.Lineage;
using AgenticPrReview.Runtime.Host.State.Locator;
using AgenticPrReview.Runtime.Host.State.Restore;
using AgenticPrReview.Runtime.Host.State.Transactions;

namespace AgenticPrReview.Runtime.ActionHost;

internal enum ActionHostFreshPublicationStatus
{
    NotEvaluated,
    ProjectionRejected,
    HeadRejected,
    Cancelled,
    AuthorityUnavailable,
    CurrentHeadCandidate,
}

internal sealed record ActionHostFreshPublication(ActionHostFreshPublicationStatus Status,
    ExactHeadRevalidationStatus? Head = null, R4ValidatedPublicationReview? Review = null,
    R4RenderedStickyComment? Rendered = null)
{
    // Eligibility is observed only at this call's barrier. A later effect still
    // requires its own authority, state transaction and exact-head check.
    internal bool CandidateEligible => Status == ActionHostFreshPublicationStatus.CurrentHeadCandidate;
    internal bool EffectsAuthorized => false;
    internal bool DurableStateAccepted => false;
    public override string ToString() => nameof(ActionHostFreshPublication);
}

internal sealed record ActionHostProviderPolicy(
    string ProviderId,
    string ModelId,
    string AdapterId,
    AgentLimitAuthority? LimitAuthority = null);

internal interface IActionHostProviderRunnerFactory
{
    IActionHostProviderRunner Create(
        ActionHostProviderPolicy policy,
        ActionHostProviderApiKey key,
        ReviewedSnapshot snapshot,
        TimeProvider timeProvider);
}

internal interface IActionHostProviderRunner : IDisposable
{
    Task<AgentRunOutcome> RunAsync(
        AgentRunRequest run,
        CancellationToken cancellationToken);
}

// Per invocation, shared with composition. Never retained on a reusable coordinator.
internal sealed class ActionHostAccountingCapture
{
    private ActionHostAccounting accounting = ActionHostAccounting.NoProvider;
    private ActionHostTerminationReason reason = ActionHostTerminationReason.NotStarted;
    private ActionHostRuntimeFailureDiagnostic? failureDiagnostic;

    internal void BeginProvider()
    {
        accounting = ActionHostAccounting.Unavailable;
        reason = ActionHostTerminationReason.ProviderFailure;
        failureDiagnostic = null;
    }

    internal void Complete(AgentRunOutcome outcome)
    {
        failureDiagnostic = null;
        accounting = ActionHostAccounting.FromProvider(outcome.Accounting);
        reason = outcome.Succeeded ? ActionHostTerminationReason.ReviewCompleted : outcome.Diagnostic?.Code switch
        {
            AgentFailureCodes.Cancelled => ActionHostTerminationReason.Cancelled,
            AgentFailureCodes.DeadlineExceeded => ActionHostTerminationReason.DeadlineExceeded,
            AgentFailureCodes.ChatFailed => ActionHostTerminationReason.ProviderFailure,
            AgentFailureCodes.ModelLimit => ActionHostTerminationReason.ModelLimit,
            AgentFailureCodes.ToolLimit => ActionHostTerminationReason.ToolLimit,
            AgentFailureCodes.TokenLimit => ActionHostTerminationReason.TokenLimit,
            AgentFailureCodes.RequestTooLarge => ActionHostTerminationReason.RequestLimit,
            AgentFailureCodes.ResponseTooLarge => ActionHostTerminationReason.ResponseLimit,
            AgentFailureCodes.ContextLimit => ActionHostTerminationReason.ContextLimit,
            _ => ActionHostTerminationReason.InvalidResult,
        };
    }

    internal void Complete(ProviderAccounting? currentAccounting, ActionHostTerminationReason termination,
        ActionHostRuntimeFailureDiagnostic? diagnostic = null)
    {
        accounting = ActionHostAccounting.FromProvider(currentAccounting);
        reason = termination;
        failureDiagnostic = diagnostic;
    }

    internal ActionHostCompletion Apply(ActionHostCompletion completion) =>
        completion.WithAccounting(accounting, reason, failureDiagnostic);
}

internal enum ActionHostInlineHookResult
{
    Complete = 1,
    Incomplete,
}

internal interface IActionHostPostAcceptanceInlineHook
{
    Task<ActionHostInlineHookResult> PublishAsync(
        ActionHostCoordinator.PostAcceptanceInlineRequest request,
        CancellationToken cancellationToken);
}

internal sealed record ActionHostCandidatePreparation(ActionHostStatus? Failure,
    RetainedStateTransactionResult<RetainedStatePreparedCandidate>? Result = null);

internal delegate Task<ActionHostCandidatePreparation> ActionHostCandidatePreparer(
    AuthorizedAcceptedStateRestoreContext state, R4PublicationScopeV1 scope, ActionHostAccountingCapture accounting);

internal sealed class ActionHostCoordinator
{
    private const int MaximumConvergenceIterations = 16;
    private const string InlineMapDomain =
        "agentic-pr-review/r4/post-acceptance-inline-map/v1";
    private static readonly object PostAcceptanceIssuer = new();

    private readonly StickyCommentPublisher publisher;
    private readonly IActionHostReviewedSnapshotTransportFactory
        revalidationFactory;
    private readonly IActionHostProviderRunnerFactory providerFactory;
    private readonly ActionHostTransactionJournal journal;
    private readonly IActionHostPostAcceptanceInlineHook? inlineHook;
    private readonly TimeProvider timeProvider;

    internal ActionHostCoordinator(
        StickyCommentPublisher publisher,
        IActionHostReviewedSnapshotTransportFactory revalidationFactory,
        IActionHostProviderRunnerFactory providerFactory,
        ActionHostTransactionJournal journal,
        TimeProvider timeProvider,
        IActionHostPostAcceptanceInlineHook? inlineHook = null)
    {
        this.publisher = publisher ??
            throw new ArgumentNullException(nameof(publisher));
        this.revalidationFactory = revalidationFactory ??
            throw new ArgumentNullException(nameof(revalidationFactory));
        this.providerFactory = providerFactory ??
            throw new ArgumentNullException(nameof(providerFactory));
        this.journal = journal ??
            throw new ArgumentNullException(nameof(journal));
        this.timeProvider = timeProvider ??
            throw new ArgumentNullException(nameof(timeProvider));
        this.inlineHook = inlineHook;
    }

    // A current-head observation for the explicit fresh development route. It
    // grants no publisher/state capability and is not a transaction receipt.
    internal static async Task<ActionHostFreshPublication> ValidateFreshPublicationAsync(
        ActionHostPreparedReview prepared, AgentTerminalReview terminal)
    {
        var token = prepared.CancellationToken;
        if (prepared.Journal.ObserveCancellation(token))
            return new(ActionHostFreshPublicationStatus.Cancelled);
        if (prepared.FreshContext?.IsLive != true)
            return new(ActionHostFreshPublicationStatus.AuthorityUnavailable);
        var scope = new R4PublicationScopeV1((ulong)prepared.Launch.RepositoryId,
            (ulong)prepared.Launch.RepositoryId, prepared.Invocation.WorkflowPath,
            prepared.Launch.WorkflowRef, (ulong)prepared.Invocation.PullRequest.Number,
            prepared.Policy.PolicySha256, AuthorizedAcceptedStateComposer.PayloadBuildIdentity(prepared.Policy));
        if (!R4ValidatedPublicationReview.TryCreateProjection(terminal,
                prepared.Snapshot.Snapshot.Identity, scope, out var review))
            return new(ActionHostFreshPublicationStatus.ProjectionRejected);
        R4RenderedStickyComment rendered;
        try { rendered = R4StickyRenderer.Render(review!); }
        catch (R4PublicationException) { return new(ActionHostFreshPublicationStatus.ProjectionRejected); }
        if (!prepared.Journal.TryBeginBusinessOperation(ActionHostOperationKind.HeadRevalidation,
                token, out var operation))
            return new(ActionHostFreshPublicationStatus.Cancelled);
        ExactHeadRevalidationResult exact;
        using (operation!)
        {
            exact = await ExactHeadRevalidator.RevalidateAsync(prepared.Invocation.PullRequest,
                prepared.Launch.Inputs.GitHubToken!, prepared.RevalidationFactory, token).ConfigureAwait(false);
            operation!.Resolve(ActionHostOperationResolution.ResolvedNoCommit);
        }
        var status = prepared.Journal.ObserveCancellation(token)
            ? ActionHostFreshPublicationStatus.Cancelled
            : prepared.FreshContext.IsLive != true ? ActionHostFreshPublicationStatus.AuthorityUnavailable
            : exact.MayMutate ? ActionHostFreshPublicationStatus.CurrentHeadCandidate
            : ActionHostFreshPublicationStatus.HeadRejected;
        return new(status, exact.Status, review, rendered);
    }

    internal async Task<ActionHostCompletion> RunAsync(
        ActionHostLaunchContract launch,
        ActionHostAuthorizer.AuthorizedInvocation invocation,
        ActionHostTrustedPolicy policy,
        BoundedReviewedSnapshotLease snapshot,
        AuthorizedAcceptedStateRestoreContext state,
        R4PublicationScopeV1 scope,
        CancellationToken cancellationToken,
        ActionHostAccountingCapture? accountingCapture = null,
        ActionHostCandidatePreparer? candidatePreparer = null,
        StateConflictTrace? conflictTrace = null)
    {
        var capture = accountingCapture ?? new ActionHostAccountingCapture();
        return capture.Apply(await RunCoreAsync(launch, invocation, policy, snapshot, state, scope,
            cancellationToken, capture, candidatePreparer, conflictTrace).ConfigureAwait(false));
    }

    private async Task<ActionHostCompletion> RunCoreAsync(
        ActionHostLaunchContract launch,
        ActionHostAuthorizer.AuthorizedInvocation invocation,
        ActionHostTrustedPolicy policy,
        BoundedReviewedSnapshotLease snapshot,
        AuthorizedAcceptedStateRestoreContext state,
        R4PublicationScopeV1 scope,
        CancellationToken cancellationToken,
        ActionHostAccountingCapture capture, ActionHostCandidatePreparer? candidatePreparer,
        StateConflictTrace? conflictTrace)
    {
        ArgumentNullException.ThrowIfNull(launch);
        ArgumentNullException.ThrowIfNull(invocation);
        ArgumentNullException.ThrowIfNull(policy);
        ArgumentNullException.ThrowIfNull(snapshot);
        ArgumentNullException.ThrowIfNull(state);
        ArgumentNullException.ThrowIfNull(scope);

        ActionHostCompletion Conflict(StateConflictStage stage, StateConflictReason reason)
        {
            conflictTrace?.Record(stage, reason);
            return Failure(launch, ActionHostStatus.StateConflict);
        }

        ActionHostCompletion CleanupFailure(string code)
        {
            return StateFailure(launch, conflictTrace, StateConflictStage.RecoveryCleanup,
                code, CleanupStatus(code));
        }

        var recovery = new PublicationRecoveryService(publisher);
        var progress = new HashSet<string>(StringComparer.Ordinal);
        var candidateCommittedThisRun = false;
        var initialResultCommittedThisRun = false;
        for (var iteration = 0;
            iteration < MaximumConvergenceIterations;
            iteration++)
        {
            conflictTrace?.BeginReconciliationStep();
            var classificationToken = journal.PhaseToken;
            using var evaluation = await recovery.ClassifyBeforeProviderAsync(
                    launch.Inputs.GitHubToken!,
                    invocation,
                    scope,
                    state,
                    classificationToken,
                    conflictTrace)
                .ConfigureAwait(false);
            // An admitted state observation with incomplete sticky readback remains
            // a conflict. Cancelled state inventory work retains the journal outcome.
            if (classificationToken.IsCancellationRequested &&
                (evaluation.Decision.Action != PublicationRecoveryAction.Conflict ||
                 (evaluation.Observation is null && journal.HasCurrentRunActivity)))
                return CancellationFailure(launch, conflictTrace);
            journal.EnterRecoveryPhase(evaluation.Decision.Action);
            var observation = evaluation.Observation;
            var progressKey = string.Concat(
                ((int)evaluation.Decision.Action).ToString(
                    CultureInfo.InvariantCulture),
                ":",
                ((int)evaluation.Decision.Lifecycle).ToString(
                    CultureInfo.InvariantCulture),
                ":",
                observation?.InventoryDigest ?? "none",
                ":",
                ((int)evaluation.DiscoveryKind).ToString(
                    CultureInfo.InvariantCulture),
                ":",
                evaluation.ExactReadbackReceipt?.CommentId.ToString(
                    CultureInfo.InvariantCulture) ?? "none");
            if (!progress.Add(progressKey))
            {
                return Conflict(StateConflictStage.RecoveryConvergence, StateConflictReason.Conflict);
            }

            switch (evaluation.Decision.Action)
            {
                case PublicationRecoveryAction.Conflict:
                    return Conflict(StateConflictStage.RecoveryDecision, StateConflictReason.Conflict);

                case PublicationRecoveryAction.NoPendingWork:
                {
                    if (journal.ObserveCancellation(cancellationToken))
                    {
                        return CancellationFailure(launch, conflictTrace);
                    }

                    RetainedStateTransactionResult<RetainedStatePreparedCandidate> preparedResult;
                    if (candidatePreparer is not null)
                    {
                        var result = await candidatePreparer(state, scope, capture).ConfigureAwait(false);
                        if (result.Failure is { } failure) return Failure(launch, failure);
                        preparedResult = result.Result ?? RetainedStateTransactionResult<RetainedStatePreparedCandidate>
                            .Fail(RetainedStateTransactionCodes.Invalid);
                    }
                    else
                    {
                        // Recovery classification above remains available. New work
                        // requires the current typed Solus preparer; absence cannot
                        // select the retired SESSION execution path or bootstrap.
                        return Failure(launch, ActionHostStatus.StateConflict);
                    }
                    using var prepared = preparedResult.Value;
                    if (!preparedResult.Succeeded || prepared is null)
                    {
                        return StateFailure(launch, conflictTrace, StateConflictStage.CandidatePreparation,
                            preparedResult.Code, CandidatePreparationStatus(preparedResult.Code));
                    }

                    if (!journal.TryBeginBusinessOperation(
                            ActionHostOperationKind.CandidatePersistence,
                            cancellationToken,
                            out var candidatePersistenceOperation))
                    {
                        return CancellationFailure(launch, conflictTrace);
                    }

                    RetainedStateTransactionResult<RetainedStatePersistedCandidate>
                        persisted;
                    using (candidatePersistenceOperation!)
                    {
                        persisted = await RestrictedStateService
                            .PersistRetainedCandidateAsync(
                                state,
                                prepared,
                                cancellationToken)
                            .ConfigureAwait(false);
                        candidatePersistenceOperation!.Resolve(
                            StateOwnerResolution(persisted.Code));
                    }
                    if (!persisted.Succeeded || persisted.Value is null)
                    {
                        return StateFailure(launch, conflictTrace, StateConflictStage.CandidatePersistence,
                            persisted.Code, CandidatePersistenceStatus(persisted.Code));
                    }

                    candidateCommittedThisRun = true;
                    journal.RecordTransactionAdvance();
                    break;
                }

                case PublicationRecoveryAction.CleanupSupersededRecovery:
                {
                    var cancellingBeforeIntent =
                        journal.ObserveCancellation(cancellationToken);
                    if (cancellingBeforeIntent &&
                        !candidateCommittedThisRun)
                    {
                        return CancellationFailure(launch, conflictTrace);
                    }

                    if (!journal.TryBeginBusinessOperation(
                            ActionHostOperationKind.Cleanup,
                            cancellationToken,
                            out var cleanupOperation,
                            allowReconciliation: cancellingBeforeIntent &&
                                candidateCommittedThisRun))
                    {
                        return CancellationFailure(launch, conflictTrace);
                    }

                    using var admittedCleanup = cleanupOperation!;
                    var cleanup = await PublicationRecoveryService
                        .CleanupHistoricalRecoveryRecordsAsync(
                            invocation,
                            state,
                            evaluation,
                            journal.PhaseToken)
                        .ConfigureAwait(false);
                    admittedCleanup.Resolve(StateOwnerResolution(cleanup.Code));
                    if (!cleanup.Completed)
                    {
                        return CleanupFailure(cleanup.Code);
                    }

                    break;
                }

                case PublicationRecoveryAction.ReturnCommitted:
                {
                    var committed = await ReturnCommittedAsync(
                            launch,
                            invocation,
                            policy,
                            snapshot,
                            state,
                            scope,
                            evaluation,
                            cancellationToken)
                        .ConfigureAwait(false);
                    if (committed.ExitClass == ActionHostExitClass.State)
                        conflictTrace?.Record(StateConflictStage.RecoveryCommit, StateConflictReason.Conflict);
                    return committed;
                }

                case PublicationRecoveryAction.ResumeBeforeIntent:
                {
                    if (observation is null)
                    {
                        return Conflict(StateConflictStage.RecoveryIntent, StateConflictReason.Conflict);
                    }

                    var cancellingBeforeIntent =
                        journal.ObserveCancellation(cancellationToken);
                    if (cancellingBeforeIntent &&
                        !candidateCommittedThisRun)
                    {
                        return CancellationFailure(launch, conflictTrace);
                    }

                    if (!journal.TryBeginBusinessOperation(
                            ActionHostOperationKind.Recovery,
                            cancellationToken,
                            out var intentOperation,
                            allowReconciliation: cancellingBeforeIntent &&
                                candidateCommittedThisRun))
                    {
                        return CancellationFailure(launch, conflictTrace);
                    }

                    using var admittedIntent = intentOperation!;
                    var intentResult = await PublicationRecoveryPersistence
                        .PersistIntentAndAuthorizeAsync(
                            state,
                            evaluation,
                            cancellingBeforeIntent
                                ? journal.ReconciliationToken
                                : cancellationToken,
                            conflictTrace)
                        .ConfigureAwait(false);
                    admittedIntent.Resolve(
                        StateOwnerResolution(intentResult.Code));
                    using var intent = intentResult.Value;
                    if (!intentResult.Succeeded || intent is null)
                    {
                        return StateFailure(launch, conflictTrace, StateConflictStage.RecoveryIntent,
                            intentResult.Code, P5WriteStatus(intentResult.Code));
                    }

                    journal.RecordTransactionAdvance();

                    if (journal.ObserveCancellation(cancellationToken))
                    {
                        var failureResult = await PersistResultAsync(
                                state,
                                intent.Observation,
                                intent.Intent.RecordIdentity,
                                retryIntent: null,
                                receipt: null,
                                BoundedGitHubPublisherOutcome
                                    .CancelledBeforeSend,
                                StickyPublicationReason.Cancelled, conflictTrace)
                            .ConfigureAwait(false);
                        using var persistedFailure = failureResult.Record;
                        if (persistedFailure is null)
                        {
                            return StateFailure(launch, conflictTrace, StateConflictStage.PublicationResult,
                                failureResult.Code, P5WriteStatus(failureResult.Code), failureResult.Stage);
                        }

                        journal.RecordTransactionAdvance();

                        break;
                    }

                    var sticky = await PublishAsync(
                            launch,
                            invocation,
                            scope,
                            state,
                            intent.Observation,
                            intent.StickyWriteAuthorization,
                            cancellationToken)
                        .ConfigureAwait(false);
                    if (sticky.StateCode is { } stateCode)
                    {
                        return StateFailure(launch, conflictTrace, StateConflictStage.PublicationOwnership,
                            stateCode, OwnershipStatus(stateCode));
                    }

                    if (sticky.RevalidationStatus is { } revalidationStatus)
                    {
                        if (revalidationStatus ==
                            ExactHeadRevalidationStatus.Cancelled)
                        {
                            var failureResult = await PersistResultAsync(
                                        state,
                                        intent.Observation,
                                        intent.Intent.RecordIdentity,
                                        retryIntent: null,
                                        receipt: null,
                                        BoundedGitHubPublisherOutcome
                                            .CancelledBeforeSend,
                                        StickyPublicationReason.Cancelled, conflictTrace)
                                    .ConfigureAwait(false);
                            using var persistedFailure = failureResult.Record;
                            if (persistedFailure is null)
                            {
                                return StateFailure(launch, conflictTrace, StateConflictStage.PublicationResult,
                                    failureResult.Code, P5WriteStatus(failureResult.Code), failureResult.Stage);
                            }

                            journal.RecordTransactionAdvance();

                            break;
                        }

                        return Failure(
                            launch,
                            RevalidationStatus(revalidationStatus));
                    }

                    var persistence = await PersistResultAsync(
                            state,
                            intent.Observation,
                            intent.Intent.RecordIdentity,
                            retryIntent: null,
                            sticky.Result?.Receipt,
                            sticky.Result?.Outcome ??
                                BoundedGitHubPublisherOutcome.OutcomeUnknown,
                            sticky.Result?.Reason ??
                                StickyPublicationReason
                                    .ReconciliationIncomplete, conflictTrace)
                        .ConfigureAwait(false);
                    using var persisted = persistence.Record;
                    if (persisted is null)
                    {
                        return StateFailure(launch, conflictTrace, StateConflictStage.PublicationResult,
                            persistence.Code, P5WriteStatus(persistence.Code), persistence.Stage);
                    }

                    journal.RecordTransactionAdvance();
                    initialResultCommittedThisRun = sticky.Result?.Outcome ==
                        BoundedGitHubPublisherOutcome.KnownNotWritten;

                    break;
                }

                case PublicationRecoveryAction.ResumeKnownNotWritten:
                {
                    if (observation is null ||
                        evaluation.RetryTransitionAuthorization is null)
                    {
                        return Conflict(StateConflictStage.RecoveryRetry, StateConflictReason.Conflict);
                    }

                    var cancellingBeforeRetry =
                        journal.ObserveCancellation(cancellationToken);
                    if (cancellingBeforeRetry &&
                        !candidateCommittedThisRun &&
                        !initialResultCommittedThisRun)
                    {
                        return CancellationFailure(launch, conflictTrace);
                    }

                    if (journal.ObserveCancellation(cancellationToken))
                    {
                        return PublicationRecoveryService
                                .TryTerminalizeFreshKnownNotWritten(
                                    evaluation,
                                    out var terminal) &&
                            terminal?.Action == PublicationRecoveryAction
                                .KnownNotWrittenTerminal
                            ? Failure(
                                launch,
                                ActionHostStatus.StickyPublicationFailed)
                            : Conflict(StateConflictStage.RecoveryRetry, StateConflictReason.Conflict);
                    }

                    if (!journal.TryBeginBusinessOperation(
                            ActionHostOperationKind.Recovery,
                            cancellationToken,
                            out var retryIntentOperation))
                    {
                        return PublicationRecoveryService
                                .TryTerminalizeFreshKnownNotWritten(
                                    evaluation,
                                    out var terminal) &&
                            terminal?.Action == PublicationRecoveryAction
                                .KnownNotWrittenTerminal
                            ? Failure(
                                launch,
                                ActionHostStatus.StickyPublicationFailed)
                            : Conflict(StateConflictStage.RecoveryRetry, StateConflictReason.Conflict);
                    }

                    using var admittedRetryIntent = retryIntentOperation!;
                    var retryResult = await PublicationRecoveryPersistence
                        .PersistRetryIntentAndAuthorizeAsync(
                            state,
                            evaluation,
                            evaluation.RetryTransitionAuthorization,
                            cancellingBeforeRetry
                                ? journal.ReconciliationToken
                                : cancellationToken)
                        .ConfigureAwait(false);
                    admittedRetryIntent.Resolve(
                        StateOwnerResolution(retryResult.Code));
                    using var retry = retryResult.Value;
                    if (!retryResult.Succeeded || retry is null)
                    {
                        return StateFailure(launch, conflictTrace, StateConflictStage.RecoveryRetry,
                            retryResult.Code, P5WriteStatus(retryResult.Code));
                    }

                    journal.RecordTransactionAdvance();

                    if (journal.ObserveCancellation(cancellationToken))
                    {
                        var failureResult = await PersistResultAsync(
                                state,
                                retry.Observation,
                                retry.RetryIntent.RecordIdentity,
                                retry.RetryIntent,
                                receipt: null,
                                BoundedGitHubPublisherOutcome
                                    .CancelledBeforeSend,
                                StickyPublicationReason.Cancelled, conflictTrace)
                            .ConfigureAwait(false);
                        using var persistedFailure = failureResult.Record;
                        if (persistedFailure is null)
                        {
                            return StateFailure(launch, conflictTrace, StateConflictStage.PublicationResult,
                                failureResult.Code, P5WriteStatus(failureResult.Code), failureResult.Stage);
                        }

                        journal.RecordTransactionAdvance();

                        break;
                    }

                    var sticky = await PublishAsync(
                            launch,
                            invocation,
                            scope,
                            state,
                            retry.Observation,
                            retry.StickyWriteAuthorization,
                            cancellationToken)
                        .ConfigureAwait(false);
                    if (sticky.StateCode is { } stateCode)
                    {
                        return StateFailure(launch, conflictTrace, StateConflictStage.PublicationOwnership,
                            stateCode, OwnershipStatus(stateCode));
                    }

                    if (sticky.RevalidationStatus is { } revalidationStatus)
                    {
                        if (revalidationStatus ==
                            ExactHeadRevalidationStatus.Cancelled)
                        {
                            var failureResult = await PersistResultAsync(
                                        state,
                                        retry.Observation,
                                        retry.RetryIntent.RecordIdentity,
                                        retry.RetryIntent,
                                        receipt: null,
                                        BoundedGitHubPublisherOutcome
                                            .CancelledBeforeSend,
                                        StickyPublicationReason.Cancelled, conflictTrace)
                                    .ConfigureAwait(false);
                            using var persistedFailure = failureResult.Record;
                            if (persistedFailure is null)
                            {
                                return StateFailure(launch, conflictTrace, StateConflictStage.PublicationResult,
                                    failureResult.Code, P5WriteStatus(failureResult.Code), failureResult.Stage);
                            }

                            journal.RecordTransactionAdvance();

                            break;
                        }

                        return Failure(
                            launch,
                            RevalidationStatus(revalidationStatus));
                    }

                    var persistence = await PersistResultAsync(
                            state,
                            retry.Observation,
                            retry.RetryIntent.RecordIdentity,
                            retry.RetryIntent,
                            sticky.Result?.Receipt,
                            sticky.Result?.Outcome ??
                                BoundedGitHubPublisherOutcome.OutcomeUnknown,
                            sticky.Result?.Reason ??
                                StickyPublicationReason
                                    .ReconciliationIncomplete, conflictTrace)
                        .ConfigureAwait(false);
                    using var persisted = persistence.Record;
                    if (persisted is null)
                    {
                        return StateFailure(launch, conflictTrace, StateConflictStage.PublicationResult,
                            persistence.Code, P5WriteStatus(persistence.Code), persistence.Stage);
                    }

                    journal.RecordTransactionAdvance();

                    break;
                }

                case PublicationRecoveryAction.KnownNotWrittenTerminal:
                case PublicationRecoveryAction.CancelledBeforeSend:
                    return Failure(
                        launch,
                        ActionHostStatus.StickyPublicationFailed);

                case PublicationRecoveryAction.CompleteAcceptance:
                {
                    if (observation is null ||
                        evaluation.ExactReadbackReceipt is null)
                    {
                        return Conflict(StateConflictStage.RecoveryAcceptance, StateConflictReason.Conflict);
                    }

                    if (observation.StickyReadback is null)
                    {
                        var activeAttempt = observation.RetryIntent?
                                .RecordIdentity ??
                            observation.Intent?.RecordIdentity;
                        if (activeAttempt is null)
                        {
                            return Conflict(StateConflictStage.RecoveryAcceptance, StateConflictReason.Conflict);
                        }

                        var persistence = await PersistResultAsync(
                                state,
                                observation,
                                activeAttempt,
                                observation.RetryIntent,
                                evaluation.ExactReadbackReceipt,
                                BoundedGitHubPublisherOutcome
                                    .WrittenAndReadBack,
                                StickyPublicationReason.None, conflictTrace)
                            .ConfigureAwait(false);
                        using var persisted = persistence.Record;
                        if (persisted is null)
                        {
                            return StateFailure(launch, conflictTrace, StateConflictStage.PublicationResult,
                                persistence.Code, P5WriteStatus(persistence.Code), persistence.Stage);
                        }

                        journal.RecordTransactionAdvance();

                        break;
                    }

                    return await CompleteAcceptanceAsync(
                            launch,
                            invocation,
                            policy,
                            snapshot,
                            state,
                            scope,
                            evaluation,
                            cancellationToken, conflictTrace)
                        .ConfigureAwait(false);
                }

                case PublicationRecoveryAction.StickyOutcomeUnknown:
                    conflictTrace?.NoteReconciliation(evaluation.DiscoveryReason switch
                    {
                        StickyPublicationReason.Cancelled => StateReconciliationDetail.StickyCancelled,
                        StickyPublicationReason.Deadline => StateReconciliationDetail.StickyDeadline,
                        StickyPublicationReason.AuthorizationDenied => StateReconciliationDetail.StickyDenied,
                        StickyPublicationReason.DiscoveryIncomplete or StickyPublicationReason.ReconciliationIncomplete =>
                            StateReconciliationDetail.StickyIncomplete,
                        _ => StateReconciliationDetail.NoDetail,
                    });
                    conflictTrace?.RecordReconciliation(StateReconciliationStage.StickyReadback);
                    return Failure(
                        launch,
                        ActionHostStatus.OutcomeAmbiguous);

                case PublicationRecoveryAction.AbandonStaleCandidate:
                case PublicationRecoveryAction.ResumeStaleCleanup:
                {
                    if (evaluation.Decision.Action ==
                            PublicationRecoveryAction.AbandonStaleCandidate &&
                        journal.ObserveCancellation(cancellationToken) &&
                        !candidateCommittedThisRun)
                    {
                        return CancellationFailure(launch, conflictTrace);
                    }

                    if (!journal.TryBeginBusinessOperation(
                            ActionHostOperationKind.Cleanup,
                            cancellationToken,
                            out var staleCleanupOperation,
                            allowReconciliation:
                                evaluation.Decision.Action ==
                                    PublicationRecoveryAction
                                        .ResumeStaleCleanup ||
                                candidateCommittedThisRun))
                    {
                        return CancellationFailure(launch, conflictTrace);
                    }

                    using var admittedStaleCleanup = staleCleanupOperation!;
                    var cleanup = await recovery
                        .AbandonAndCleanupStaleCandidateAsync(
                            launch.Inputs.GitHubToken!,
                            invocation,
                            scope,
                            state,
                            evaluation,
                            journal.PhaseToken)
                        .ConfigureAwait(false);
                    admittedStaleCleanup.Resolve(
                        StateOwnerResolution(cleanup.Code));
                    if (!cleanup.Completed)
                    {
                        return CleanupFailure(cleanup.Code);
                    }

                    break;
                }

                case PublicationRecoveryAction.ResumeAnchoredWrite:
                {
                    if (!journal.TryBeginBusinessOperation(
                        ActionHostOperationKind.Recovery,
                        journal.ReconciliationToken,
                        out var resumeWriteOperation,
                        allowReconciliation: true))
                        return CancellationFailure(launch, conflictTrace);
                    using var admittedResumeWrite = resumeWriteOperation!;
                    var resumedResult = await PublicationRecoveryService
                        .ResumeInterruptedWriteAsync(
                            state,
                            evaluation,
                            journal.ReconciliationToken,
                            conflictTrace)
                        .ConfigureAwait(false);
                    admittedResumeWrite.Resolve(
                        StateOwnerResolution(resumedResult.Code));
                    using var resumed = resumedResult.Value;
                    if (resumed is null)
                    {
                        return StateFailure(launch, conflictTrace, StateConflictStage.RecoveryIntent,
                            resumedResult.Code, P5WriteStatus(resumedResult.Code));
                    }

                    break;
                }

                case PublicationRecoveryAction.ResumeCleanup:
                {
                    if (!journal.TryBeginBusinessOperation(
                        ActionHostOperationKind.Cleanup,
                        journal.ReconciliationToken,
                        out var resumeCleanupOperation,
                        allowReconciliation: true))
                        return CancellationFailure(launch, conflictTrace);
                    using var admittedResumeCleanup = resumeCleanupOperation!;
                    var cleanup = await PublicationRecoveryService
                        .ResumeInterruptedCleanupAsync(
                            state,
                            evaluation,
                            journal.ReconciliationToken)
                        .ConfigureAwait(false);
                    admittedResumeCleanup.Resolve(
                        StateOwnerResolution(cleanup.Code));
                    if (!cleanup.Completed)
                    {
                        return CleanupFailure(cleanup.Code);
                    }

                    break;
                }

                case PublicationRecoveryAction
                    .AuthorizationOrValidationFailure:
                    return Failure(
                        launch,
                        DurablePublicationFailureStatus(
                            observation?.RetryFailure?.Reason ??
                            observation?.Failure?.Reason));
            }
        }

        return Conflict(StateConflictStage.RecoveryConvergence, StateConflictReason.Overflow);
    }

    private sealed record StickyDispatchResult(
        StickyCommentPublisher.StickyPublicationResult? Result,
        ExactHeadRevalidationStatus? RevalidationStatus,
        string? StateCode);

    private async Task<StickyDispatchResult> PublishAsync(
        ActionHostLaunchContract launch,
        ActionHostAuthorizer.AuthorizedInvocation invocation,
        R4PublicationScopeV1 scope,
        AuthorizedAcceptedStateRestoreContext state,
        PublicationRecoveryObservation observation,
        PublicationStickyWriteAuthorization authorization,
        CancellationToken cancellationToken)
    {
        if (!journal.TryBeginBusinessOperation(
                ActionHostOperationKind.StickyPublication,
                cancellationToken,
                out var stickyOperation))
        {
            return new(
                null,
                ExactHeadRevalidationStatus.Cancelled,
                null);
        }

        using var admittedSticky = stickyOperation!;
        var exact = await RevalidateAsync(
                invocation,
                launch,
                cancellationToken)
            .ConfigureAwait(false);
        if (!exact.MayMutate)
        {
            return new(null, exact.Status, null);
        }

        var ownershipCode = await RevalidateStickyOwnershipAsync(
                state,
                observation,
                authorization)
            .ConfigureAwait(false);
        if (!StringComparer.Ordinal.Equals(
                ownershipCode,
                RetainedStateTransactionCodes.Owned))
        {
            admittedSticky.Resolve(StateOwnerResolution(ownershipCode));
            return new(null, null, ownershipCode);
        }

        if (!PublicationRecoveryService.TryRestoreRendered(
                observation.StoredPublication,
                out var rendered) ||
            rendered is null ||
            !AuthorizedStickyPublicationRequest.TryCreateRecovery(
                invocation,
                scope,
                rendered,
                observation,
                authorization,
                out var request) ||
            request is null)
        {
            admittedSticky.Resolve(
                ActionHostOperationResolution.ResolvedCommitted);
            return new(
                null,
                ExactHeadRevalidationStatus.InvalidResponse,
                null);
        }

        var result = await publisher.PublishAsync(
                launch.Inputs.GitHubToken!,
                request,
                cancellationToken)
            .ConfigureAwait(false);
        admittedSticky.Resolve(StickyOwnerResolution(result.Outcome));
        return new(result, null, null);
    }

    private async Task<string> RevalidateStickyOwnershipAsync(
        AuthorizedAcceptedStateRestoreContext state,
        PublicationRecoveryObservation observation,
        PublicationStickyWriteAuthorization authorization)
    {
        var observedCandidate = observation.Candidate;
        if (observedCandidate is null ||
            !StringComparer.Ordinal.Equals(
                authorization.CandidateObjectIdentity,
                observedCandidate.Header.ObjectIdentity) ||
            !StringComparer.Ordinal.Equals(
                authorization.InventoryDigest,
                observation.InventoryDigest))
        {
            return RetainedStateTransactionCodes.Invalid;
        }

        var recoveredResult = await RestrictedStateService
            .RecoverRetainedCandidateAsync(state, journal.ReconciliationToken)
            .ConfigureAwait(false);
        var candidate = recoveredResult.Value;
        if (!recoveredResult.Succeeded || candidate is null)
        {
            candidate?.Prepared.Dispose();
            return recoveredResult.Code;
        }

        using var prepared = candidate.Prepared;
        if (candidate.Metadata != observedCandidate.Metadata ||
            candidate.Prepared.Header != observedCandidate.Header ||
            !StringComparer.Ordinal.Equals(
                candidate.Prepared.LogicalGenerationIdentity,
                observedCandidate.LogicalGenerationIdentity))
        {
            return RetainedStateTransactionCodes.Conflict;
        }

        var ownershipResult = await RestrictedStateService
            .RenewRetainedStateOwnershipAsync(
                state,
                candidate,
                prior: null,
                observation.Records,
                journal.ReconciliationToken)
            .ConfigureAwait(false);
        using var ownership = ownershipResult.Value;
        return ownershipResult.Succeeded &&
            ownership is not null &&
            StringComparer.Ordinal.Equals(
                ownership.InventoryDigest,
                authorization.InventoryDigest)
            ? RetainedStateTransactionCodes.Owned
            : ownershipResult.Succeeded
                ? RetainedStateTransactionCodes.Conflict
                : ownershipResult.Code;
    }

    private sealed record PublicationResultPersistence(
        RetainedStateOpaqueRecord? Record,
        string Code,
        StateReconciliationStage Stage = StateReconciliationStage.Unclassified);

    private async Task<PublicationResultPersistence> PersistResultAsync(
        AuthorizedAcceptedStateRestoreContext state,
        PublicationRecoveryObservation observation,
        string attemptIntentIdentity,
        PublicationRetryIntentV1? retryIntent,
        StickyCommentPublisher.StickyPublicationReceipt? receipt,
        BoundedGitHubPublisherOutcome outcome,
        StickyPublicationReason reason,
        StateConflictTrace? conflictTrace)
    {
        if (!journal.TryBeginBusinessOperation(
                ActionHostOperationKind.Recovery,
                journal.ReconciliationToken,
                out var recoveryOperation,
                allowReconciliation: true))
        {
            return new(null, RetainedStateTransactionCodes.Cancelled, StateReconciliationStage.OwnedCancellation);
        }

        using var admittedRecovery = recoveryOperation!;
        conflictTrace?.BeginReconciliationStep();
        var recoveredResult = await RestrictedStateService
            .RecoverRetainedCandidateAsync(state, journal.ReconciliationToken)
            .ConfigureAwait(false);
        var candidate = recoveredResult.Value;
        if (!recoveredResult.Succeeded || candidate is null)
        {
            admittedRecovery.Resolve(
                StateOwnerResolution(recoveredResult.Code));
            candidate?.Prepared.Dispose();
            return new(null, recoveredResult.Code, StateReconciliationStage.PublicationResultCandidate);
        }

        using var prepared = candidate.Prepared;
        conflictTrace?.BeginReconciliationStep();
        var ownershipResult = await RestrictedStateService
            .RenewRetainedStateOwnershipAsync(
                state,
                candidate,
                prior: null,
                observation.Records,
                journal.ReconciliationToken)
            .ConfigureAwait(false);
        using var ownership = ownershipResult.Value;
        if (!ownershipResult.Succeeded || ownership is null)
        {
            admittedRecovery.Resolve(
                StateOwnerResolution(ownershipResult.Code));
            return new(null, ownershipResult.Code, StateReconciliationStage.PublicationResultOwnership);
        }

        var now = timeProvider.GetUtcNow().ToUnixTimeSeconds();
        RetainedStateOpaqueWriteRequest? request;
        if (receipt is not null &&
            outcome == BoundedGitHubPublisherOutcome.WrittenAndReadBack)
        {
            if (!PublicationRecoveryPersistence.TryCreateStickyReadbackWrite(
                    candidate,
                    attemptIntentIdentity,
                    receipt,
                    now,
                    candidate.Prepared.Header.LogicalExpiresAtUnixSeconds,
                    out _,
                    out request))
            {
                admittedRecovery.Resolve(
                    ActionHostOperationResolution.ResolvedNoCommit);
                return new(null, RetainedStateTransactionCodes.Invalid);
            }
        }
        else if (retryIntent is null)
        {
            if (!PublicationRecoveryPersistence.TryCreateFailureWrite(
                    candidate,
                    attemptIntentIdentity,
                    outcome,
                    reason,
                    now,
                    candidate.Prepared.Header.LogicalExpiresAtUnixSeconds,
                    out _,
                    out request))
            {
                admittedRecovery.Resolve(
                    ActionHostOperationResolution.ResolvedNoCommit);
                return new(null, RetainedStateTransactionCodes.Invalid);
            }
        }
        else if (!PublicationRecoveryPersistence.TryCreateRetryFailureWrite(
                candidate,
                retryIntent,
                outcome,
                reason,
                now,
                candidate.Prepared.Header.LogicalExpiresAtUnixSeconds,
                out _,
                out request))
        {
            admittedRecovery.Resolve(
                ActionHostOperationResolution.ResolvedNoCommit);
            return new(null, RetainedStateTransactionCodes.Invalid);
        }

        conflictTrace?.BeginReconciliationStep();
        var attemptResult = await RestrictedStateService
            .PrepareRetainedOpaqueWriteAsync(
                state,
                ownership,
                request!,
                journal.ReconciliationToken)
            .ConfigureAwait(false);
        using var attempt = attemptResult.Value;
        if (!attemptResult.Succeeded || attempt is null)
        {
            admittedRecovery.Resolve(
                StateOwnerResolution(attemptResult.Code));
            return new(null, attemptResult.Code, StateReconciliationStage.PublicationResultPrepare);
        }

        conflictTrace?.BeginReconciliationStep();
        var persisted = await RestrictedStateService
            .PersistPreparedRetainedOpaqueWriteAsync(
                state,
                attempt,
                journal.ReconciliationToken)
            .ConfigureAwait(false);
        if (!persisted.Succeeded || persisted.Value is null)
        {
            admittedRecovery.Resolve(StateOwnerResolution(persisted.Code));
            persisted.Value?.Dispose();
            return new(null, persisted.Code, StateReconciliationStage.PublicationResultPersist);
        }

        conflictTrace?.BeginReconciliationStep();
        var cleanup = await PublicationRecoveryPersistence
            .CleanupCompletedWriteAnchorAsync(
                state,
                attempt,
                journal.ReconciliationToken)
            .ConfigureAwait(false);
        admittedRecovery.Resolve(StateOwnerResolution(
            cleanup.Completed
                ? RetainedStateTransactionCodes.Persisted
                : cleanup.Code));
        if (!cleanup.Completed)
        {
            persisted.Value.Dispose();
            return new(null, cleanup.Code, StateReconciliationStage.PublicationResultCleanup);
        }

        return new(persisted.Value, RetainedStateTransactionCodes.Persisted);
    }

    private async Task<ActionHostCompletion> CompleteAcceptanceAsync(
        ActionHostLaunchContract launch,
        ActionHostAuthorizer.AuthorizedInvocation invocation,
        ActionHostTrustedPolicy policy,
        BoundedReviewedSnapshotLease snapshot,
        AuthorizedAcceptedStateRestoreContext state,
        R4PublicationScopeV1 scope,
        PublicationRecoveryEvaluation evaluation,
        CancellationToken callerCancellationToken,
        StateConflictTrace? conflictTrace)
    {
        var observation = evaluation.Observation;
        var receipt = evaluation.ExactReadbackReceipt;
        var stickyReadback = observation?.StickyReadback;
        if (observation is null || receipt is null || stickyReadback is null)
        {
            return StateFailure(launch, conflictTrace, StateConflictStage.RecoveryAcceptance,
                RetainedStateTransactionCodes.Conflict, ActionHostStatus.StateConflict);
        }

        if (!journal.TryBeginBusinessOperation(
            ActionHostOperationKind.Acceptance,
            journal.ReconciliationToken,
            out var acceptanceOperation,
            allowReconciliation: true))
            return CancellationFailure(launch, conflictTrace);
        using var admittedAcceptance = acceptanceOperation!;

        conflictTrace?.BeginReconciliationStep();
        var recoveredResult = await RestrictedStateService
            .RecoverRetainedCandidateAsync(state, journal.ReconciliationToken)
            .ConfigureAwait(false);
        var candidate = recoveredResult.Value;
        if (!recoveredResult.Succeeded || candidate is null)
        {
            admittedAcceptance.Resolve(
                StateOwnerResolution(recoveredResult.Code));
            candidate?.Prepared.Dispose();
            return StateFailure(launch, conflictTrace, StateConflictStage.AcceptanceRecovery,
                recoveredResult.Code, CandidatePersistenceStatus(recoveredResult.Code), StateReconciliationStage.AcceptanceCandidate);
        }

        using var preparedCandidate = candidate.Prepared;
        if (!RestrictedStateService.TryGetCurrentReviewProjection(
                state,
                candidate,
                out var projection) ||
            projection is null)
        {
            admittedAcceptance.Resolve(
                ActionHostOperationResolution.ResolvedNoCommit);
            return StateFailure(launch, conflictTrace, StateConflictStage.AcceptanceRecovery,
                RetainedStateTransactionCodes.Conflict, ActionHostStatus.StateConflict);
        }
        var inlineProjectionUnavailable = !TryBuildInlineMap(
            policy,
            snapshot,
            projection,
            out var map);

        conflictTrace?.BeginReconciliationStep();
        var ownershipResult = await RestrictedStateService
            .RenewRetainedStateOwnershipAsync(
                state,
                candidate,
                prior: null,
                observation.Records,
                journal.ReconciliationToken)
            .ConfigureAwait(false);
        using var ownership = ownershipResult.Value;
        if (!ownershipResult.Succeeded || ownership is null)
        {
            admittedAcceptance.Resolve(
                StateOwnerResolution(ownershipResult.Code));
            return StateFailure(launch, conflictTrace, StateConflictStage.PublicationOwnership,
                ownershipResult.Code, OwnershipStatus(ownershipResult.Code), StateReconciliationStage.AcceptanceOwnership);
        }

        conflictTrace?.BeginReconciliationStep();
        var preparationResult = await RestrictedStateService
            .PrepareRetainedStateAcceptanceAsync(
                state,
                ownership,
                receipt,
                journal.ReconciliationToken)
            .ConfigureAwait(false);
        using var preparation = preparationResult.Value;
        if (!preparationResult.Succeeded || preparation is null ||
            !PublicationRecoveryPersistence.TryCreateAcceptanceRecoveryWrite(
                preparation,
                stickyReadback,
                out _,
                out var recoveryWrite) ||
            recoveryWrite is null)
        {
            admittedAcceptance.Resolve(
                StateOwnerResolution(preparationResult.Code));
            return StateFailure(launch, conflictTrace, StateConflictStage.RecoveryAcceptance,
                preparationResult.Code, AcceptancePreparationStatus(preparationResult.Code), StateReconciliationStage.AcceptancePrepare);
        }

        conflictTrace?.BeginReconciliationStep();
        var attemptResult = await RestrictedStateService
            .PrepareRetainedOpaqueWriteAsync(
                state,
                preparation.Ownership,
                recoveryWrite,
                journal.ReconciliationToken)
            .ConfigureAwait(false);
        using var attempt = attemptResult.Value;
        if (!attemptResult.Succeeded || attempt is null)
        {
            admittedAcceptance.Resolve(
                StateOwnerResolution(attemptResult.Code));
            return StateFailure(launch, conflictTrace, StateConflictStage.AcceptanceRecovery,
                attemptResult.Code, P5WriteStatus(attemptResult.Code), StateReconciliationStage.AcceptanceRecoveryPrepare);
        }

        conflictTrace?.BeginReconciliationStep();
        var persistedResult = await RestrictedStateService
            .PersistPreparedRetainedOpaqueWriteAsync(
                state,
                attempt,
                journal.ReconciliationToken)
            .ConfigureAwait(false);
        using var recoveryRecord = persistedResult.Value;
        if (!persistedResult.Succeeded || recoveryRecord is null)
        {
            admittedAcceptance.Resolve(
                StateOwnerResolution(persistedResult.Code));
            return StateFailure(launch, conflictTrace, StateConflictStage.AcceptanceRecovery,
                persistedResult.Code, P5WriteStatus(persistedResult.Code), StateReconciliationStage.AcceptanceRecoveryPersist);
        }

        using var extraction = PublicationRecoveryPersistence
            .CreateAcceptanceRecoveryExtraction(state, recoveryRecord).Value;
        if (extraction is null)
        {
            admittedAcceptance.Resolve(
                ActionHostOperationResolution.ResolvedCommitted);
            return StateFailure(launch, conflictTrace, StateConflictStage.AcceptanceRecovery,
                RetainedStateTransactionCodes.Conflict, ActionHostStatus.StateConflict);
        }

        conflictTrace?.BeginReconciliationStep();
        var durabilityResult = await RestrictedStateService
            .BindRetainedStateAcceptanceRecoveryAsync(
                state,
                preparation,
                extraction,
                journal.ReconciliationToken)
            .ConfigureAwait(false);
        using var durability = durabilityResult.Value;
        if (!durabilityResult.Succeeded || durability is null)
        {
            admittedAcceptance.Resolve(
                StateOwnerResolution(durabilityResult.Code));
            return StateFailure(launch, conflictTrace, StateConflictStage.AcceptanceRecovery,
                durabilityResult.Code, AcceptancePreparationStatus(durabilityResult.Code), StateReconciliationStage.AcceptanceRecoveryBind);
        }

        conflictTrace?.BeginReconciliationStep();
        var predecessorCode = await RestrictedStateService
            .ReconcileRetainedStateAcceptancePredecessorAsync(
                state,
                preparation,
                durability,
                journal.ReconciliationToken)
            .ConfigureAwait(false);
        for (var attemptIndex = 0;
            attemptIndex < 4 && StringComparer.Ordinal.Equals(
                predecessorCode,
                RetainedStateTransactionCodes.OutcomeUnknown);
            attemptIndex++)
        {
            conflictTrace?.BeginReconciliationStep();
            predecessorCode = await RestrictedStateService
                .ReconcileRetainedStateAcceptancePredecessorAsync(
                    state,
                    preparation,
                    durability,
                    journal.ReconciliationToken)
                .ConfigureAwait(false);
        }

        if (!StringComparer.Ordinal.Equals(
                predecessorCode,
                RetainedStateTransactionCodes.Ready))
        {
            admittedAcceptance.Resolve(
                StateOwnerResolution(predecessorCode));
            return StateFailure(launch, conflictTrace, StateConflictStage.AcceptancePredecessor,
                predecessorCode, AcceptancePersistenceStatus(predecessorCode), StateReconciliationStage.AcceptancePredecessor);
        }

        var allP5 = observation.Records.Add(recoveryRecord);
        conflictTrace?.BeginReconciliationStep();
        var finalOwnershipResult = await RestrictedStateService
            .RenewRetainedStateOwnershipAsync(
                state,
                candidate,
                prior: null,
                allP5,
                journal.ReconciliationToken)
            .ConfigureAwait(false);
        using var finalOwnership = finalOwnershipResult.Value;
        if (!finalOwnershipResult.Succeeded || finalOwnership is null)
        {
            admittedAcceptance.Resolve(
                StateOwnerResolution(finalOwnershipResult.Code));
            return StateFailure(launch, conflictTrace, StateConflictStage.PublicationOwnership,
                finalOwnershipResult.Code, OwnershipStatus(finalOwnershipResult.Code), StateReconciliationStage.AcceptanceFinalOwnership);
        }

        conflictTrace?.BeginReconciliationStep();
        var exact = await RevalidateAsync(
                invocation,
                launch,
                journal.ReconciliationToken)
            .ConfigureAwait(false);
        if (!exact.MayMutate)
        {
            admittedAcceptance.Resolve(
                ActionHostOperationResolution.ResolvedCommitted);
            var status = exact.Status is ExactHeadRevalidationStatus.HeadChanged or
                ExactHeadRevalidationStatus.PullRequestIneligible or
                ExactHeadRevalidationStatus.PullRequestMissing
                    ? ActionHostStatus.StaleHead
                    : ActionHostStatus.OutcomeAmbiguous;
            if (status == ActionHostStatus.OutcomeAmbiguous)
            {
                conflictTrace?.NoteReconciliation(exact.Status switch
                {
                    ExactHeadRevalidationStatus.Cancelled => StateReconciliationDetail.ExactHeadCancelled,
                    ExactHeadRevalidationStatus.InvalidResponse => StateReconciliationDetail.ExactHeadInvalid,
                    ExactHeadRevalidationStatus.Unauthorized or ExactHeadRevalidationStatus.Forbidden =>
                        StateReconciliationDetail.ExactHeadDenied,
                    ExactHeadRevalidationStatus.RateLimited => StateReconciliationDetail.ExactHeadRateLimited,
                    ExactHeadRevalidationStatus.DeadlineExceeded => StateReconciliationDetail.ExactHeadDeadline,
                    ExactHeadRevalidationStatus.TransportFailure => StateReconciliationDetail.ExactHeadTransport,
                    _ => StateReconciliationDetail.ExactHeadUnavailable,
                });
                conflictTrace?.RecordReconciliation(StateReconciliationStage.AcceptanceExactHead);
            }
            return Failure(launch, status);
        }

        conflictTrace?.BeginReconciliationStep();
        var evidenceResult = await RestrictedStateService
            .CreateRetainedStateAcceptanceEvidenceAsync(
                state,
                preparation,
                durability,
                finalOwnership,
                exact,
                journal.ReconciliationToken)
            .ConfigureAwait(false);
        using var evidence = evidenceResult.Value;
        if (!evidenceResult.Succeeded || evidence is null)
        {
            admittedAcceptance.Resolve(
                StateOwnerResolution(evidenceResult.Code));
            return StateFailure(launch, conflictTrace, StateConflictStage.AcceptanceEvidence,
                evidenceResult.Code, AcceptancePreparationStatus(evidenceResult.Code), StateReconciliationStage.AcceptanceEvidence);
        }

        conflictTrace?.BeginReconciliationStep();
        var acceptedResult = await RestrictedStateService
            .AcceptRetainedStateAsync(
                state,
                evidence,
                journal.ReconciliationToken)
            .ConfigureAwait(false);
        var acceptance = acceptedResult.Value;
        if (!acceptedResult.Succeeded || acceptance is null)
        {
            admittedAcceptance.Resolve(
                StateOwnerResolution(acceptedResult.Code));
            conflictTrace?.AttributeReconciliationCancellation(journal.ReconciliationDeadline);
            return StateFailure(launch, conflictTrace, StateConflictStage.AcceptancePersistence,
                acceptedResult.Code, AcceptancePersistenceStatus(acceptedResult.Code), StateReconciliationStage.AcceptanceReceipt);
        }

        admittedAcceptance.Resolve(
            StateOwnerResolution(acceptedResult.Code));
        journal.RecordTransactionAdvance();

        return await FinishAcceptedAsync(
                launch,
                invocation,
                policy,
                snapshot,
                state,
                scope,
                acceptance,
                candidate.Prepared.Header.ObjectIdentity,
                projection,
                map,
                receipt,
                inlineProjectionUnavailable: inlineProjectionUnavailable,
                callerCancellationToken: callerCancellationToken)
            .ConfigureAwait(false);
    }

    private static ActionHostCompletion StateFailure(ActionHostLaunchContract launch, StateConflictTrace? conflictTrace,
        StateConflictStage stage, string code, ActionHostStatus status,
        StateReconciliationStage reconciliationStage = StateReconciliationStage.Unclassified)
    {
        if (status == ActionHostStatus.StateConflict)
            conflictTrace?.RecordCode(stage, code, reconciliationStage);
        if (status == ActionHostStatus.OutcomeAmbiguous)
            conflictTrace?.RecordReconciliation(
                code == RetainedStateTransactionCodes.Cancelled ? StateReconciliationStage.OwnedCancellation :
                reconciliationStage != StateReconciliationStage.Unclassified ? reconciliationStage :
                stage switch
                {
                    StateConflictStage.RecoveryCleanup => StateReconciliationStage.RecoveryCleanup,
                    StateConflictStage.RecoveryIntent => StateReconciliationStage.RecoveryIntent,
                    _ => StateReconciliationStage.Unclassified,
                });
        return Failure(launch, status);
    }

    private ActionHostCompletion CancellationFailure(ActionHostLaunchContract launch, StateConflictTrace? conflictTrace)
    {
        var status = journal.CancellationStatus;
        if (status == ActionHostStatus.OutcomeAmbiguous)
            conflictTrace?.RecordReconciliation(StateReconciliationStage.OwnedCancellation);
        return Failure(launch, status);
    }

    private async Task<ActionHostCompletion> ReturnCommittedAsync(
        ActionHostLaunchContract launch,
        ActionHostAuthorizer.AuthorizedInvocation invocation,
        ActionHostTrustedPolicy policy,
        BoundedReviewedSnapshotLease snapshot,
        AuthorizedAcceptedStateRestoreContext state,
        R4PublicationScopeV1 scope,
        PublicationRecoveryEvaluation evaluation,
        CancellationToken callerCancellationToken)
    {
        var observation = evaluation.Observation;
        var receipt = evaluation.ExactReadbackReceipt;
        var inventory = observation?.Inventory;
        if (observation is null || inventory is null || receipt is null)
        {
            return Failure(launch, ActionHostStatus.StateConflict);
        }

        var matched = observation.MatchedAcceptance;
        var candidateIdentity = matched?.CandidateObjectIdentity ??
            inventory.CurrentAcceptanceCandidateObjectIdentity;
        var expectedAcceptance = inventory.CurrentAcceptance;
        var expectedReceipt = matched?.Receipt ??
            inventory.CurrentAcceptancePublicationReceipt;
        if (candidateIdentity is null ||
            expectedAcceptance is null ||
            expectedReceipt is null ||
            !LineageValidation.IsSha256(candidateIdentity) ||
            !PublicationReceiptMatcher.AreDurablyEqual(
                expectedReceipt,
                receipt) ||
            matched is not null &&
            (!StringComparer.Ordinal.Equals(
                    matched.CandidateObjectIdentity,
                    candidateIdentity) ||
                !StringComparer.Ordinal.Equals(
                    matched.LogicalGenerationIdentity,
                    expectedAcceptance.LogicalGenerationIdentity) ||
                !StringComparer.Ordinal.Equals(
                    matched.AcceptanceReceiptIdentity,
                    expectedAcceptance.AcceptanceReceiptIdentity)))
        {
            return Failure(launch, ActionHostStatus.StateConflict);
        }

        var acceptedResult = await RestrictedStateService
            .RecoverVerifiedRetainedStateAcceptanceAsync(
                state,
                journal.ReconciliationToken)
            .ConfigureAwait(false);
        var acceptance = acceptedResult.Value;
        if (!acceptedResult.Succeeded || acceptance is null ||
            !StringComparer.Ordinal.Equals(
                acceptance.LogicalGenerationIdentity,
                expectedAcceptance.LogicalGenerationIdentity) ||
            !StringComparer.Ordinal.Equals(
                acceptance.AcceptanceReceiptIdentity,
                expectedAcceptance.AcceptanceReceiptIdentity) ||
            !RestrictedStateService.TryGetCurrentReviewProjection(
                state,
                acceptance,
                out var projection) ||
            projection is null)
        {
            return Failure(launch, ActionHostStatus.StateConflict);
        }
        var inlineProjectionUnavailable = !TryBuildInlineMap(
            policy,
            snapshot,
            projection,
            out var map);

        return await FinishAcceptedAsync(
                launch,
                invocation,
                policy,
                snapshot,
                state,
                scope,
                acceptance,
                candidateIdentity,
                projection,
                map,
                receipt,
                evaluation,
                inlineProjectionUnavailable,
                callerCancellationToken)
            .ConfigureAwait(false);
    }

    private async Task<ActionHostCompletion> FinishAcceptedAsync(
        ActionHostLaunchContract launch,
        ActionHostAuthorizer.AuthorizedInvocation invocation,
        ActionHostTrustedPolicy policy,
        BoundedReviewedSnapshotLease snapshot,
        AuthorizedAcceptedStateRestoreContext state,
        R4PublicationScopeV1 scope,
        VerifiedRetainedStateAcceptance acceptance,
        string candidateIdentity,
        RetainedStateCurrentReviewProjection projection,
        InlineCandidateMap? map,
        StickyCommentPublisher.StickyPublicationReceipt receipt,
        PublicationRecoveryEvaluation? existingEvaluation = null,
        bool inlineProjectionUnavailable = false,
        CancellationToken callerCancellationToken = default)
    {
        var inlineWarning = inlineProjectionUnavailable;
        if (map is { Candidates.Length: > 0 })
        {
            if (!journal.TryBeginBusinessOperation(
                    ActionHostOperationKind.InlinePublication,
                    callerCancellationToken,
                    out var inlineOperation))
            {
                inlineWarning = true;
            }
            else
            {
                using var admittedInline = inlineOperation!;
                var transaction = new PostAcceptanceInlineTransactionIdentity(
                    invocation.PullRequest.RepositoryId,
                    invocation.PullRequest.Number,
                    invocation.PullRequest.HeadSha,
                    receipt.Operation,
                    receipt.RepositoryId,
                    receipt.PullRequestNumber,
                    receipt.CommentId,
                    receipt.CommentUrl,
                    receipt.ScopeSha256,
                    receipt.BodySha256,
                    receipt.HeadSha,
                    candidateIdentity,
                    acceptance.LogicalGenerationIdentity,
                    acceptance.AcceptanceReceiptIdentity,
                    policy.PolicySha256,
                    policy.PayloadSha256,
                    policy.BuildDiscriminator,
                    snapshot.Identities.DiffSha256,
                    ComputeMapIdentity(map));
                var authorization = MintPostAcceptanceInlineAuthorization(
                    invocation,
                    launch.Inputs.GitHubToken!,
                    revalidationFactory,
                    policy,
                    snapshot,
                    scope,
                    acceptance,
                    candidateIdentity,
                    receipt,
                    map);
                var request = PostAcceptanceInlineRequest.Create(
                    PostAcceptanceIssuer,
                    authorization,
                    transaction,
                    map,
                    journal.ReconciliationToken);
                if (inlineHook is null)
                {
                    inlineWarning = true;
                }
                else
                {
                    try
                    {
                        var result = await inlineHook.PublishAsync(
                                request,
                                callerCancellationToken)
                            .ConfigureAwait(false);
                        inlineWarning = result !=
                                ActionHostInlineHookResult.Complete ||
                            !authorization.WasConsumed;
                    }
                    catch (Exception exception) when (IsNonFatal(exception))
                    {
                        inlineWarning = true;
                    }
                }
            }
        }

        try
        {
            if (journal.TryBeginBusinessOperation(
                    ActionHostOperationKind.Cleanup,
                    callerCancellationToken,
                    out var cleanupOperation))
            {
                using var admittedCleanup = cleanupOperation!;
                var cleanupResolution =
                    ActionHostOperationResolution.ResolvedNoCommit;
                if (existingEvaluation is not null)
                {
                    var historicalCleanup = await PublicationRecoveryService
                        .CleanupHistoricalRecoveryRecordsAsync(
                            invocation,
                            state,
                            existingEvaluation,
                            journal.ReconciliationToken)
                        .ConfigureAwait(false);
                    cleanupResolution = MergeResolution(
                        cleanupResolution,
                        StateOwnerResolution(historicalCleanup.Code));
                }
                else
                {
                    using var terminal = await new PublicationRecoveryService(
                            publisher)
                        .ClassifyBeforeProviderAsync(
                            launch.Inputs.GitHubToken!,
                            invocation,
                            scope,
                            state,
                            journal.ReconciliationToken)
                        .ConfigureAwait(false);
                    if (terminal.Decision.Action ==
                        PublicationRecoveryAction.ReturnCommitted)
                    {
                        var historicalCleanup = await PublicationRecoveryService
                            .CleanupHistoricalRecoveryRecordsAsync(
                                invocation,
                                state,
                                terminal,
                                journal.ReconciliationToken)
                            .ConfigureAwait(false);
                        cleanupResolution = MergeResolution(
                            cleanupResolution,
                            StateOwnerResolution(historicalCleanup.Code));
                    }
                }

                var cleanupPlan = await RestrictedStateService
                    .PlanRetainedStateCleanupAsync(
                        state,
                        acceptance,
                        journal.ReconciliationToken)
                    .ConfigureAwait(false);
                using var cleanupAuthorization = cleanupPlan.Value;
                if (cleanupPlan.Succeeded && cleanupAuthorization is not null)
                {
                    var semanticExpiry = checked(
                        timeProvider.GetUtcNow().ToUnixTimeSeconds() +
                        StateRetentionRequirements.ScopedPlatformRequestSeconds);
                    var cleanup = await RestrictedStateService
                        .CleanupRetainedStateAsync(
                            state,
                            new RetainedStateCleanupRequest(
                                acceptance,
                                cleanupAuthorization,
                                semanticExpiry),
                            journal.ReconciliationToken)
                        .ConfigureAwait(false);
                    cleanupResolution = MergeResolution(
                        cleanupResolution,
                        StateOwnerResolution(cleanup.Code));
                }

                admittedCleanup.Resolve(cleanupResolution);
            }
        }
        catch (OperationCanceledException) when (journal.ReconciliationToken.IsCancellationRequested)
        {
            // Acceptance is durable; optional cleanup expiry cannot revoke it.
        }

        return Success(
            launch,
            inlineWarning
                ? ActionHostStatus.ReviewedWithInlineWarnings
                : ActionHostStatus.Reviewed,
            receipt,
            projection.FindingCount);
    }

    private static bool TryBuildInlineMap(
        ActionHostTrustedPolicy policy,
        BoundedReviewedSnapshotLease snapshot,
        RetainedStateCurrentReviewProjection projection,
        out InlineCandidateMap? map)
    {
        map = null;
        if (policy.PublicationMode == ActionHostPublicationMode.Sticky)
        {
            return true;
        }

        if (!projection.HasCompleteFindings || projection.ReviewedIdentity != snapshot.Snapshot.Identity ||
            !InlineDiffCoordinates.TryCreate(
                snapshot.Snapshot,
                snapshot.Identities,
                out var coordinates) ||
            coordinates is null)
        {
            return false;
        }

        try
        {
            map = InlineCandidateMapper.Map(
                policy,
                projection.OrderedFindings,
                coordinates);
            return true;
        }
        catch (ArgumentException)
        {
            return false;
        }
    }

    private Task<ExactHeadRevalidationResult> RevalidateAsync(
        ActionHostAuthorizer.AuthorizedInvocation invocation,
        ActionHostLaunchContract launch,
        CancellationToken cancellationToken) =>
        ExactHeadRevalidator.RevalidateAsync(
            invocation.PullRequest,
            launch.Inputs.GitHubToken!,
            revalidationFactory,
            cancellationToken);

    private ActionHostStatus RevalidationStatus(ExactHeadRevalidationStatus status) =>
        RevalidationStatus(status, journal.CancellationStatus);

    internal static ActionHostStatus RevalidationStatus(
        ExactHeadRevalidationStatus status, ActionHostStatus cancellationStatus) => status switch
        {
            ExactHeadRevalidationStatus.Exact =>
                ActionHostStatus.InternalFailure,
            ExactHeadRevalidationStatus.HeadChanged or
            ExactHeadRevalidationStatus.PullRequestIneligible or
            ExactHeadRevalidationStatus.PullRequestMissing =>
                ActionHostStatus.StaleHead,
            ExactHeadRevalidationStatus.Unauthorized or
            ExactHeadRevalidationStatus.Forbidden =>
                ActionHostStatus.AuthorizationFailed,
            ExactHeadRevalidationStatus.RateLimited or
            ExactHeadRevalidationStatus.UpstreamUnavailable or
            ExactHeadRevalidationStatus.InvalidResponse or
            ExactHeadRevalidationStatus.TransportFailure or
            ExactHeadRevalidationStatus.DeadlineExceeded =>
                ActionHostStatus.SnapshotIncomplete,
            ExactHeadRevalidationStatus.Cancelled =>
                cancellationStatus,
            _ => ActionHostStatus.InternalFailure,
        };

    private static ActionHostOperationResolution StateOwnerResolution(
        string code) => code switch
        {
            RetainedStateTransactionCodes.OutcomeUnknown =>
                ActionHostOperationResolution.Unresolved,
            RetainedStateTransactionCodes.Ready or
            RetainedStateTransactionCodes.Prepared or
            RetainedStateTransactionCodes.Persisted or
            RetainedStateTransactionCodes.Owned or
            RetainedStateTransactionCodes.Accepted =>
                ActionHostOperationResolution.ResolvedCommitted,
            _ => ActionHostOperationResolution.ResolvedNoCommit,
        };

    private static ActionHostOperationResolution StickyOwnerResolution(
        BoundedGitHubPublisherOutcome outcome) => outcome switch
        {
            BoundedGitHubPublisherOutcome.WrittenAndReadBack =>
                ActionHostOperationResolution.ResolvedCommitted,
            BoundedGitHubPublisherOutcome.KnownNotWritten or
            BoundedGitHubPublisherOutcome.CancelledBeforeSend or
            BoundedGitHubPublisherOutcome.AuthorizationOrValidationFailure =>
                ActionHostOperationResolution.ResolvedNoCommit,
            BoundedGitHubPublisherOutcome.OutcomeUnknown =>
                ActionHostOperationResolution.Unresolved,
            _ => ActionHostOperationResolution.Unresolved,
        };

    private static ActionHostOperationResolution MergeResolution(
        ActionHostOperationResolution current,
        ActionHostOperationResolution next) =>
        current == ActionHostOperationResolution.Unresolved ||
        next == ActionHostOperationResolution.Unresolved
            ? ActionHostOperationResolution.Unresolved
            : current == ActionHostOperationResolution.ResolvedCommitted ||
                next == ActionHostOperationResolution.ResolvedCommitted
                ? ActionHostOperationResolution.ResolvedCommitted
                : ActionHostOperationResolution.ResolvedNoCommit;

    private ActionHostStatus AgentFailureStatus(AgentRunOutcome outcome)
    {
        var code = outcome.Diagnostic?.Code;
        if (StringComparer.Ordinal.Equals(code, AgentFailureCodes.Cancelled))
        {
            return journal.CancellationStatus;
        }

        return code is AgentFailureCodes.ChatFailed or
            AgentFailureCodes.DeadlineExceeded
            ? ActionHostStatus.ProviderFailed
            : ActionHostStatus.AgentResultInvalid;
    }

    private ActionHostStatus CandidatePreparationStatus(string code) =>
        code switch
        {
            RetainedStateTransactionCodes.Conflict or
            RetainedStateTransactionCodes.Stale or
            RetainedStateTransactionCodes.RetentionFailed or
            RetainedStateTransactionCodes.CleanupDebt =>
                ActionHostStatus.StateConflict,
            RetainedStateTransactionCodes.OutcomeUnknown =>
                ActionHostStatus.OutcomeAmbiguous,
            RetainedStateTransactionCodes.Cancelled =>
                journal.CancellationStatus,
            RetainedStateTransactionCodes.AccessDenied or
            RetainedStateTransactionCodes.Invalid or
            RetainedStateTransactionCodes.KeyUnavailable or
            RetainedStateTransactionCodes.Ready or
            RetainedStateTransactionCodes.Prepared or
            RetainedStateTransactionCodes.Persisted or
            RetainedStateTransactionCodes.Owned or
            RetainedStateTransactionCodes.Accepted =>
                ActionHostStatus.InternalFailure,
            _ => ActionHostStatus.InternalFailure,
        };

    private ActionHostStatus CandidatePersistenceStatus(string code) =>
        code switch
        {
            RetainedStateTransactionCodes.Conflict or
            RetainedStateTransactionCodes.Stale or
            RetainedStateTransactionCodes.RetentionFailed or
            RetainedStateTransactionCodes.CleanupDebt =>
                ActionHostStatus.StateConflict,
            RetainedStateTransactionCodes.OutcomeUnknown =>
                ActionHostStatus.OutcomeAmbiguous,
            RetainedStateTransactionCodes.Cancelled =>
                journal.CancellationStatus,
            RetainedStateTransactionCodes.AccessDenied or
            RetainedStateTransactionCodes.Invalid or
            RetainedStateTransactionCodes.KeyUnavailable or
            RetainedStateTransactionCodes.Ready or
            RetainedStateTransactionCodes.Prepared or
            RetainedStateTransactionCodes.Persisted or
            RetainedStateTransactionCodes.Owned or
            RetainedStateTransactionCodes.Accepted =>
                ActionHostStatus.InternalFailure,
            _ => ActionHostStatus.InternalFailure,
        };

    private ActionHostStatus OwnershipStatus(string code) => code switch
    {
        RetainedStateTransactionCodes.Conflict or
        RetainedStateTransactionCodes.Stale or
        RetainedStateTransactionCodes.RetentionFailed or
        RetainedStateTransactionCodes.CleanupDebt =>
            ActionHostStatus.StateConflict,
        RetainedStateTransactionCodes.OutcomeUnknown =>
            ActionHostStatus.OutcomeAmbiguous,
        RetainedStateTransactionCodes.Cancelled =>
            journal.CancellationStatus,
        RetainedStateTransactionCodes.AccessDenied or
        RetainedStateTransactionCodes.Invalid or
        RetainedStateTransactionCodes.KeyUnavailable or
        RetainedStateTransactionCodes.Ready or
        RetainedStateTransactionCodes.Prepared or
        RetainedStateTransactionCodes.Persisted or
        RetainedStateTransactionCodes.Owned or
        RetainedStateTransactionCodes.Accepted =>
            ActionHostStatus.InternalFailure,
        _ => ActionHostStatus.InternalFailure,
    };

    private ActionHostStatus P5WriteStatus(string code) => code switch
    {
        RetainedStateTransactionCodes.Conflict or
        RetainedStateTransactionCodes.Stale or
        RetainedStateTransactionCodes.RetentionFailed or
        RetainedStateTransactionCodes.CleanupDebt =>
            ActionHostStatus.StateConflict,
        RetainedStateTransactionCodes.OutcomeUnknown =>
            ActionHostStatus.OutcomeAmbiguous,
        RetainedStateTransactionCodes.Cancelled =>
            journal.CancellationStatus,
        RetainedStateTransactionCodes.AccessDenied or
        RetainedStateTransactionCodes.Invalid or
        RetainedStateTransactionCodes.KeyUnavailable or
        RetainedStateTransactionCodes.Ready or
        RetainedStateTransactionCodes.Prepared or
        RetainedStateTransactionCodes.Persisted or
        RetainedStateTransactionCodes.Owned or
        RetainedStateTransactionCodes.Accepted =>
            ActionHostStatus.InternalFailure,
        _ => ActionHostStatus.InternalFailure,
    };

    private ActionHostStatus AcceptancePreparationStatus(string code) =>
        code switch
        {
            RetainedStateTransactionCodes.Conflict or
            RetainedStateTransactionCodes.Stale or
            RetainedStateTransactionCodes.RetentionFailed or
            RetainedStateTransactionCodes.CleanupDebt =>
                ActionHostStatus.StateConflict,
            RetainedStateTransactionCodes.OutcomeUnknown =>
                ActionHostStatus.OutcomeAmbiguous,
            RetainedStateTransactionCodes.Cancelled =>
                journal.CancellationStatus,
            RetainedStateTransactionCodes.AccessDenied or
            RetainedStateTransactionCodes.Invalid or
            RetainedStateTransactionCodes.KeyUnavailable or
            RetainedStateTransactionCodes.Ready or
            RetainedStateTransactionCodes.Prepared or
            RetainedStateTransactionCodes.Persisted or
            RetainedStateTransactionCodes.Owned or
            RetainedStateTransactionCodes.Accepted =>
                ActionHostStatus.InternalFailure,
            _ => ActionHostStatus.InternalFailure,
        };

    private ActionHostStatus AcceptancePersistenceStatus(string code) =>
        code switch
        {
            RetainedStateTransactionCodes.Conflict or
            RetainedStateTransactionCodes.Stale or
            RetainedStateTransactionCodes.RetentionFailed or
            RetainedStateTransactionCodes.CleanupDebt =>
                ActionHostStatus.StateConflict,
            RetainedStateTransactionCodes.OutcomeUnknown =>
                ActionHostStatus.OutcomeAmbiguous,
            RetainedStateTransactionCodes.Cancelled =>
                journal.CancellationStatus,
            RetainedStateTransactionCodes.AccessDenied or
            RetainedStateTransactionCodes.Invalid or
            RetainedStateTransactionCodes.KeyUnavailable or
            RetainedStateTransactionCodes.Ready or
            RetainedStateTransactionCodes.Prepared or
            RetainedStateTransactionCodes.Persisted or
            RetainedStateTransactionCodes.Owned or
            RetainedStateTransactionCodes.Accepted =>
                ActionHostStatus.InternalFailure,
            _ => ActionHostStatus.InternalFailure,
        };

    private ActionHostStatus CleanupStatus(string code) => code switch
    {
        RetainedStateTransactionCodes.Conflict or
        RetainedStateTransactionCodes.Stale or
        RetainedStateTransactionCodes.RetentionFailed or
        RetainedStateTransactionCodes.CleanupDebt =>
            ActionHostStatus.StateConflict,
        RetainedStateTransactionCodes.OutcomeUnknown =>
            ActionHostStatus.OutcomeAmbiguous,
        RetainedStateTransactionCodes.Cancelled =>
            journal.CancellationStatus,
        RetainedStateTransactionCodes.AccessDenied or
        RetainedStateTransactionCodes.Invalid or
        RetainedStateTransactionCodes.KeyUnavailable or
        RetainedStateTransactionCodes.Ready or
        RetainedStateTransactionCodes.Prepared or
        RetainedStateTransactionCodes.Persisted or
        RetainedStateTransactionCodes.Owned or
        RetainedStateTransactionCodes.Accepted =>
            ActionHostStatus.InternalFailure,
        _ => ActionHostStatus.InternalFailure,
    };

    private static ActionHostStatus DurablePublicationFailureStatus(
        StickyPublicationReason? reason) => reason switch
        {
            StickyPublicationReason.AuthorizationDenied =>
                ActionHostStatus.AuthorizationFailed,
            StickyPublicationReason.AdmissionInvalid or
            StickyPublicationReason.DiscoveryIncomplete or
            StickyPublicationReason.TargetConflict =>
                ActionHostStatus.StickyPublicationFailed,
            _ => ActionHostStatus.InternalFailure,
        };

    private static ActionHostCompletion Failure(
        ActionHostLaunchContract launch,
        ActionHostStatus status)
    {
        var disposition = status == ActionHostStatus.StateConflict
            ? ActionHostStateDisposition.Conflict
            : ActionHostStateDisposition.NotCommitted;
        if (!ActionHostStepSummary.TryCreate(
                reviewedSha: null,
                publicationUrl: null,
                findingCount: null,
                disposition,
                out var summary) ||
            summary is null)
        {
            throw new InvalidOperationException();
        }

        var annotations = new List<ActionHostAnnotation>();
        if (ActionHostStatusRules.TryClassify(
                status,
                out _,
                out _,
                out var annotationCode) &&
            annotationCode is { } code &&
            ActionHostAnnotation.TryCreate(code, out var annotation) &&
            annotation is not null)
        {
            annotations.Add(annotation);
        }

        if (!ActionHostCompletion.TryCreate(
                launch.BuildDiscriminator,
                status,
                summary,
                annotations,
                out var completion) ||
            completion is null)
        {
            throw new InvalidOperationException();
        }

        return completion;
    }

    private static ActionHostCompletion Success(
        ActionHostLaunchContract launch,
        ActionHostStatus status,
        StickyCommentPublisher.StickyPublicationReceipt receipt,
        int findingCount)
    {
        if (!ActionHostStepSummary.TryCreate(
                receipt.HeadSha,
                receipt.CommentUrl,
                findingCount,
                ActionHostStateDisposition.Accepted,
                out var summary) ||
            summary is null)
        {
            throw new InvalidOperationException();
        }

        var annotations = new List<ActionHostAnnotation>();
        if (status == ActionHostStatus.ReviewedWithInlineWarnings &&
            ActionHostAnnotation.TryCreate(
                ActionHostAnnotationCode.InlinePublicationIncomplete,
                out var annotation) &&
            annotation is not null)
        {
            annotations.Add(annotation);
        }

        if (!ActionHostCompletion.TryCreate(
                launch.BuildDiscriminator,
                status,
                summary,
                annotations,
                out var completion) ||
            completion is null)
        {
            throw new InvalidOperationException();
        }

        return completion;
    }

    private static bool IsNonFatal(Exception exception) =>
        exception is not OutOfMemoryException and
        not StackOverflowException and
        not AccessViolationException;

    private sealed record PostAcceptanceInlineTransactionIdentity(
        long RepositoryId,
        long PullRequestNumber,
        string ReviewedHeadSha,
        StickyPublicationOperation StickyOperation,
        long StickyRepositoryId,
        long StickyPullRequestNumber,
        long CommentId,
        string CommentUrl,
        string ScopeSha256,
        string BodySha256,
        string StickyHeadSha,
        string CandidateIdentity,
        string LogicalGenerationIdentity,
        string AcceptanceIdentity,
        string PolicySha256,
        string PayloadSha256,
        string BuildDiscriminator,
        string DiffSha256,
        string MapSha256);

    internal sealed class PostAcceptanceInlineRequest
    {
        private readonly PostAcceptanceInlineAuthorization authorization;
        private readonly PostAcceptanceInlineTransactionIdentity transaction;

        private PostAcceptanceInlineRequest(
            PostAcceptanceInlineAuthorization authorization,
            PostAcceptanceInlineTransactionIdentity transaction,
            InlineCandidateMap candidateMap,
            CancellationToken reconciliationToken)
        {
            this.authorization = authorization;
            this.transaction = transaction;
            CandidateMap = candidateMap;
            ReconciliationToken = reconciliationToken;
        }

        internal static PostAcceptanceInlineRequest Create(
            object issuer,
            object authorization,
            object transaction,
            InlineCandidateMap candidateMap,
            CancellationToken reconciliationToken = default)
        {
            if (!ReferenceEquals(issuer, PostAcceptanceIssuer) ||
                authorization is not PostAcceptanceInlineAuthorization issued ||
                transaction is not PostAcceptanceInlineTransactionIdentity bound)
            {
                throw new InvalidOperationException();
            }

            return new(issued, bound, candidateMap, reconciliationToken);
        }

        internal InlineCandidateMap CandidateMap { get; }

        internal CancellationToken ReconciliationToken { get; }

        internal bool TryConsume(
            out PostAcceptanceInlineOperation? operation) =>
            authorization.TryConsume(transaction, CandidateMap, out operation);
    }

    internal sealed class PostAcceptanceInlineOperation
    {
        private PostAcceptanceInlineOperation(
            ActionHostGitHubToken token,
            ActionHostAuthorizer.AuthorizedInvocation invocation,
            IActionHostReviewedSnapshotTransportFactory revalidationFactory,
            InlineCandidateMap candidateMap)
        {
            Token = token;
            Invocation = invocation;
            RevalidationFactory = revalidationFactory;
            CandidateMap = candidateMap;
        }

        internal ActionHostGitHubToken Token { get; }

        internal ActionHostAuthorizer.AuthorizedInvocation Invocation { get; }

        internal IActionHostReviewedSnapshotTransportFactory
            RevalidationFactory { get; }

        internal InlineCandidateMap CandidateMap { get; }

        internal static PostAcceptanceInlineOperation Create(
            object issuer,
            ActionHostGitHubToken token,
            ActionHostAuthorizer.AuthorizedInvocation invocation,
            IActionHostReviewedSnapshotTransportFactory revalidationFactory,
            InlineCandidateMap candidateMap)
        {
            if (!ReferenceEquals(issuer, PostAcceptanceIssuer))
            {
                throw new InvalidOperationException();
            }

            return new(token, invocation, revalidationFactory, candidateMap);
        }
    }

    private sealed class PostAcceptanceInlineAuthorization
    {
        private readonly PostAcceptanceInlineTransactionIdentity transaction;
        private readonly ActionHostGitHubToken token;
        private readonly ActionHostAuthorizer.AuthorizedInvocation invocation;
        private readonly IActionHostReviewedSnapshotTransportFactory
            revalidationFactory;
        private int usable = 1;
        private int consumed;

        internal PostAcceptanceInlineAuthorization(
            ActionHostAuthorizer.AuthorizedInvocation invocation,
            ActionHostGitHubToken token,
            IActionHostReviewedSnapshotTransportFactory revalidationFactory,
            ActionHostTrustedPolicy policy,
            BoundedReviewedSnapshotLease snapshot,
            R4PublicationScopeV1 scope,
            VerifiedRetainedStateAcceptance acceptance,
            string candidateIdentity,
            StickyCommentPublisher.StickyPublicationReceipt receipt,
            InlineCandidateMap map)
        {
            this.invocation = invocation ??
                throw new ArgumentNullException(nameof(invocation));
            this.token = token ?? throw new ArgumentNullException(nameof(token));
            this.revalidationFactory = revalidationFactory ??
                throw new ArgumentNullException(nameof(revalidationFactory));
            transaction = new(
                invocation.PullRequest.RepositoryId,
                invocation.PullRequest.Number,
                invocation.PullRequest.HeadSha,
                receipt.Operation,
                receipt.RepositoryId,
                receipt.PullRequestNumber,
                receipt.CommentId,
                receipt.CommentUrl,
                receipt.ScopeSha256,
                receipt.BodySha256,
                receipt.HeadSha,
                candidateIdentity,
                acceptance.LogicalGenerationIdentity,
                acceptance.AcceptanceReceiptIdentity,
                policy.PolicySha256,
                policy.PayloadSha256,
                policy.BuildDiscriminator,
                snapshot.Identities.DiffSha256,
                ComputeMapIdentity(map));

            if (!StringComparer.Ordinal.Equals(
                    transaction.ScopeSha256,
                    R4PublicationIdentityV1.ComputeScopeSha256(scope)) ||
                transaction.StickyRepositoryId != transaction.RepositoryId ||
                transaction.StickyPullRequestNumber !=
                    transaction.PullRequestNumber ||
                !StringComparer.Ordinal.Equals(
                    transaction.StickyHeadSha,
                    transaction.ReviewedHeadSha))
            {
                usable = 0;
            }
        }

        internal bool WasConsumed => Volatile.Read(ref consumed) == 1;

        internal bool TryConsume(
            PostAcceptanceInlineTransactionIdentity presented,
            InlineCandidateMap map,
            out PostAcceptanceInlineOperation? operation)
        {
            operation = null;
            var matches = presented is not null &&
                presented == transaction &&
                map is not null &&
                long.TryParse(
                    map.ReviewedIdentity.RepositoryId,
                    NumberStyles.None,
                    CultureInfo.InvariantCulture,
                    out var mapRepositoryId) &&
                mapRepositoryId == transaction.RepositoryId &&
                map.ReviewedIdentity.ReviewTarget ==
                    transaction.PullRequestNumber &&
                StringComparer.Ordinal.Equals(
                    map.ReviewedIdentity.HeadSha,
                    transaction.ReviewedHeadSha) &&
                StringComparer.Ordinal.Equals(
                    map.PolicySha256,
                    transaction.PolicySha256) &&
                StringComparer.Ordinal.Equals(
                    map.DiffSha256,
                    transaction.DiffSha256) &&
                StringComparer.Ordinal.Equals(
                    ComputeMapIdentity(map),
                    transaction.MapSha256) &&
                transaction.StickyOperation is
                    StickyPublicationOperation.Create or
                    StickyPublicationOperation.Update or
                    StickyPublicationOperation.Observed &&
                transaction.CommentId > 0 &&
                Uri.TryCreate(
                    transaction.CommentUrl,
                    UriKind.Absolute,
                    out _) &&
                LineageValidation.IsSha256(transaction.ScopeSha256) &&
                LineageValidation.IsSha256(transaction.BodySha256) &&
                LineageValidation.IsSha256(transaction.CandidateIdentity) &&
                LineageValidation.IsSha256(
                    transaction.LogicalGenerationIdentity) &&
                LineageValidation.IsSha256(transaction.AcceptanceIdentity) &&
                LineageValidation.IsSha256(transaction.PayloadSha256) &&
                !string.IsNullOrWhiteSpace(transaction.BuildDiscriminator) &&
                Interlocked.CompareExchange(ref usable, 0, 1) == 1;
            if (matches)
            {
                Volatile.Write(ref consumed, 1);
                operation = PostAcceptanceInlineOperation.Create(
                    PostAcceptanceIssuer,
                    token,
                    invocation,
                    revalidationFactory,
                    map!);
            }

            return matches;
        }
    }

    private static PostAcceptanceInlineAuthorization
        MintPostAcceptanceInlineAuthorization(
            ActionHostAuthorizer.AuthorizedInvocation invocation,
            ActionHostGitHubToken token,
            IActionHostReviewedSnapshotTransportFactory revalidationFactory,
            ActionHostTrustedPolicy policy,
            BoundedReviewedSnapshotLease snapshot,
            R4PublicationScopeV1 scope,
            VerifiedRetainedStateAcceptance acceptance,
            string candidateIdentity,
            StickyCommentPublisher.StickyPublicationReceipt receipt,
            InlineCandidateMap map)
        => new(
                invocation,
                token,
                revalidationFactory,
                policy,
                snapshot,
                scope,
                acceptance,
                candidateIdentity,
                receipt,
                map);

    private static string ComputeMapIdentity(InlineCandidateMap map)
    {
        var fields = new List<string>
        {
            map.ReviewedIdentity.RepositoryId,
            map.ReviewedIdentity.ReviewTarget.ToString(
                CultureInfo.InvariantCulture),
            map.ReviewedIdentity.BaseSha,
            map.ReviewedIdentity.HeadSha,
            map.PolicySha256,
            map.DiffSha256,
        };
        foreach (var candidate in map.Candidates)
        {
            fields.Add(candidate.FindingIdentity.FingerprintSha256);
            fields.Add(candidate.Path);
            fields.Add(candidate.Line.ToString(CultureInfo.InvariantCulture));
            fields.Add(candidate.InlineKey);
        }

        foreach (var stickyOnly in map.StickyOnlyFindings)
        {
            fields.Add(stickyOnly.FindingIdentity.FingerprintSha256);
            fields.Add(stickyOnly.ReasonCode);
        }

        return R4CanonicalUtf8Framing.Hash(InlineMapDomain, [.. fields]);
    }
}
