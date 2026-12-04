using System.Collections.Immutable;
using System.Security.Cryptography;
using AgenticPrReview.Runtime.Host.State.Locator;
using AgenticPrReview.Runtime.Host.State.OpaqueStore;

namespace AgenticPrReview.Runtime.Host.State.Lineage;

internal sealed record ScopedStateInventoryResult(
    string Code,
    ScopedStateInventorySnapshot? Snapshot,
    StateReconciliationTerminal? DiagnosticTerminal,
    StateReconciliationStage DiagnosticSubstage = StateReconciliationStage.Unclassified)
{
    internal bool Succeeded =>
        StringComparer.Ordinal.Equals(Code, LineageCodes.Ready) &&
        Snapshot is not null;

    internal static ScopedStateInventoryResult Success(
        ScopedStateInventorySnapshot snapshot) =>
        new(LineageCodes.Ready, snapshot, null);

    internal static ScopedStateInventoryResult Fail(
        string code,
        StateReconciliationTerminal? diagnosticTerminal = null,
        StateReconciliationStage diagnosticSubstage = StateReconciliationStage.Unclassified) =>
        new(code, null, diagnosticTerminal, diagnosticSubstage);
}

internal sealed class ScopedStateInventory
{
    private static readonly TimeSpan[] CleanupReadbackDelays =
    [
        TimeSpan.FromMilliseconds(250),
        TimeSpan.FromSeconds(1),
        TimeSpan.FromSeconds(2),
    ];

    private readonly IRestrictedStateStore store;
    private readonly OpaqueStoreObjectMetadata? currentCleanup;
    private readonly TimeProvider timeProvider;

    internal ScopedStateInventory(
        IRestrictedStateStore store,
        OpaqueStoreObjectMetadata? currentCleanup = null,
        TimeProvider? timeProvider = null)
    {
        this.store = store ?? throw new ArgumentNullException(nameof(store));
        this.currentCleanup = currentCleanup;
        this.timeProvider = timeProvider ?? TimeProvider.System;
    }

    private async Task<T> ReadCurrentCleanupAsync<T>(
        Func<CancellationToken, Task<T>> read,
        Func<T, OpaqueStoreFailure> failure,
        CancellationToken cancellationToken)
    {
        var result = await read(cancellationToken).ConfigureAwait(false);
        if (failure(result) != OpaqueStoreFailure.NotFound)
            return result;

        var deadline = (timeProvider as IStateReconciliationDeadline)?.ReconciliationToken
            ?? CancellationToken.None;
        using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, deadline);
        foreach (var delay in CleanupReadbackDelays)
        {
            await Task.Delay(delay, timeProvider, lifetime.Token)
                .ConfigureAwait(false);
            result = await read(lifetime.Token).ConfigureAwait(false);
            if (failure(result) != OpaqueStoreFailure.NotFound)
                break;
        }
        return result;
    }

    internal async Task<ScopedStateInventoryResult> ReadAsync(
        LocatorContext context,
        AuthorizedLocatorAccess access,
        LineageBaseScope scope,
        string baseScopeDigest,
        CancellationToken cancellationToken,
        StateConflictTrace? cleanupAuthorizationTrace = null,
        StateConflictTrace? stateReadTrace = null,
        OpaqueStoreCleanupListRetry? cleanupAuthorizationRetry = null)
    {
        if (!LineageBaseScopeCodec.TryEncode(scope, out var canonicalScope) ||
            !LineageValidation.IsSha256(baseScopeDigest))
        {
            cleanupAuthorizationTrace?.NoteReconciliation(StateReconciliationDetail.CleanupAuthorizationInventory,
                StateReconciliationTerminal.Invalid);
            return ScopedStateInventoryResult.Fail(LineageCodes.Invalid);
        }

        try
        {
            var names = ImmutableDictionary.CreateBuilder<
                StateObjectClass,
                OpaqueStoreName>();
            var references = ImmutableArray.CreateBuilder<(
                StateObjectClass ObjectClass,
                OpaqueStoreObjectMetadata Metadata)>();

            // Phase one is complete exact listing and metadata validation for
            // every class. No epoch/session derivation occurs in this method.
            var listing = ImmutableDictionary.CreateBuilder<StateObjectClass, OpaqueStoreListRequest>();
            foreach (var objectClass in StateObjectClasses.Scoped)
            {
                if (!context.TryDeriveOpaqueName(
                        access,
                        StateObjectClasses.ToWireName(objectClass),
                        canonicalScope,
                        out var name) ||
                    name is null)
                {
                    cleanupAuthorizationTrace?.NoteReconciliation(StateReconciliationDetail.CleanupAuthorizationInventory);
                    return ScopedStateInventoryResult.Fail(
                        LineageCodes.AccessDenied);
                }

                names.Add(objectClass, name);
                listing.Add(objectClass, new OpaqueStoreListRequest(name,
                    LineageFormat.MaximumPhysicalPerClass,
                    LineageFormat.MaximumEnvelopeBytesForClass(objectClass))
                {
                    CleanupBadGatewayRetry = cleanupAuthorizationRetry,
                });
            }

            OpaqueStoreListResult? batchResult = null;
            ILookup<OpaqueStoreName, OpaqueStoreObjectReference>? batchReferences = null;
            // The current cleanup marker has a separate visibility schedule.
            // Keep those exact reads on their existing per-family path.
            if (currentCleanup is null && store is IRestrictedStateBatchListStore { SupportsExactBatchList: true } batch)
            {
                batchResult = await batch.ListExactBatchAsync(
                    StateObjectClasses.Scoped.Select(objectClass => listing[objectClass]).ToImmutableArray(),
                    cancellationToken).ConfigureAwait(false);
                if (batchResult.Succeeded)
                {
                    var authorizedNames = names.Values.ToHashSet();
                    if (batchResult.Objects.Any(reference => !authorizedNames.Contains(reference.Name)))
                        batchResult = OpaqueStoreListResult.Fail(OpaqueStoreFailure.Invalid);
                    else
                        batchReferences = batchResult.Objects.ToLookup(reference => reference.Name);
                }
            }

            foreach (var objectClass in StateObjectClasses.Scoped)
            {
                var listRequest = listing[objectClass];
                var name = listRequest.Name;
                var exactCleanupFamily = objectClass == StateObjectClass.Cleanup &&
                    currentCleanup?.Reference.Name == name;
                bool MissingCleanup(OpaqueStoreListResult result) =>
                    result.Succeeded && result.Complete &&
                    result.Objects.Length <= listRequest.MaximumObjects &&
                    result.Objects.All(reference => reference.Name == name) &&
                    !result.Objects.Contains(currentCleanup!.Reference);
                OpaqueStoreListResult list;
                if (batchReferences is not null)
                    list = new(OpaqueStoreFailure.None, batchReferences[name].ToImmutableArray(), Complete: true);
                else if (batchResult is not null)
                    list = batchResult;
                else if (exactCleanupFamily)
                    list = await ReadCurrentCleanupAsync(token => store.ListExactAsync(listRequest, token),
                        result => MissingCleanup(result) ? OpaqueStoreFailure.NotFound : OpaqueStoreFailure.None,
                        cancellationToken).ConfigureAwait(false);
                else
                    list = await store.ListExactAsync(listRequest, cancellationToken).ConfigureAwait(false);
                if (exactCleanupFamily && MissingCleanup(list))
                {
                    stateReadTrace?.NoteStateReadFailure(StateReadOperation.List, OpaqueStoreFailure.NotFound);
                    return ScopedStateInventoryResult.Fail(
                        LineageCodes.Unavailable, StateReconciliationTerminal.TargetAbsent);
                }
                if (list.Failure == OpaqueStoreFailure.Incomplete ||
                    list.Failure == OpaqueStoreFailure.None &&
                    (!list.Complete ||
                    (!list.Objects.IsDefault &&
                        list.Objects.Length >
                            LineageFormat.MaximumPhysicalPerClass)))
                {
                    var terminal = list.CountSkew
                        ? StateReconciliationTerminal.CensusUnstable
                        : StateReconciliationTerminal.Incomplete;
                    stateReadTrace?.NoteStateReadFailure(StateReadOperation.List, OpaqueStoreFailure.Incomplete,
                        list.CountSkew ? OpaqueStoreReadFailureDetail.CensusUnstable : list.ReadFailureDetail);
                    cleanupAuthorizationTrace?.NoteReconciliation(StateReconciliationDetail.CleanupAuthorizationList, terminal);
                    return ScopedStateInventoryResult.Fail(LineageCodes.Conflict, terminal);
                }

                if (!list.Succeeded ||
                    list.Objects.Any(reference => reference.Name != name))
                {
                    stateReadTrace?.NoteStateReadFailure(StateReadOperation.List,
                        list.Failure == OpaqueStoreFailure.None ? OpaqueStoreFailure.Invalid : list.Failure,
                        list.ReadFailureDetail);
                    cleanupAuthorizationTrace?.NoteReconciliation(StateReconciliationDetail.CleanupAuthorizationList,
                        CleanupAuthorizationTerminal(list.Failure));
                    return ScopedStateInventoryResult.Fail(
                        MapFailure(list.Failure),
                        DiagnosticTerminal(list.Failure),
                        list.Failure switch
                        {
                            OpaqueStoreFailure.Duplicate => list.DuplicateReason switch
                            {
                                OpaqueStoreListDuplicateReason.DescriptorMissing => StateReconciliationStage.AnchorListDuplicateDescriptorMissing,
                                OpaqueStoreListDuplicateReason.DescriptorChanged => StateReconciliationStage.AnchorListDuplicateDescriptorChanged,
                                OpaqueStoreListDuplicateReason.RepeatedAfterRefresh => StateReconciliationStage.AnchorListDuplicateRepeatedAfterRefresh,
                                _ => StateReconciliationStage.AnchorListDuplicate,
                            },
                            OpaqueStoreFailure.Conflict => StateReconciliationStage.AnchorListConflict,
                            _ => StateReconciliationStage.Unclassified,
                        });
                }

                foreach (var reference in list.Objects.OrderBy(
                    value => value.ObjectId.Value,
                    StringComparer.Ordinal))
                {
                    var request = new OpaqueStoreMetadataRequest(reference,
                        LineageFormat.MaximumEnvelopeBytesForClass(objectClass));
                    var exactCleanup = objectClass == StateObjectClass.Cleanup &&
                        currentCleanup?.Reference == reference;
                    var metadata = exactCleanup
                        ? await ReadCurrentCleanupAsync(token => store.ReadMetadataAsync(request, token),
                            result => result.Failure, cancellationToken).ConfigureAwait(false)
                        : await store.ReadMetadataAsync(request, cancellationToken).ConfigureAwait(false);
                    if (exactCleanup && metadata.Succeeded && metadata.Metadata != currentCleanup)
                    {
                        stateReadTrace?.NoteStateReadFailure(StateReadOperation.Metadata, OpaqueStoreFailure.Conflict);
                        return ScopedStateInventoryResult.Fail(
                            LineageCodes.Conflict, StateReconciliationTerminal.Conflict);
                    }
                    if (!metadata.Succeeded ||
                        metadata.Metadata is null ||
                        metadata.Metadata.Reference != reference)
                    {
                        stateReadTrace?.NoteStateReadFailure(StateReadOperation.Metadata,
                            metadata.Failure == OpaqueStoreFailure.None ? OpaqueStoreFailure.Invalid : metadata.Failure,
                            metadata.ReadFailureDetail);
                        cleanupAuthorizationTrace?.NoteReconciliation(StateReconciliationDetail.CleanupAuthorizationMetadata,
                            CleanupAuthorizationTerminal(metadata.Failure));
                        return ScopedStateInventoryResult.Fail(
                            MapFailure(metadata.Failure),
                            DiagnosticTerminal(metadata.Failure, exactCleanup),
                            ConflictSubstage(metadata.Failure, StateReconciliationStage.AnchorMetadataConflict));
                    }

                    if (metadata.Metadata.Size >
                        LineageFormat.MaximumEnvelopeBytesForClass(objectClass))
                    {
                        stateReadTrace?.NoteStateReadFailure(StateReadOperation.Metadata, OpaqueStoreFailure.Invalid);
                        cleanupAuthorizationTrace?.NoteReconciliation(StateReconciliationDetail.CleanupAuthorizationMetadata,
                            StateReconciliationTerminal.Invalid);
                        return ScopedStateInventoryResult.Fail(LineageCodes.Unavailable);
                    }

                    references.Add((objectClass, metadata.Metadata));
                    if (references.Count > LineageFormat.MaximumScopedObjects)
                    {
                        cleanupAuthorizationTrace?.NoteReconciliation(StateReconciliationDetail.CleanupAuthorizationInventory,
                            StateReconciliationTerminal.Conflict);
                        return ScopedStateInventoryResult.Fail(
                            LineageCodes.Conflict,
                            diagnosticSubstage: StateReconciliationStage.AnchorInventoryOverflow);
                    }
                }
            }

            // Phase two authenticates bounded envelopes only after the full
            // physical inventory is known.
            var authenticated = ImmutableArray.CreateBuilder<
                AuthenticatedStateObject>(references.Count);
            var underRetained = ImmutableArray.CreateBuilder<
                AuthenticatedStateObject>();
            var unknown = ImmutableArray.CreateBuilder<UnknownStateObject>();
            foreach (var item in references)
            {
                var request = new OpaqueStoreDownloadRequest(item.Metadata,
                    LineageFormat.MaximumEnvelopeBytesForClass(item.ObjectClass));
                var exactCleanup = item.ObjectClass == StateObjectClass.Cleanup && item.Metadata == currentCleanup;
                var download = exactCleanup
                    ? await ReadCurrentCleanupAsync(token => store.DownloadAsync(request, token),
                        result => result.Failure, cancellationToken).ConfigureAwait(false)
                    : await store.DownloadAsync(request, cancellationToken).ConfigureAwait(false);
                if (!download.Succeeded || download.Metadata != item.Metadata)
                {
                    if (download.Failure == OpaqueStoreFailure.Expired)
                    {
                        unknown.Add(new UnknownStateObject(
                            item.Metadata,
                            LineageCodes.Unavailable));
                        continue;
                    }

                    stateReadTrace?.NoteStateReadFailure(StateReadOperation.Download,
                        download.Failure == OpaqueStoreFailure.None ? OpaqueStoreFailure.Invalid : download.Failure,
                        download.ReadFailureDetail);
                    cleanupAuthorizationTrace?.NoteReconciliation(StateReconciliationDetail.CleanupAuthorizationDownload,
                        CleanupAuthorizationTerminal(download.Failure));
                    return ScopedStateInventoryResult.Fail(
                        MapFailure(download.Failure),
                        DiagnosticTerminal(download.Failure, exactCleanup),
                        ConflictSubstage(download.Failure, StateReconciliationStage.AnchorDownloadConflict));
                }

                if (!StateControlEnvelopeV1Codec.TryDecrypt(
                        context,
                        access,
                        item.Metadata.Reference.Name,
                        download.EncryptedBytes.Span,
                        out var header,
                        out var payload,
                        out var code) ||
                    header is null)
                {
                    CryptographicOperations.ZeroMemory(payload);
                    if (StringComparer.Ordinal.Equals(
                            code,
                            LineageCodes.KeyUnavailable))
                    {
                        unknown.Add(new UnknownStateObject(
                            item.Metadata,
                            code));
                        continue;
                    }

                    cleanupAuthorizationTrace?.NoteCleanupAuthorizationLineageFailure(
                        StateReconciliationDetail.CleanupAuthorizationAuthentication, code);
                    return ScopedStateInventoryResult.Fail(code);
                }

                if (!StringComparer.Ordinal.Equals(
                        header.BaseScopeDigest,
                        baseScopeDigest) ||
                    header.ObjectClass != item.ObjectClass)
                {
                    CryptographicOperations.ZeroMemory(payload);
                    cleanupAuthorizationTrace?.NoteReconciliation(StateReconciliationDetail.CleanupAuthorizationAuthentication,
                        StateReconciliationTerminal.AuthenticationFailed);
                    return ScopedStateInventoryResult.Fail(
                        LineageCodes.AuthenticationFailed);
                }

                if (header.ObjectClass == StateObjectClass.ContextClaim &&
                    (!SolusContextClaimRecordCodec.TryDecode(payload, out var claim) ||
                        claim is null || !SolusContextClaimRecordCodec.MatchesHeader(claim, header)))
                {
                    CryptographicOperations.ZeroMemory(payload);
                    cleanupAuthorizationTrace?.NoteReconciliation(StateReconciliationDetail.CleanupAuthorizationAuthentication,
                        StateReconciliationTerminal.AuthenticationFailed);
                    return ScopedStateInventoryResult.Fail(LineageCodes.AuthenticationFailed);
                }

                if (item.Metadata.ExpiresAtUnixSeconds <
                    header.RequiredPlatformExpiresAtUnixSeconds)
                {
                    underRetained.Add(new AuthenticatedStateObject(
                        item.Metadata,
                        header,
                        payload));
                    continue;
                }

                authenticated.Add(new AuthenticatedStateObject(
                    item.Metadata,
                    header,
                    payload));
            }

            return ScopedStateInventoryResult.Success(
                new ScopedStateInventorySnapshot(
                    names.ToImmutable(),
                    authenticated.ToImmutable(),
                    underRetained.ToImmutable(),
                    unknown.ToImmutable(),
                    references.Count));
        }
        catch (OperationCanceledException)
        {
            cleanupAuthorizationTrace?.NoteReconciliation(StateReconciliationDetail.CleanupAuthorizationInventory,
                StateReconciliationTerminal.Cancelled);
            return ScopedStateInventoryResult.Fail(
                LineageCodes.Unavailable,
                StateReconciliationTerminal.Cancelled);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(canonicalScope);
        }
    }

    internal static void Clear(ScopedStateInventorySnapshot? snapshot)
    {
        if (snapshot is null)
        {
            return;
        }

        foreach (var item in snapshot.Authenticated)
        {
            CryptographicOperations.ZeroMemory(item.Payload);
        }

        foreach (var item in snapshot.UnderRetained)
        {
            CryptographicOperations.ZeroMemory(item.Payload);
        }
    }

    private static string MapFailure(OpaqueStoreFailure failure) =>
        failure switch
        {
            OpaqueStoreFailure.Incomplete or
                OpaqueStoreFailure.Conflict or
                OpaqueStoreFailure.Duplicate => LineageCodes.Conflict,
            OpaqueStoreFailure.Cleanup => LineageCodes.CleanupFailed,
            _ => LineageCodes.Unavailable,
        };

    private static StateReconciliationStage ConflictSubstage(
        OpaqueStoreFailure failure, StateReconciliationStage stage) =>
        MapFailure(failure) == LineageCodes.Conflict ? stage : StateReconciliationStage.Unclassified;

    // This classification only feeds the production summary. The existing
    // DiagnosticTerminal below is also consumed by readback retry policy.
    private static StateReconciliationTerminal? CleanupAuthorizationTerminal(OpaqueStoreFailure failure) =>
        failure switch
        {
            OpaqueStoreFailure.None or OpaqueStoreFailure.Invalid => StateReconciliationTerminal.Invalid,
            OpaqueStoreFailure.Cancelled => StateReconciliationTerminal.Cancelled,
            OpaqueStoreFailure.NotFound => StateReconciliationTerminal.TargetAbsent,
            OpaqueStoreFailure.Incomplete => StateReconciliationTerminal.Incomplete,
            OpaqueStoreFailure.Duplicate or OpaqueStoreFailure.Conflict => StateReconciliationTerminal.Conflict,
            OpaqueStoreFailure.Expired => StateReconciliationTerminal.RetentionFailed,
            OpaqueStoreFailure.DigestMismatch => StateReconciliationTerminal.AuthenticationFailed,
            OpaqueStoreFailure.Io or OpaqueStoreFailure.OutcomeUnknown => StateReconciliationTerminal.Unavailable,
            OpaqueStoreFailure.Cleanup => StateReconciliationTerminal.CleanupFailed,
            _ => null,
        };

    private static StateReconciliationTerminal? DiagnosticTerminal(
        OpaqueStoreFailure failure, bool exactCleanup = false) => failure switch
        {
        OpaqueStoreFailure.NotFound when exactCleanup =>
            StateReconciliationTerminal.TargetAbsent,
        OpaqueStoreFailure.DigestMismatch when exactCleanup =>
            StateReconciliationTerminal.AuthenticationFailed,
        OpaqueStoreFailure.Io or OpaqueStoreFailure.OutcomeUnknown when exactCleanup =>
            StateReconciliationTerminal.Unavailable,
        OpaqueStoreFailure.Conflict or OpaqueStoreFailure.Duplicate when exactCleanup =>
            StateReconciliationTerminal.Conflict,
        OpaqueStoreFailure.Cleanup when exactCleanup =>
            StateReconciliationTerminal.CleanupFailed,
        OpaqueStoreFailure.Invalid when exactCleanup =>
            StateReconciliationTerminal.Invalid,
            OpaqueStoreFailure.Incomplete =>
                StateReconciliationTerminal.Incomplete,
            OpaqueStoreFailure.Cancelled =>
                StateReconciliationTerminal.Cancelled,
            _ => null,
        };
}
