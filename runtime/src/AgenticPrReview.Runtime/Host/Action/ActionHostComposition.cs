using System.Collections.Immutable;
using AgenticPrReview.Runtime.ActionHost.Authorization;
using AgenticPrReview.Runtime.ActionHost.Contracts;
using AgenticPrReview.Runtime.ActionHost.GitHub;
using AgenticPrReview.Runtime.ActionHost.Policy;
using AgenticPrReview.Runtime.ActionHost.Snapshot;
using AgenticPrReview.Runtime.ActionHost.Snapshot.ChangedFiles;
using AgenticPrReview.Runtime.ActionHost.Snapshot.GitObjects;
using AgenticPrReview.Runtime.Execution.DeepSeek;
using AgenticPrReview.Runtime.Host.Publishing.GitHub.Common;
using AgenticPrReview.Runtime.Host.Publishing.GitHub.Inline;
using AgenticPrReview.Runtime.Host.Publishing.GitHub.Sticky;
using AgenticPrReview.Runtime.Host.Publishing.Recovery;
using AgenticPrReview.Runtime.Host.Publishing.Rendering;
using AgenticPrReview.Runtime.Host.State;
using AgenticPrReview.Runtime.Host.State.GitHubArtifacts;
using AgenticPrReview.Runtime.Host.State.Locator;
using AgenticPrReview.Runtime.Host.State.OpaqueStore;
using AgenticPrReview.Runtime.Host.State.Restore;
using AgenticPrReview.Runtime.Host.State.Transactions;

namespace AgenticPrReview.Runtime.ActionHost;

// One authority for this Host invocation, including work before Agent admission.
// UTC is used only for persisted retention; elapsed time is always monotonic.
internal sealed class ActionHostTimeBudget : TimeProvider, IStateReconciliationDeadline, IDisposable
{
    internal static readonly TimeSpan PreStickyAllowance = TimeSpan.FromSeconds(StateRetentionRequirements.CurrentPreStickySeconds);
    internal static readonly TimeSpan FinalizationAllowance = TimeSpan.FromSeconds(StateRetentionRequirements.CurrentFinalizationSeconds);
    internal static readonly TimeSpan HostAllowance = TimeSpan.FromSeconds(StateRetentionRequirements.CurrentHostSeconds);
    private readonly TimeProvider inner;
    private readonly long started;
    private readonly object gate = new();
    private long? finalizationStarted;
    private readonly CancellationTokenSource preSticky;
    private readonly CancellationTokenSource hard;
    private readonly CancellationTokenSource finalization;
    private readonly CancellationTokenSource business;
    private readonly CancellationTokenSource reconciliation;

    internal ActionHostTimeBudget(TimeProvider inner, CancellationToken caller)
    {
        this.inner = inner;
        CallerToken = caller;
        started = inner.GetTimestamp();
        LatestAcceptanceUnixSeconds = checked(inner.GetUtcNow().ToUnixTimeSeconds() +
            (long)HostAllowance.TotalSeconds);
        preSticky = new CancellationTokenSource(PreStickyAllowance, inner);
        hard = new CancellationTokenSource(HostAllowance, inner);
        finalization = new CancellationTokenSource(Timeout.InfiniteTimeSpan, inner);
        reconciliation = CancellationTokenSource.CreateLinkedTokenSource(hard.Token, finalization.Token);
        business = CancellationTokenSource.CreateLinkedTokenSource(caller, preSticky.Token, reconciliation.Token);
    }

    internal CancellationToken CallerToken { get; }
    internal long LatestAcceptanceUnixSeconds { get; }
    internal TimeSpan RemainingPreSticky => Positive(PreStickyAllowance - inner.GetElapsedTime(started));
    internal TimeSpan RemainingReviewTime
    {
        get
        {
            var remaining = RemainingPreSticky;
            long? finalizationStart;
            lock (gate) finalizationStart = finalizationStarted;
            if (finalizationStart is { } value)
            {
                var finalizationRemaining = Positive(FinalizationAllowance - inner.GetElapsedTime(value));
                if (finalizationRemaining < remaining) remaining = finalizationRemaining;
            }
            return remaining;
        }
    }
    internal CancellationToken BusinessToken { get { ObserveTime(); return business.Token; } }
    internal CancellationToken PhaseToken
    {
        get
        {
            bool finalizing;
            lock (gate) finalizing = finalizationStarted is not null;
            return finalizing ? ReconciliationToken : BusinessToken;
        }
    }
    public CancellationToken ReconciliationToken { get { ObserveTime(); return reconciliation.Token; } }
    internal StateReconciliationTerminal? ReconciliationDeadline
    {
        get
        {
            ObserveTime();
            if (hard.IsCancellationRequested) return StateReconciliationTerminal.HostDeadline;
            return finalization.IsCancellationRequested
                ? StateReconciliationTerminal.FinalizationDeadline
                : null;
        }
    }

    internal void BeginFinalization()
    {
        TimeSpan remaining;
        lock (gate)
        {
            if (finalizationStarted is not null) return;
            finalizationStarted = inner.GetTimestamp();
            remaining = Positive(HostAllowance - inner.GetElapsedTime(started));
        }
        preSticky.CancelAfter(Timeout.InfiniteTimeSpan);
        finalization.CancelAfter(remaining < FinalizationAllowance ? remaining : FinalizationAllowance);
    }

    private void ObserveTime()
    {
        long? finalizationStart;
        lock (gate) finalizationStart = finalizationStarted;
        if (finalizationStart is null && RemainingPreSticky == TimeSpan.Zero) preSticky.Cancel();
        if (inner.GetElapsedTime(started) >= HostAllowance) hard.Cancel();
        if (finalizationStart is { } value && inner.GetElapsedTime(value) >= FinalizationAllowance)
            finalization.Cancel();
    }

    private static TimeSpan Positive(TimeSpan value) => value > TimeSpan.Zero ? value : TimeSpan.Zero;
    public override long TimestampFrequency => inner.TimestampFrequency;
    public override long GetTimestamp() => inner.GetTimestamp();
    public override DateTimeOffset GetUtcNow() => inner.GetUtcNow();
    public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period) =>
        inner.CreateTimer(callback, state, dueTime, period);
    public void Dispose()
    {
        business.Dispose();
        reconciliation.Dispose();
        finalization.Dispose();
        hard.Dispose();
        preSticky.Dispose();
    }
}

internal enum ActionHostOperationResolution
{
    ResolvedNoCommit = 1,
    ResolvedCommitted,
    Unresolved,
}

internal enum ActionHostExecutionMode
{
    Normal = 1,
    ReconciliationOnly,
}

internal enum ActionHostOperationKind
{
    StateSetup = 1,
    Provider,
    HeadRevalidation,
    CandidatePreparation,
    CandidatePersistence,
    Recovery,
    StickyPublication,
    Acceptance,
    InlinePublication,
    Cleanup,
}

internal sealed class ActionHostTransactionJournal : IDisposable
{
    private readonly object admissionGate = new();
    private readonly CancellationToken callerCancellationToken;
    private readonly CancellationTokenRegistration cancellationRegistration;
    private readonly ActionHostTimeBudget? timeBudget;
    private int cancellationObserved;
    private int currentRunMutationDispatched;
    private int currentRunTransactionAdvanced;
    private int executionMode = (int)ActionHostExecutionMode.Normal;
    private int latestResolution =
        (int)ActionHostOperationResolution.ResolvedNoCommit;
    private long mutationDispatchVersion;
    private ActionHostOperationKind? activeOperation;

    internal ActionHostTransactionJournal(
        ActionHostCancellationState cancellation,
        CancellationToken callerCancellationToken = default,
        ActionHostTimeBudget? timeBudget = null)
    {
        this.timeBudget = timeBudget;
        this.callerCancellationToken = timeBudget?.BusinessToken ?? callerCancellationToken;
        if (cancellation == ActionHostCancellationState.Requested)
        {
            ObserveCancellationCore();
        }

        cancellationRegistration = this.callerCancellationToken.CanBeCanceled
            ? this.callerCancellationToken.UnsafeRegister(
                static state =>
                    ((ActionHostTransactionJournal)state!).ObserveCancellationCore(),
                this)
            : default;
    }

    internal bool HasCurrentRunMutation =>
        Volatile.Read(ref currentRunMutationDispatched) != 0;

    internal TimeSpan? RemainingReviewTime => timeBudget?.RemainingReviewTime;
    internal CancellationToken ProviderCancellationToken => timeBudget?.CallerToken ?? callerCancellationToken;
    internal CancellationToken ReconciliationToken => timeBudget?.ReconciliationToken ?? CancellationToken.None;
    internal StateReconciliationTerminal? ReconciliationDeadline => timeBudget?.ReconciliationDeadline;
    internal CancellationToken PhaseToken => timeBudget?.PhaseToken ?? CancellationToken.None;

    internal void EnterRecoveryPhase(PublicationRecoveryAction action)
    {
        if (action is PublicationRecoveryAction.ResumeAnchoredWrite or
            PublicationRecoveryAction.ResumeCleanup or PublicationRecoveryAction.ResumeStaleCleanup or
            PublicationRecoveryAction.CompleteAcceptance or PublicationRecoveryAction.ReturnCommitted)
            timeBudget?.BeginFinalization();
    }

    internal async Task<T> WithinHorizonAsync<T>(Func<CancellationToken, Task<T>> operation, CancellationToken token)
    {
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(token, ReconciliationToken);
        linked.Token.ThrowIfCancellationRequested();
        return await operation(linked.Token).ConfigureAwait(false);
    }

    internal bool HasCurrentRunActivity => HasCurrentRunMutation ||
        Volatile.Read(ref currentRunTransactionAdvanced) != 0;

    internal ActionHostOperationResolution LatestResolution =>
        (ActionHostOperationResolution)Volatile.Read(ref latestResolution);

    internal ActionHostExecutionMode ExecutionMode =>
        (ActionHostExecutionMode)Volatile.Read(ref executionMode);

    internal bool ObserveCancellation(CancellationToken cancellationToken)
    {
        _ = timeBudget?.BusinessToken;
        if (cancellationToken.IsCancellationRequested ||
            callerCancellationToken.IsCancellationRequested)
        {
            ObserveCancellationCore();
        }

        return Volatile.Read(ref cancellationObserved) != 0;
    }

    internal bool TryBeginBusinessOperation(
        ActionHostOperationKind operation,
        CancellationToken cancellationToken,
        out ActionHostOperationScope? scope,
        bool allowReconciliation = false)
    {
        lock (admissionGate)
        {
            _ = timeBudget?.BusinessToken;
            if (ReconciliationToken.IsCancellationRequested)
            {
                scope = null;
                return false;
            }
            if (cancellationToken.IsCancellationRequested ||
                callerCancellationToken.IsCancellationRequested)
            {
                ObserveCancellationCore();
            }

            if (!allowReconciliation &&
                Volatile.Read(ref cancellationObserved) != 0)
            {
                scope = null;
                return false;
            }

            if (activeOperation is not null)
            {
                throw new InvalidOperationException(
                    "Only one Action Host owner operation may be active.");
            }

            activeOperation = operation;
            if (operation == ActionHostOperationKind.StickyPublication)
                timeBudget?.BeginFinalization();
            scope = new ActionHostOperationScope(
                this,
                operation,
                mutationDispatchVersion);
            return true;
        }
    }

    internal void BeforeMutationDispatch(CancellationToken cancellationToken)
    {
        lock (admissionGate)
        {
            ReconciliationToken.ThrowIfCancellationRequested();
            if (activeOperation is null)
            {
                throw new InvalidOperationException(
                    "A state or publication mutation requires an admitted owner operation.");
            }

            if (cancellationToken.IsCancellationRequested ||
                callerCancellationToken.IsCancellationRequested)
            {
                ObserveCancellationCore();
            }

            cancellationToken.ThrowIfCancellationRequested();
            mutationDispatchVersion++;
            Interlocked.Exchange(ref currentRunMutationDispatched, 1);
            Interlocked.Exchange(
                ref latestResolution,
                (int)ActionHostOperationResolution.Unresolved);
        }
    }

    internal void Resolve(OpaqueStoreMutationState state) => Resolve(
        state switch
        {
            OpaqueStoreMutationState.NotCommitted =>
                ActionHostOperationResolution.ResolvedNoCommit,
            OpaqueStoreMutationState.Committed =>
                ActionHostOperationResolution.ResolvedCommitted,
            _ => ActionHostOperationResolution.Unresolved,
        });

    internal void Resolve(BoundedGitHubHttpOutcome outcome) => Resolve(
        outcome switch
        {
            BoundedGitHubHttpOutcome.Success =>
                ActionHostOperationResolution.ResolvedCommitted,
            BoundedGitHubHttpOutcome.CancelledBeforeSend or
            BoundedGitHubHttpOutcome.KnownNotSent or
            BoundedGitHubHttpOutcome.AuthorizationOrValidationFailure =>
                ActionHostOperationResolution.ResolvedNoCommit,
            _ => ActionHostOperationResolution.Unresolved,
        });

    internal void RecordTransactionAdvance() =>
        Interlocked.Exchange(ref currentRunTransactionAdvanced, 1);

    internal ActionHostStatus CancellationStatus => !HasCurrentRunActivity
        ? ActionHostStatus.Cancelled
        : LatestResolution == ActionHostOperationResolution.Unresolved
            ? ActionHostStatus.OutcomeAmbiguous
            : ActionHostStatus.InternalFailure;

    public void Dispose() => cancellationRegistration.Dispose();

    private void ObserveCancellationCore()
    {
        lock (admissionGate)
        {
            if (HasCurrentRunActivity) timeBudget?.BeginFinalization();
            Interlocked.Exchange(ref cancellationObserved, 1);
            Interlocked.Exchange(
                ref executionMode,
                (int)ActionHostExecutionMode.ReconciliationOnly);
        }
    }

    private void CompleteOperation(
        ActionHostOperationKind operation,
        long startingMutationVersion,
        ActionHostOperationResolution? ownerResolution)
    {
        lock (admissionGate)
        {
            if (activeOperation != operation)
            {
                throw new InvalidOperationException(
                    "The active Action Host owner operation changed unexpectedly.");
            }

            if (ownerResolution is not null &&
                mutationDispatchVersion != startingMutationVersion)
            {
                Resolve(ownerResolution.Value);
            }

            activeOperation = null;
        }
    }

    private void Resolve(ActionHostOperationResolution resolution) =>
        Interlocked.Exchange(ref latestResolution, (int)resolution);

    internal sealed class ActionHostOperationScope : IDisposable
    {
        private readonly ActionHostTransactionJournal journal;
        private readonly ActionHostOperationKind operation;
        private readonly long startingMutationVersion;
        private int completed;

        internal ActionHostOperationScope(
            ActionHostTransactionJournal journal,
            ActionHostOperationKind operation,
            long startingMutationVersion)
        {
            this.journal = journal;
            this.operation = operation;
            this.startingMutationVersion = startingMutationVersion;
        }

        internal void Resolve(ActionHostOperationResolution resolution)
        {
            if (Interlocked.Exchange(ref completed, 1) != 0)
            {
                throw new InvalidOperationException(
                    "The Action Host owner operation is already complete.");
            }

            journal.CompleteOperation(
                operation,
                startingMutationVersion,
                resolution);
        }

        public void Dispose()
        {
            if (Interlocked.Exchange(ref completed, 1) == 0)
            {
                journal.CompleteOperation(
                    operation,
                    startingMutationVersion,
                    ownerResolution: null);
            }
        }
    }
}

internal sealed class JournaledAcceptedStateProductionDependencies(
    IAcceptedStateProductionDependencies inner,
    ActionHostTransactionJournal journal,
    ActionHostLaunchContract? receiptLaunch = null,
    ArtifactRestBudgetPolicy? receiptPolicy = null) :
    IAcceptedStateProductionDependencies, IDisposable
{
    private readonly object gate = new();
    private IRestrictedStateStore? ownedStore;
    private IRestrictedStateStore? journaledStore;
    private bool disposed;

    public IRestrictedStateStore CreateArtifactStore(
        ActionHostLaunchContract launch)
    {
        lock (gate)
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            // A prepared invocation can restore twice. It still has one REST
            // lane, cache, observed allocation and mutation-reservation ledger.
            if (journaledStore is not null) return journaledStore;
            ownedStore = inner.CreateArtifactStore(launch);
            return journaledStore = new JournaledRestrictedStateStore(ownedStore, journal);
        }
    }

    public void Dispose()
    {
        lock (gate)
        {
            if (disposed) return;
            disposed = true;
            (ownedStore as IDisposable)?.Dispose();
            // Early authorization/configuration/cancellation can return before
            // creating any artifact capability. Protected proof still needs
            // the truthful zero-use receipt; do not create an HTTP client or
            // resolve a credential merely to report that no store was used.
            if (ownedStore is null && receiptLaunch?.BuildDiscriminator == "r4-w2")
            {
                var unused = new ArtifactRestBudget(ArtifactRestBudgetPolicy.ForBuild(receiptLaunch.BuildDiscriminator, receiptPolicy), new());
                Console.Error.WriteLine(unused.Receipt(receiptLaunch));
            }
        }
    }

    public IActionHostGitObjectTransport CreateAncestryTransport(
        ActionHostGitHubToken token) =>
        inner.CreateAncestryTransport(token);
}

internal sealed class JournaledRestrictedStateStore(
    IRestrictedStateStore inner,
    ActionHostTransactionJournal journal) : IRestrictedStateStore, IRestrictedStateBatchListStore
{
    public bool SupportsExactBatchList =>
        inner is IRestrictedStateBatchListStore { SupportsExactBatchList: true };

    public Task<OpaqueStoreListResult> ListExactBatchAsync(
        ImmutableArray<OpaqueStoreListRequest> requests,
        CancellationToken cancellationToken) =>
        inner is IRestrictedStateBatchListStore { SupportsExactBatchList: true } batch
            ? journal.WithinHorizonAsync(token => batch.ListExactBatchAsync(requests, token), cancellationToken)
            : Task.FromResult(OpaqueStoreListResult.Fail(OpaqueStoreFailure.Invalid));

    public Task<OpaqueStoreListResult> ListExactAsync(
        OpaqueStoreListRequest request,
        CancellationToken cancellationToken) =>
        journal.WithinHorizonAsync(token => inner.ListExactAsync(request, token), cancellationToken);

    public Task<OpaqueStoreMetadataResult> ReadMetadataAsync(
        OpaqueStoreMetadataRequest request,
        CancellationToken cancellationToken) =>
        journal.WithinHorizonAsync(token => inner.ReadMetadataAsync(request, token), cancellationToken);

    public Task<OpaqueStoreDownloadResult> DownloadAsync(
        OpaqueStoreDownloadRequest request,
        CancellationToken cancellationToken) =>
        journal.WithinHorizonAsync(token => inner.DownloadAsync(request, token), cancellationToken);

    public async Task<OpaqueStoreUploadResult> UploadImmutableAsync(
        OpaqueStoreUploadRequest request,
        CancellationToken cancellationToken)
    {
        journal.BeforeMutationDispatch(cancellationToken);
        try
        {
            var result = await journal.WithinHorizonAsync(
                    token => inner.UploadImmutableAsync(request, token), cancellationToken)
                .ConfigureAwait(false);
            journal.Resolve(result.MutationState);
            return result;
        }
        catch
        {
            journal.Resolve(OpaqueStoreMutationState.OutcomeUnknown);
            throw;
        }
    }

    public Task<OpaqueStoreReadBackResult> ReadBackExactAsync(
        OpaqueStoreReadBackRequest request,
        CancellationToken cancellationToken) =>
        journal.WithinHorizonAsync(token => inner.ReadBackExactAsync(request, token), cancellationToken);

    public async Task<OpaqueStoreDeleteResult> DeleteExactAsync(
        OpaqueStoreDeleteRequest request,
        CancellationToken cancellationToken)
    {
        journal.BeforeMutationDispatch(cancellationToken);
        try
        {
            var result = await journal.WithinHorizonAsync(
                    token => inner.DeleteExactAsync(request, token), cancellationToken)
                .ConfigureAwait(false);
            journal.Resolve(result.MutationState);
            return result;
        }
        catch
        {
            journal.Resolve(OpaqueStoreMutationState.OutcomeUnknown);
            throw;
        }
    }
}

internal sealed class JournaledStickyPublisherTransportFactory(
    IStickyGitHubPublisherTransportFactory inner,
    ActionHostTransactionJournal journal) :
    IStickyGitHubPublisherTransportFactory
{
    public IStickyGitHubPublisherTransport Create(
        ActionHostGitHubToken token,
        AuthorizedStickyPublicationRequest request, CancellationToken reconciliationToken = default) =>
        new JournaledStickyPublisherTransport(
            inner.Create(token, request, journal.ReconciliationToken),
            journal);

    public IStickyGitHubReadbackTransport CreateReadback(
        ActionHostGitHubToken token,
        AuthorizedStickyReadbackRequest request, CancellationToken reconciliationToken = default) =>
        new JournaledStickyReadbackTransport(inner.CreateReadback(token, request, journal.ReconciliationToken), journal);
}

internal sealed class JournaledStickyReadbackTransport(
    IStickyGitHubReadbackTransport inner,
    ActionHostTransactionJournal journal) : IStickyGitHubReadbackTransport
{
    public bool IsWithinOverallDeadline => !journal.ReconciliationToken.IsCancellationRequested && inner.IsWithinOverallDeadline;
    public Task<BoundedGitHubHttpResult<BoundedGitHubIssueCommentPage>> ListIssueCommentsAsync(int page, CancellationToken token) =>
        journal.WithinHorizonAsync(linked => inner.ListIssueCommentsAsync(page, linked), token);
    public Task<BoundedGitHubHttpResult<BoundedGitHubIssueComment>> GetIssueCommentAsync(long id, CancellationToken token) =>
        journal.WithinHorizonAsync(linked => inner.GetIssueCommentAsync(id, linked), token);
    public void Dispose() => inner.Dispose();
}

internal sealed class JournaledStickyPublisherTransport(
    IStickyGitHubPublisherTransport inner,
    ActionHostTransactionJournal journal) :
    IStickyGitHubPublisherTransport
{
    public bool IsWithinOverallDeadline => !journal.ReconciliationToken.IsCancellationRequested && inner.IsWithinOverallDeadline;

    public Task<BoundedGitHubHttpResult<BoundedGitHubIssueCommentPage>>
        ListIssueCommentsAsync(
            int page,
            CancellationToken cancellationToken) =>
        journal.WithinHorizonAsync(token => inner.ListIssueCommentsAsync(page, token), cancellationToken);

    public Task<BoundedGitHubHttpResult<BoundedGitHubIssueComment>>
        GetIssueCommentAsync(
            long commentId,
            CancellationToken cancellationToken) =>
        journal.WithinHorizonAsync(token => inner.GetIssueCommentAsync(commentId, token), cancellationToken);

    public async Task<BoundedGitHubHttpResult<BoundedGitHubIssueComment>>
        MutateStickyCommentAsync(CancellationToken cancellationToken)
    {
        journal.BeforeMutationDispatch(cancellationToken);
        try
        {
            var result = await journal.WithinHorizonAsync(
                    token => inner.MutateStickyCommentAsync(token), cancellationToken)
                .ConfigureAwait(false);
            journal.Resolve(result.Outcome);
            return result;
        }
        catch
        {
            journal.Resolve(BoundedGitHubHttpOutcome.OutcomeUnknown);
            throw;
        }
    }

    public void Dispose() => inner.Dispose();
}

internal sealed class ActionHostCompositionDependencies
{
    internal ActionHostCompositionDependencies(
        IActionHostEventReader eventReader,
        IActionHostGitHubAuthorizationTransportFactory authorizationFactory,
        IActionHostGitObjectTransportFactory gitObjectFactory,
        IActionHostReviewedSnapshotTransportFactory snapshotFactory,
        IAcceptedStateProductionDependencies stateDependencies,
        IStickyGitHubPublisherTransportFactory publisherFactory,
        IActionHostProviderRunnerFactory providerFactory,
        TimeProvider timeProvider,
        Func<string>? stagingParentFactory = null,
        IActionHostPostAcceptanceInlineHook? inlineHook = null,
        IActionHostTrustedWorkflowAdmission? workflowAdmission = null,
        IActionHostGitObjectTransportFactory? reviewedHeadSourceFactory = null,
        IReviewedChangedFileSourceFactory? changedFileSourceFactory = null,
        IStateReconciliationDiagnosticSink?
            stateReconciliationDiagnosticSink = null,
        ArtifactRestBudgetPolicy? artifactBudgetPolicy = null,
        StateConflictTrace? stateConflictTrace = null)
    {
        EventReader = eventReader ??
            throw new ArgumentNullException(nameof(eventReader));
        AuthorizationFactory = authorizationFactory ??
            throw new ArgumentNullException(nameof(authorizationFactory));
        GitObjectFactory = gitObjectFactory ??
            throw new ArgumentNullException(nameof(gitObjectFactory));
        ReviewedHeadSourceFactory = reviewedHeadSourceFactory ??
            GitObjectFactory;
        SnapshotFactory = snapshotFactory ??
            throw new ArgumentNullException(nameof(snapshotFactory));
        StateDependencies = stateDependencies ??
            throw new ArgumentNullException(nameof(stateDependencies));
        PublisherFactory = publisherFactory ??
            throw new ArgumentNullException(nameof(publisherFactory));
        ProviderFactory = providerFactory ??
            throw new ArgumentNullException(nameof(providerFactory));
        TimeProvider = timeProvider ??
            throw new ArgumentNullException(nameof(timeProvider));
        StagingParentFactory = stagingParentFactory ?? CreateStagingParent;
        InlineHook = inlineHook;
        WorkflowAdmission = workflowAdmission ??
            ActionHostProductionWorkflowAdmission.Instance;
        ChangedFileSourceFactory = changedFileSourceFactory ??
            ReviewedChangedFileSourceFactory.Instance;
        StateReconciliationDiagnosticSink =
            stateReconciliationDiagnosticSink;
        ArtifactBudgetPolicy = artifactBudgetPolicy;
        StateConflictTrace = stateConflictTrace;
    }

    internal StateConflictTrace? StateConflictTrace { get; }

    internal IActionHostEventReader EventReader { get; }
    internal IActionHostGitHubAuthorizationTransportFactory
        AuthorizationFactory
    { get; }
    internal IActionHostGitObjectTransportFactory GitObjectFactory { get; }
    // The reviewed-tree traversal is the one capability that acquires the
    // frozen head graph.  Production shares the ordinary factory, while a
    // controlled proof can inject a separately accounted capability without
    // inferring meaning from a GitHub URI.
    internal IActionHostGitObjectTransportFactory ReviewedHeadSourceFactory
    {
        get;
    }
    internal IActionHostReviewedSnapshotTransportFactory SnapshotFactory
    {
        get;
    }
    internal IAcceptedStateProductionDependencies StateDependencies { get; }
    internal IStickyGitHubPublisherTransportFactory PublisherFactory { get; }
    internal IActionHostProviderRunnerFactory ProviderFactory { get; }
    internal TimeProvider TimeProvider { get; }
    internal Func<string> StagingParentFactory { get; }
    internal ArtifactRestBudgetPolicy? ArtifactBudgetPolicy { get; }
    internal IActionHostPostAcceptanceInlineHook? InlineHook { get; }
    internal IActionHostTrustedWorkflowAdmission WorkflowAdmission { get; }
    internal IReviewedChangedFileSourceFactory ChangedFileSourceFactory { get; }
    internal IStateReconciliationDiagnosticSink?
        StateReconciliationDiagnosticSink
    { get; }

    internal static ActionHostCompositionDependencies Production(ArtifactRestBudgetPolicy? artifactBudgetPolicy = null,
        StateConflictTrace? stateConflictTrace = null)
    {
        var github = new ActionHostGitHubAuthorizationTransportFactory();
        var publisher = new BoundedGitHubPublisherTransportFactory();
        return new ActionHostCompositionDependencies(
            new ActionHostExactPathEventReader(),
            github,
            github,
            github,
            new AcceptedStateProductionDependencies(github, artifactPolicy: artifactBudgetPolicy),
            publisher,
            ActionHostUnavailableProviderRunnerFactory.Instance,
            TimeProvider.System,
            inlineHook: new PostAcceptanceInlinePublisherHook(publisher),
            stateReconciliationDiagnosticSink: stateConflictTrace,
            artifactBudgetPolicy: artifactBudgetPolicy,
            stateConflictTrace: stateConflictTrace);
    }

    private static string CreateStagingParent() => Path.Join(
        Path.GetTempPath(),
        "agentic-pr-review-r4",
        Guid.NewGuid().ToString("N"));
}

internal sealed class ActionHostComposition
{
    private readonly ActionHostCompositionDependencies dependencies;

    internal ActionHostComposition()
        : this(ActionHostCompositionDependencies.Production())
    {
    }

    internal ActionHostComposition(
        ActionHostCompositionDependencies dependencies) =>
        this.dependencies = dependencies ??
            throw new ArgumentNullException(nameof(dependencies));

    internal async Task<ActionHostCompletion> RunAsync(
        ActionHostLaunchContract launch,
        CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(launch);
        var capture = new ActionHostAccountingCapture();
        return capture.Apply(await RunCoreAsync(launch, cancellationToken,
            prepared => RunNativePreparedAsync(prepared, capture), completion => completion).ConfigureAwait(false));
    }

    // The retained nonmanaged executable admits the same private protocol, but
    // cannot start review, state acceptance or publication. Historical native
    // review fixtures supply their own explicit internal composition.
    internal async Task<ActionHostCompletion> RunWithoutRuntimeAsync(
        ActionHostLaunchContract launch, CancellationToken cancellationToken)
    {
        var prepared = await RunPreparedFreshAsync(launch, current => Task.FromResult(
            Completion(launch, current.Journal.ObserveCancellation(current.CancellationToken)
                ? current.Journal.CancellationStatus : ActionHostStatus.InternalFailure,
                StateWasAccessed: false)), cancellationToken).ConfigureAwait(false);
        // No provider can run on either preparation failure or this callback.
        // TryCreate alone would describe unknown work rather than this zero work.
        return new ActionHostAccountingCapture().Apply(
            prepared.Value ?? prepared.Failure ?? throw new InvalidOperationException());
    }

    // Compiled trusted continuation only: no public selector or restoration fallback.
    // The callback is awaited while authorization, snapshot and exclusion leases are live.
    internal Task<ActionHostPreparedResult<T>> RunPreparedFreshAsync<T>(
        ActionHostLaunchContract launch, Func<ActionHostPreparedReview, Task<T>> execute,
        CancellationToken cancellationToken) where T : class
    {
        ArgumentNullException.ThrowIfNull(launch);
        ArgumentNullException.ThrowIfNull(execute);
        return RunCoreAsync(launch, cancellationToken,
            async prepared => ActionHostPreparedResult<T>.Completed(await execute(prepared).ConfigureAwait(false)),
            ActionHostPreparedResult<T>.Rejected);
    }

    private async Task<T> RunCoreAsync<T>(
        ActionHostLaunchContract launch, CancellationToken cancellationToken,
        Func<ActionHostPreparedReview, Task<T>> execute, Func<ActionHostCompletion, T> rejected)
    {
        T Failure(ActionHostLaunchContract value, ActionHostStatus status, bool StateWasAccessed) =>
            rejected(Completion(value, status, StateWasAccessed));
        using var timeBudget = new ActionHostTimeBudget(dependencies.TimeProvider, cancellationToken);
        using var journal = new ActionHostTransactionJournal(
            launch.Cancellation,
            cancellationToken,
            timeBudget);
        using var invocationState = new JournaledAcceptedStateProductionDependencies(dependencies.StateDependencies, journal, launch,
            dependencies.ArtifactBudgetPolicy);
        cancellationToken = timeBudget.BusinessToken;
        if (journal.ObserveCancellation(cancellationToken))
        {
            return Failure(
                launch,
                journal.CancellationStatus,
                StateWasAccessed: false);
        }

        ActionHostAuthorizationResult authorization;
        try
        {
            authorization = await new ActionHostAuthorizer(
                    dependencies.EventReader,
                    dependencies.AuthorizationFactory,
                    ActionHostAuthorizationPolicy.TrustedProof,
                    workflowAdmission: dependencies.WorkflowAdmission)
                .AuthorizeAsync(launch, cancellationToken)
                .ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            _ = journal.ObserveCancellation(cancellationToken);
            return Failure(
                launch,
                journal.CancellationStatus,
                StateWasAccessed: false);
        }

        if (authorization.Invocation is not { } invocation)
        {
            return Failure(
                launch,
                authorization.RejectionStatus ??
                    ActionHostStatus.InternalFailure,
                StateWasAccessed: false);
        }

        if (journal.ObserveCancellation(cancellationToken))
        {
            return Failure(
                launch,
                journal.CancellationStatus,
                StateWasAccessed: false);
        }

        if (!ActionHostTrustedPolicyRequest.TryBind(
                launch,
                invocation,
                out var policyRequest,
                out var bindingFailure) ||
            policyRequest is null)
        {
            return Failure(
                launch,
                PolicyStatus(bindingFailure),
                StateWasAccessed: false);
        }

        ActionHostTrustedPolicyMaterialization materialized;
        try
        {
            using var policyTransport = dependencies.GitObjectFactory
                .CreateExactObjectTransport(launch.Inputs.GitHubToken!);
            materialized = await ActionHostTrustedPolicy.MaterializeAsync(
                    policyRequest,
                    policyTransport,
                    cancellationToken)
                .ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            _ = journal.ObserveCancellation(cancellationToken);
            return Failure(
                launch,
                journal.CancellationStatus,
                StateWasAccessed: false);
        }
        catch (Exception exception) when (IsNonFatal(exception))
        {
            return Failure(
                launch,
                ActionHostStatus.SnapshotIncomplete,
                StateWasAccessed: false);
        }

        if (!materialized.Succeeded ||
            materialized.Policy is not { } policy)
        {
            return Failure(
                launch,
                PolicyStatus(materialized.Failure),
                StateWasAccessed: false);
        }

        if (journal.ObserveCancellation(cancellationToken))
        {
            return Failure(
                launch,
                journal.CancellationStatus,
                StateWasAccessed: false);
        }

        string? stagingParent = null;
        ReviewedTreeSnapshot? tree = null;
        BoundedReviewedSnapshotLease? snapshot = null;
        try
        {
            stagingParent = dependencies.StagingParentFactory();
            Directory.CreateDirectory(stagingParent);
            var treeResult = await new ReviewedTreeReader(
                    new ReviewedGitObjectTransportFactory(
                        dependencies.ReviewedHeadSourceFactory),
                    timeBudget)
                .MaterializeAsync(
                    invocation,
                    launch.Inputs.GitHubToken!,
                    stagingParent,
                    cancellationToken)
                .ConfigureAwait(false);
            tree = treeResult.Snapshot;
            if (tree is null)
            {
                return Failure(
                    launch,
                    TreeStatus(treeResult.Failure),
                    StateWasAccessed: false);
            }

            if (journal.ObserveCancellation(cancellationToken))
            {
                return Failure(
                    launch,
                    journal.CancellationStatus,
                    StateWasAccessed: false);
            }

            var snapshotResult = await new BoundedReviewedSnapshotBuilder(
                    dependencies.SnapshotFactory,
                    dependencies.ChangedFileSourceFactory)
                .BuildAsync(
                    invocation,
                    launch.Inputs.GitHubToken!,
                    tree,
                    stagingParent,
                    cancellationToken)
                .ConfigureAwait(false);
            snapshot = snapshotResult.Lease;
            if (snapshot is null)
            {
                return Failure(
                    launch,
                    SnapshotStatus(snapshotResult.Failure),
                    StateWasAccessed: false);
            }

            if (journal.ObserveCancellation(cancellationToken))
            {
                return Failure(
                    launch,
                    journal.CancellationStatus,
                    StateWasAccessed: false);
            }

            if (!ActionHostReviewContextFactory.TryCreate(
                    invocation,
                    snapshot.Identities,
                    out var reviewContext) ||
                reviewContext is null)
            {
                return Failure(
                    launch,
                    ActionHostStatus.InternalFailure,
                    StateWasAccessed: false);
            }

            if (journal.ObserveCancellation(cancellationToken))
            {
                return Failure(
                    launch,
                    journal.CancellationStatus,
                    StateWasAccessed: false);
            }

            if (launch.Inputs.StateKey is null)
            {
                return Failure(
                    launch,
                    ActionHostStatus.CredentialsMissing,
                    StateWasAccessed: false);
            }

            var restoreRequest = new ArtifactStateRestoreRequest(
                launch, invocation, policy, reviewContext,
                invocationState,
                timeBudget, dependencies.StateReconciliationDiagnosticSink,
                timeBudget.LatestAcceptanceUnixSeconds, ConflictTrace: dependencies.StateConflictTrace);
            using var contextExclusion = OperatingSystem.IsLinux()
                ? await SolusContextExclusion.AcquireInvocationAsync(restoreRequest, cancellationToken)
                    .ConfigureAwait(false)
                : null;
            if (OperatingSystem.IsLinux() && contextExclusion is null)
                return Failure(launch, journal.ObserveCancellation(cancellationToken)
                    ? journal.CancellationStatus : ActionHostStatus.InternalFailure, StateWasAccessed: false);
            using var freshSolusTargets = contextExclusion is null ? null :
                SolusFreshHostContext.TryCreate(restoreRequest, snapshot, contextExclusion);

            return await execute(new ActionHostPreparedReview(
                launch, invocation, policy, snapshot, restoreRequest, freshSolusTargets,
                journal, timeBudget, dependencies.SnapshotFactory, cancellationToken)).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            var status = journal.CancellationStatus;
            if (status == ActionHostStatus.OutcomeAmbiguous)
                dependencies.StateConflictTrace?.RecordReconciliation(StateReconciliationStage.OwnedCancellation);
            return Failure(launch, status, StateWasAccessed: journal.HasCurrentRunActivity);
        }
        catch (Exception exception) when (IsNonFatal(exception))
        {
            var status = journal.HasCurrentRunActivity &&
                journal.LatestResolution == ActionHostOperationResolution.Unresolved
                    ? ActionHostStatus.OutcomeAmbiguous
                    : ActionHostStatus.InternalFailure;
            if (status == ActionHostStatus.OutcomeAmbiguous)
                dependencies.StateConflictTrace?.RecordReconciliation(StateReconciliationStage.OwnedException);
            return Failure(launch, status, StateWasAccessed: journal.HasCurrentRunActivity);
        }
        finally
        {
            if (snapshot is not null)
            {
                await snapshot.DisposeAsync().ConfigureAwait(false);
            }

            if (tree is not null)
            {
                await tree.DisposeAsync().ConfigureAwait(false);
            }

            try
            {
                if (stagingParent is not null &&
                    Directory.Exists(stagingParent))
                {
                    Directory.Delete(stagingParent, recursive: true);
                }
            }
            catch (Exception exception) when (IsNonFatal(exception))
            {
                // The bounded leases expose cleanup debt; H1 must remain closed.
            }
        }
    }

    // Uses the same admitted state setup and coordinator under the caller's live
    // prepared leases. Only compiled composition can supply a fresh preparer.
    internal async Task<ActionHostCompletion> RunStateCommitPreparedAsync(
        ActionHostPreparedReview prepared, ActionHostCandidatePreparer candidatePreparer)
    {
        ArgumentNullException.ThrowIfNull(candidatePreparer);
        var capture = new ActionHostAccountingCapture();
        return capture.Apply(await RunNativePreparedAsync(prepared, capture, candidatePreparer).ConfigureAwait(false));
    }

    private async Task<ActionHostCompletion> RunNativePreparedAsync(
        ActionHostPreparedReview prepared, ActionHostAccountingCapture capture,
        ActionHostCandidatePreparer? candidatePreparer = null)
    {
        var launch = prepared.Launch;
        var invocation = prepared.Invocation;
        var policy = prepared.Policy;
        var snapshot = prepared.Snapshot;
        var restoreRequest = prepared.RestoreRequest;
        var journal = prepared.Journal;
        var timeBudget = prepared.TimeBudget;
        var cancellationToken = prepared.CancellationToken;
        if (!journal.TryBeginBusinessOperation(
                ActionHostOperationKind.StateSetup,
                cancellationToken,
                out var restoreOperation))
        {
            return Completion(
                launch,
                journal.CancellationStatus,
                StateWasAccessed: false);
        }

        AuthorizedAcceptedStateRestoreResult restored;
        using (restoreOperation!)
        {
            restored = await RestrictedStateService
                .RestoreAuthorizedArtifactStateAsync(
                    restoreRequest,
                    cancellationToken)
                .ConfigureAwait(false);
            restoreOperation!.Resolve(StateOwnerResolution(restored.Code));
        }
        using var state = restored.Context;
        if (!restored.Succeeded || state is null)
        {
            restoreRequest.ConflictTrace?.RecordCode(StateConflictStage.StateSelection, restored.Code);
            var status = journal.ObserveCancellation(cancellationToken)
                ? journal.CancellationStatus
                : StateStatus(restored.Code);
            if (status == ActionHostStatus.OutcomeAmbiguous)
                restoreRequest.ConflictTrace?.RecordReconciliation(StateReconciliationStage.StateSetup);
            return Completion(launch, status, StateWasAccessed: true);
        }

        var publicationScope = new R4PublicationScopeV1(
            (ulong)launch.RepositoryId,
            (ulong)launch.RepositoryId,
            invocation.WorkflowPath,
            launch.WorkflowRef,
            (ulong)invocation.PullRequest.Number,
            policy.PolicySha256,
            AuthorizedAcceptedStateComposer.PayloadBuildIdentity(policy));
        var completion = await new ActionHostCoordinator(
                new StickyCommentPublisher(
                    new JournaledStickyPublisherTransportFactory(
                        dependencies.PublisherFactory,
                        journal), timeBudget),
                dependencies.SnapshotFactory,
                dependencies.ProviderFactory,
                journal,
                timeBudget,
                dependencies.InlineHook)
            .RunAsync(
                launch,
                invocation,
                policy,
                snapshot,
                state,
                publicationScope,
                cancellationToken,
                capture,
                candidatePreparer,
                restoreRequest.ConflictTrace)
            .ConfigureAwait(false);
        return timeBudget.ReconciliationToken.IsCancellationRequested &&
            completion.Summary.StateDisposition != ActionHostStateDisposition.Accepted
            ? Completion(launch, journal.CancellationStatus, StateWasAccessed: true)
            : completion;
    }

    private static ActionHostStatus PolicyStatus(
        ActionHostTrustedPolicyFailure failure) => failure switch
        {
            ActionHostTrustedPolicyFailure.None or
            ActionHostTrustedPolicyFailure.InternalInvariant =>
                ActionHostStatus.InternalFailure,
            ActionHostTrustedPolicyFailure.InvalidConfigPath or
            ActionHostTrustedPolicyFailure.InvalidInstructionsPath or
            ActionHostTrustedPolicyFailure.SourceMissing or
            ActionHostTrustedPolicyFailure.SourceNonRegular or
            ActionHostTrustedPolicyFailure.ConfigTooLarge or
            ActionHostTrustedPolicyFailure.InstructionsTooLarge or
            ActionHostTrustedPolicyFailure.MalformedConfig or
            ActionHostTrustedPolicyFailure.MalformedInstructions =>
                ActionHostStatus.ConfigurationInvalid,
            ActionHostTrustedPolicyFailure.AuthorityMismatch or
            ActionHostTrustedPolicyFailure.CredentialDenied =>
                ActionHostStatus.AuthorizationFailed,
            ActionHostTrustedPolicyFailure.SourceIncomplete or
            ActionHostTrustedPolicyFailure.SourceIdentityMismatch or
            ActionHostTrustedPolicyFailure.TransportFailure or
            ActionHostTrustedPolicyFailure.RequestLimit or
            ActionHostTrustedPolicyFailure.AggregateLimit or
            ActionHostTrustedPolicyFailure.Deadline =>
                ActionHostStatus.SnapshotIncomplete,
            ActionHostTrustedPolicyFailure.Cancelled =>
                ActionHostStatus.Cancelled,
            _ => ActionHostStatus.InternalFailure,
        };

    private static ActionHostStatus TreeStatus(ReviewedTreeFailure failure) =>
        failure switch
        {
            ReviewedTreeFailure.Cancelled => ActionHostStatus.Cancelled,
            ReviewedTreeFailure.InternalFailure =>
                ActionHostStatus.InternalFailure,
            ReviewedTreeFailure.None or
            ReviewedTreeFailure.UnsupportedSize or
            ReviewedTreeFailure.InvalidGraph or
            ReviewedTreeFailure.GitHubUnavailable or
            ReviewedTreeFailure.MissingObject or
            ReviewedTreeFailure.IdentityMismatch =>
                ActionHostStatus.SnapshotIncomplete,
            _ => ActionHostStatus.InternalFailure,
        };

    private static ActionHostStatus SnapshotStatus(
        ReviewedSnapshotReadFailure failure) => failure switch
        {
            ReviewedSnapshotReadFailure.Cancelled =>
                ActionHostStatus.Cancelled,
            ReviewedSnapshotReadFailure.Unauthorized or
            ReviewedSnapshotReadFailure.Forbidden =>
                ActionHostStatus.AuthorizationFailed,
            ReviewedSnapshotReadFailure.None or
            ReviewedSnapshotReadFailure.InvalidRequest or
            ReviewedSnapshotReadFailure.UnsupportedSize or
            ReviewedSnapshotReadFailure.NotFound or
            ReviewedSnapshotReadFailure.RateLimited or
            ReviewedSnapshotReadFailure.UpstreamUnavailable or
            ReviewedSnapshotReadFailure.InvalidResponse or
            ReviewedSnapshotReadFailure.IdentityMismatch or
            ReviewedSnapshotReadFailure.TransportFailure or
            ReviewedSnapshotReadFailure.StagingFailure =>
                ActionHostStatus.SnapshotIncomplete,
            _ => ActionHostStatus.InternalFailure,
        };

    private static ActionHostStatus StateStatus(string code) => code switch
    {
        AcceptedStateCodes.KeyUnavailable =>
            ActionHostStatus.CredentialsMissing,
        AcceptedStateCodes.AccessDenied =>
            ActionHostStatus.AuthorizationFailed,
        AcceptedStateCodes.OutcomeUnknown =>
            ActionHostStatus.OutcomeAmbiguous,
        AcceptedStateCodes.NonCurrent or
        AcceptedStateCodes.IncompatibleCurrent or
        AcceptedStateCodes.AuthenticationFailed or
        AcceptedStateCodes.ScopeMismatch or
        AcceptedStateCodes.AncestryFailed or
        AcceptedStateCodes.Overflow or
        AcceptedStateCodes.Conflict => ActionHostStatus.StateConflict,
        AcceptedStateCodes.Absent or
        AcceptedStateCodes.Expired => ActionHostStatus.InternalFailure,
        _ => ActionHostStatus.InternalFailure,
    };

    private static ActionHostOperationResolution StateOwnerResolution(
        string code) => code switch
        {
            AcceptedStateCodes.Ready or AcceptedStateCodes.Bootstrap =>
                ActionHostOperationResolution.ResolvedCommitted,
            AcceptedStateCodes.OutcomeUnknown =>
                ActionHostOperationResolution.Unresolved,
            _ => ActionHostOperationResolution.ResolvedNoCommit,
        };

    private static ActionHostCompletion Completion(
        ActionHostLaunchContract launch,
        ActionHostStatus status,
        bool StateWasAccessed)
    {
        var skipped = status is ActionHostStatus.SkippedUntrustedEvent or
            ActionHostStatus.SkippedFork or
            ActionHostStatus.SkippedDraft or
            ActionHostStatus.SkippedClosed;
        var disposition = skipped
            ? ActionHostStateDisposition.NotAccessed
            : status == ActionHostStatus.StateConflict
                ? ActionHostStateDisposition.Conflict
                : ActionHostStateDisposition.NotCommitted;
        _ = StateWasAccessed;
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
                out var expected) &&
            expected is { } code &&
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

    private static bool IsNonFatal(Exception exception) =>
        exception is not OutOfMemoryException and
        not StackOverflowException and
        not AccessViolationException;
}

// Capability-bearing prepared invocation. Never serialize or retain beyond its callback.
internal sealed record ActionHostPreparedReview(
    ActionHostLaunchContract Launch,
    ActionHostAuthorizer.AuthorizedInvocation Invocation,
    ActionHostTrustedPolicy Policy,
    BoundedReviewedSnapshotLease Snapshot,
    ArtifactStateRestoreRequest RestoreRequest,
    SolusFreshHostContext? FreshContext,
    ActionHostTransactionJournal Journal,
    ActionHostTimeBudget TimeBudget,
    IActionHostReviewedSnapshotTransportFactory RevalidationFactory,
    CancellationToken CancellationToken)
{
    public override string ToString() => "[PRIVATE]";
}

internal sealed class ActionHostPreparedResult<T> where T : class
{
    private ActionHostPreparedResult(T? value, ActionHostCompletion? failure)
    { Value = value; Failure = failure; }
    internal T? Value { get; }
    internal ActionHostCompletion? Failure { get; }
    internal static ActionHostPreparedResult<T> Completed(T value) => new(
        value ?? throw new ArgumentNullException(nameof(value)), null);
    internal static ActionHostPreparedResult<T> Rejected(ActionHostCompletion failure) => new(null, failure);
    public override string ToString() => nameof(ActionHostPreparedResult<T>);
}
