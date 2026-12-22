// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import {
    Constants,
    type INimiManagedStorage,
    type IStorage,
    Logger,
    type NimiStorageStatusSnapshot,
    type RecentDocumentDTO,
} from "@chili3d/core";
import {
    getNimiShell,
    isNimiConnectionRequiredResult,
    type NimiAppScope,
    type NimiAppSessionSnapshot,
    type NimiRequireRuntimeOptions,
    type NimiRequireRuntimeResult,
    type NimiScopeChangeReason,
    type NimiShellElement,
    requireNimiRuntime,
    waitForNimiShell,
} from "@nimiplatform/app-shell";
import { isNimiStorageNotFoundError } from "@nimiplatform/sdk/app";
import type { NimiJsonValue } from "@nimiplatform/sdk/contracts";
import { IndexedDBStorage } from "./indexedDBStorage";

export const GUEST_DB_NAME = "chili3d-guest";
export const NIMI_RECENTS_JSON_PATH = "chili3d-recents-v1.json";
export const NIMI_DOCUMENT_ASSET_PREFIX = "chili3d/v1/documents/";
export const NIMI_THUMBNAIL_ASSET_PREFIX = "chili3d/v1/thumbnails/";
const ASSET_WRITE_CHUNK_BYTES = 512 * 1024;
const PAGE_SIZE = 20;

interface StoredRecentRecord {
    readonly id: string;
    readonly name: string;
    readonly date: number;
    readonly thumbnailPath?: string;
}

interface StoredRecentsIndex {
    readonly format: "chili3d.recents/v1";
    readonly items: StoredRecentRecord[];
}

export interface NimiScopeChangeDetail {
    readonly scope: NimiAppScope | null;
    readonly viewKey?: string | null;
    readonly retained?: boolean;
    readonly reason?: NimiScopeChangeReason;
}

export interface NimiHybridStorageOptions {
    readonly guestStorage?: IStorage;
    readonly getShell?: () => NimiShellElement | null;
    readonly waitForShell?: () => Promise<NimiShellElement>;
    readonly requireRuntime?: (options?: NimiRequireRuntimeOptions) => Promise<NimiRequireRuntimeResult>;
    readonly autoAttachShell?: boolean;
}

function encodeAssetSegment(id: string): string {
    return encodeURIComponent(id).replace(/%/gu, "_");
}

export function documentAssetPath(id: string): string {
    return `${NIMI_DOCUMENT_ASSET_PREFIX}${encodeAssetSegment(id)}.chili.json`;
}

export function thumbnailAssetPath(id: string): string {
    return `${NIMI_THUMBNAIL_ASSET_PREFIX}${encodeAssetSegment(id)}.thumb.txt`;
}

/**
 * Normalizes any value to a strict `NimiJsonValue` (`undefined` optional fields stripped,
 * Dates serialized) before invoking `scope.client.storage.writeJson`.
 */
export function normalizeJsonPayload<T>(payload: T): NimiJsonValue {
    return JSON.parse(JSON.stringify(payload)) as NimiJsonValue;
}

/**
 * Determines whether a `nimi:scope-change` event with `scope === null` represents an explicit
 * sign-out/revocation/manual disconnect (which clears in-memory private Nimi PC caches) versus
 * a transient disconnect (which must preserve retained view state and local workspace data).
 */
export function isExplicitScopeClear(detail?: NimiScopeChangeDetail | null): boolean {
    if (!detail) return false;
    if (detail.retained === true || detail.reason === "transient-disconnect") {
        return false;
    }
    if (detail.retained === false) return true;
    return (
        detail.reason === "signed-out"
        || detail.reason === "revoked"
        || detail.reason === "manual-disconnect"
        || detail.reason === "session-changed"
    );
}

export { isNimiStorageNotFoundError };

function asChunkedStream(bytes: Uint8Array): AsyncIterable<Uint8Array> {
    return {
        async *[Symbol.asyncIterator]() {
            if (bytes.byteLength === 0) return;
            for (let offset = 0; offset < bytes.byteLength; offset += ASSET_WRITE_CHUNK_BYTES) {
                const end = Math.min(bytes.byteLength, offset + ASSET_WRITE_CHUNK_BYTES);
                yield bytes.subarray(offset, end);
            }
        },
    };
}

async function readAssetBytes(scope: NimiAppScope, relativePath: string): Promise<Uint8Array> {
    const result = await scope.client.storage.assets.read({ relativePath });
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of result.body) {
        chunks.push(chunk);
        total += chunk.byteLength;
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return merged;
}

async function writeAssetBytes(
    scope: NimiAppScope,
    relativePath: string,
    bytes: Uint8Array,
    mediaType: string,
): Promise<void> {
    await scope.client.storage.assets.write({
        relativePath,
        body: bytes.byteLength > ASSET_WRITE_CHUNK_BYTES ? asChunkedStream(bytes) : bytes,
        mediaType,
        overwrite: true,
    });
}

function parseRecentsIndex(raw: unknown): StoredRecentRecord[] {
    if (!raw || typeof raw !== "object") return [];
    const obj = raw as { items?: unknown };
    if (!Array.isArray(obj.items)) return [];
    const records: StoredRecentRecord[] = [];
    for (const entry of obj.items) {
        if (!entry || typeof entry !== "object") continue;
        const rec = entry as Record<string, unknown>;
        if (typeof rec["id"] !== "string" || typeof rec["name"] !== "string") continue;
        const date = typeof rec["date"] === "number" && Number.isFinite(rec["date"]) ? rec["date"] : 0;
        const thumbnailPath = typeof rec["thumbnailPath"] === "string" ? rec["thumbnailPath"] : undefined;
        records.push({
            id: rec["id"],
            name: rec["name"],
            date,
            ...(thumbnailPath ? { thumbnailPath } : {}),
        });
    }
    return records;
}

/**
 * Dual-partition storage adapter for Chili3D on Nimi Desktop (`managed-web`) and Hosted Web (`web`).
 *
 * - **Guest mode (disconnected)**: persists exclusively to an isolated local IndexedDB
 *   database (`chili3d-guest`). Never contacts Nimi Runtime or opens Nimi Center on startup.
 * - **Connected Nimi PC mode (`scope !== null`)**: persists full CAD documents to Nimi Runtime
 *   managed `assets` (supporting >256 KiB projects) and maintains a lightweight recents index
 *   in Runtime JSON storage (`chili3d-recents-v1.json`).
 * - **Transient-disconnect safety**: respects `retained` / `reason` on `nimi:scope-change` and
 *   `nimi:disconnected`, never wiping local projects or retained state on transient blips, and
 *   clearing private in-memory Nimi PC recents caches only on explicit sign-out, revocation,
 *   manual disconnect, or account switch.
 */
export class NimiHybridStorage implements INimiManagedStorage {
    readonly isNimiManagedStorage = true as const;

    private readonly guestStorage: IStorage;
    private readonly getShellFn: () => NimiShellElement | null;
    private readonly waitForShellFn: () => Promise<NimiShellElement>;
    private readonly requireRuntimeFn: (
        options?: NimiRequireRuntimeOptions,
    ) => Promise<NimiRequireRuntimeResult>;

    private activeScope: NimiAppScope | null = null;
    private activeViewKey: string | null = null;
    private recentsCache: StoredRecentRecord[] | null = null;
    private recentsCacheScope: NimiAppScope | null = null;
    private readonly thumbnailCache = new Map<string, string>();
    private readonly listeners = new Set<(status: NimiStorageStatusSnapshot) => void>();
    private attachedShell: NimiShellElement | null = null;
    private guestInitialized = false;
    private disposed = false;

    constructor(options: NimiHybridStorageOptions = {}) {
        this.guestStorage = options.guestStorage ?? new IndexedDBStorage();
        this.getShellFn = options.getShell ?? (() => (typeof document !== "undefined" ? getNimiShell() : null));
        this.waitForShellFn = options.waitForShell ?? (() => waitForNimiShell({ timeoutMs: 10_000 }));
        this.requireRuntimeFn = options.requireRuntime ?? requireNimiRuntime;

        if (options.autoAttachShell !== false) {
            this.initPassiveShellLifecycle();
        }
    }

    getStatus(): NimiStorageStatusSnapshot {
        const connected = this.activeScope !== null && !this.activeScope.signal.aborted;
        return {
            mode: connected ? "nimi-pc" : "guest",
            viewKey: connected ? this.activeViewKey : null,
        };
    }

    subscribeStatus(listener: (status: NimiStorageStatusSnapshot) => void): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    private emitStatus(): void {
        const snapshot = this.getStatus();
        for (const listener of this.listeners) {
            try {
                listener(snapshot);
            } catch (error) {
                Logger.warn("Nimi storage status listener failed", error);
            }
        }
    }

    private initPassiveShellLifecycle(): void {
        const immediate = this.getShellFn();
        if (immediate) {
            this.attachShell(immediate);
            return;
        }
        if (typeof document !== "undefined" && document.querySelector("nimi-shell")) {
            void this.waitForShellFn()
                .then((shell) => {
                    if (!this.disposed) this.attachShell(shell);
                })
                .catch(() => undefined);
        }
    }

    attachShell(shell: NimiShellElement): void {
        if (this.attachedShell === shell) return;
        this.detachShell();
        this.attachedShell = shell;
        shell.addEventListener("nimi:ready", this.handleSnapshotEvent);
        shell.addEventListener("nimi:state-change", this.handleSnapshotEvent);
        shell.addEventListener("nimi:scope-change", this.handleScopeChangeEvent);
        shell.addEventListener("nimi:revoked", this.handleRevokedEvent);
        shell.addEventListener("nimi:disconnected", this.handleDisconnectedEvent);
        if (shell.snapshot) {
            this.reconcileSnapshot(shell.snapshot);
        }
    }

    dispose(): void {
        this.disposed = true;
        this.detachShell();
        this.clearAuthenticatedState();
    }

    private detachShell(): void {
        if (!this.attachedShell) return;
        this.attachedShell.removeEventListener("nimi:ready", this.handleSnapshotEvent);
        this.attachedShell.removeEventListener("nimi:state-change", this.handleSnapshotEvent);
        this.attachedShell.removeEventListener("nimi:scope-change", this.handleScopeChangeEvent);
        this.attachedShell.removeEventListener("nimi:revoked", this.handleRevokedEvent);
        this.attachedShell.removeEventListener("nimi:disconnected", this.handleDisconnectedEvent);
        this.attachedShell = null;
    }

    private resolveStableViewKey(
        shell: NimiShellElement | null,
        scope: NimiAppScope,
        explicitViewKey?: string | null,
    ): string | null {
        const snapshot = shell?.snapshot;
        if (snapshot?.revoked) {
            return null;
        }
        const snapshotView = snapshot?.view ?? null;
        if (snapshotView && snapshotView.scope === scope) {
            return snapshotView.viewKey;
        }
        if (typeof explicitViewKey === "string" && explicitViewKey.trim().length > 0) {
            return explicitViewKey.trim();
        }
        if (snapshotView) {
            return snapshotView.viewKey;
        }
        return null;
    }

    private reconcileSnapshot(snapshot: NimiAppSessionSnapshot): void {
        if (snapshot.revoked) {
            this.clearAuthenticatedAndNotify();
            return;
        }
        const view = snapshot.view ?? null;
        if (view?.scope && !view.scope.signal.aborted) {
            if (this.activeScope !== view.scope || this.activeViewKey !== view.viewKey) {
                this.applyScope(view.scope, view.viewKey);
            }
            return;
        }

        const isExplicitClear =
            snapshot.identity.status === "signed-out"
            || (snapshot.runtime.status === "disconnected"
                && snapshot.runtime.reason === "manual-disconnect");
        if (isExplicitClear) {
            this.clearAuthenticatedAndNotify();
            return;
        }

        if (view !== null) {
            if (this.activeViewKey !== null && this.activeViewKey !== view.viewKey) {
                this.clearAuthenticatedState();
            }
            this.detachScopeTransiently(view.viewKey);
            return;
        }

        // `view === null` without revocation: do not treat as revocation, only clear stale
        // authenticated cache if an authenticated session was previously bound.
        if (this.activeScope !== null || this.activeViewKey !== null) {
            this.clearAuthenticatedAndNotify();
        }
    }

    private readonly handleSnapshotEvent = (ev: Event) => {
        const detail = (ev as CustomEvent<{ readonly snapshot?: NimiAppSessionSnapshot }>).detail;
        const snapshot = detail?.snapshot ?? this.attachedShell?.snapshot;
        if (snapshot) {
            this.reconcileSnapshot(snapshot);
        }
    };

    private readonly handleScopeChangeEvent = (ev: Event) => {
        const detail = (ev as CustomEvent<NimiScopeChangeDetail>).detail;
        if (this.attachedShell?.snapshot?.revoked || detail?.reason === "revoked") {
            this.clearAuthenticatedAndNotify();
            return;
        }
        if (detail?.scope) {
            const stableViewKey = this.resolveStableViewKey(
                this.attachedShell,
                detail.scope,
                detail.viewKey,
            );
            this.applyScope(detail.scope, stableViewKey);
            return;
        }
        if (isExplicitScopeClear(detail)) {
            this.clearAuthenticatedAndNotify();
        } else {
            const retainedKey =
                detail && "viewKey" in detail
                    ? (detail.viewKey ?? null)
                    : (this.attachedShell?.snapshot?.view?.viewKey ?? null);
            if (this.activeViewKey !== null && retainedKey !== null && this.activeViewKey !== retainedKey) {
                this.clearAuthenticatedState();
            }
            this.detachScopeTransiently(retainedKey);
        }
    };

    private readonly handleRevokedEvent = () => {
        this.clearAuthenticatedAndNotify();
    };

    private readonly handleDisconnectedEvent = (ev: Event) => {
        const detail = (ev as CustomEvent<{ manual?: boolean; retained?: boolean }>).detail;
        const explicitClear =
            detail?.retained === false
            || (detail?.retained !== true && detail?.manual === true);
        if (explicitClear) {
            this.clearAuthenticatedAndNotify();
        } else {
            this.detachScopeTransiently(this.attachedShell?.snapshot?.view?.viewKey ?? undefined);
        }
    };

    applyScope(scope: NimiAppScope | null, stableViewKey?: string | null): void {
        const nextValid = scope && !scope.signal.aborted ? scope : null;
        if (!nextValid) {
            this.clearAuthenticatedAndNotify();
            return;
        }

        const resolvedViewKey = this.resolveStableViewKey(
            this.attachedShell ?? this.getShellFn(),
            nextValid,
            stableViewKey,
        );
        if (!resolvedViewKey) {
            this.clearAuthenticatedAndNotify();
            return;
        }

        const previousViewKey = this.activeViewKey;
        const switchedAccount = previousViewKey !== null && previousViewKey !== resolvedViewKey;
        if (switchedAccount) {
            // Clear cached private metadata immediately when switching to a different stable viewKey.
            // Preserve recents/thumbnails across same-view transient disconnect + reconnect!
            this.recentsCache = null;
            this.recentsCacheScope = null;
            this.thumbnailCache.clear();
        }
        this.activeScope = nextValid;
        this.activeViewKey = resolvedViewKey;
        nextValid.signal.addEventListener(
            "abort",
            () => {
                // Only detach the aborted scope handle here; explicit sign-out/revocation events
                // own clearing private caches so transient disconnects never wipe retained state.
                if (this.activeScope === nextValid) {
                    this.activeScope = null;
                }
            },
            { once: true },
        );

        this.emitStatus();
    }

    private detachScopeTransiently(retainedViewKey?: string | null): void {
        this.activeScope = null;
        if (typeof retainedViewKey === "string" && retainedViewKey.length > 0) {
            this.activeViewKey = retainedViewKey;
        }
    }

    private clearAuthenticatedAndNotify(): void {
        const changed =
            this.activeScope !== null
            || this.activeViewKey !== null
            || this.recentsCache !== null
            || this.thumbnailCache.size > 0;
        this.clearAuthenticatedState();
        if (changed) this.emitStatus();
    }

    private clearAuthenticatedState(): void {
        this.activeScope = null;
        this.activeViewKey = null;
        this.recentsCache = null;
        this.recentsCacheScope = null;
        this.thumbnailCache.clear();
    }

    async connectNimiStorage(): Promise<boolean> {
        const result = await this.requireRuntimeFn({
            feature: "Nimi PC Storage",
            action: "storage",
        });
        if (!result.ok) {
            if (isNimiConnectionRequiredResult(result)) return false;
            return false;
        }
        const stableViewKey = this.resolveStableViewKey(
            this.attachedShell ?? this.getShellFn(),
            result.scope,
        );
        if (!stableViewKey) {
            return false;
        }
        this.applyScope(result.scope, stableViewKey);
        return true;
    }

    private async ensureGuestDB(): Promise<void> {
        if (this.guestInitialized) return;
        await this.guestStorage.createDBIfNeeded(GUEST_DB_NAME, [
            Constants.DocumentTable,
            Constants.RecentTable,
        ]);
        this.guestInitialized = true;
    }

    private getLiveScopeOrThrow(): NimiAppScope | null {
        if (this.activeScope) {
            if (this.activeScope.signal.aborted) {
                this.activeScope = null;
                throw new Error("Nimi PC session disconnected before storage operation completed.");
            }
            return this.activeScope;
        }
        if (this.activeViewKey !== null) {
            throw new Error("Nimi PC session disconnected before storage operation completed.");
        }
        return null;
    }

    async createDBIfNeeded(_database: string, tables: string[]): Promise<void> {
        await this.guestStorage.createDBIfNeeded(GUEST_DB_NAME, tables);
        this.guestInitialized = true;
    }

    async get(_database: string, table: string, id: string): Promise<any> {
        if (!this.activeScope && this.activeViewKey !== null && table === Constants.RecentTable) {
            const cached = this.recentsCache?.find((item) => item.id === id);
            if (!cached) return undefined;
            return {
                id: cached.id,
                name: cached.name,
                date: cached.date,
                image: this.thumbnailCache.get(cached.id) ?? "",
            };
        }

        const scope = this.getLiveScopeOrThrow();
        if (!scope) {
            await this.ensureGuestDB();
            return this.guestStorage.get(GUEST_DB_NAME, table, id);
        }

        if (table === Constants.DocumentTable) {
            try {
                const bytes = await readAssetBytes(scope, documentAssetPath(id));
                return JSON.parse(new TextDecoder().decode(bytes));
            } catch (error) {
                if (isNimiStorageNotFoundError(error)) return undefined;
                throw error;
            }
        }

        if (table === Constants.RecentTable) {
            const records = await this.readRecentsIndex(scope);
            const found = records.find((item) => item.id === id);
            if (!found) return undefined;
            return this.hydrateRecentDto(scope, found);
        }

        try {
            const doc = await scope.client.storage.readJson(
                `chili3d-kv-${encodeAssetSegment(table)}-${encodeAssetSegment(id)}.json`,
            );
            return doc.value;
        } catch (error) {
            if (isNimiStorageNotFoundError(error)) return undefined;
            throw error;
        }
    }

    async put(_database: string, table: string, id: string, value: any): Promise<boolean> {
        const scope = this.getLiveScopeOrThrow();
        if (!scope) {
            await this.ensureGuestDB();
            return this.guestStorage.put(GUEST_DB_NAME, table, id, value);
        }

        if (table === Constants.DocumentTable) {
            const normalized = normalizeJsonPayload(value);
            const bytes = new TextEncoder().encode(JSON.stringify(normalized));
            await writeAssetBytes(scope, documentAssetPath(id), bytes, "application/json");
            return true;
        }

        if (table === Constants.RecentTable) {
            const dto = value as Partial<RecentDocumentDTO>;
            let thumbnailPath: string | undefined;
            if (typeof dto.image === "string" && dto.image.length > 0) {
                thumbnailPath = thumbnailAssetPath(id);
                const thumbBytes = new TextEncoder().encode(dto.image);
                await writeAssetBytes(scope, thumbnailPath, thumbBytes, "text/plain");
                if (this.activeScope === scope && !scope.signal.aborted) {
                    this.thumbnailCache.set(id, dto.image);
                }
            }
            const current = await this.readRecentsIndex(scope);
            const nextEntry: StoredRecentRecord = {
                id,
                name: typeof dto.name === "string" ? dto.name : id,
                date: typeof dto.date === "number" && Number.isFinite(dto.date) ? dto.date : Date.now(),
                ...(thumbnailPath ? { thumbnailPath } : {}),
            };
            const filtered = current.filter((item) => item.id !== id);
            filtered.unshift(nextEntry);
            await this.writeRecentsIndex(scope, filtered);
            return true;
        }

        await scope.client.storage.writeJson(
            `chili3d-kv-${encodeAssetSegment(table)}-${encodeAssetSegment(id)}.json`,
            normalizeJsonPayload(value),
        );
        return true;
    }

    async delete(_database: string, table: string, id: string): Promise<boolean> {
        const scope = this.getLiveScopeOrThrow();
        if (!scope) {
            await this.ensureGuestDB();
            return this.guestStorage.delete(GUEST_DB_NAME, table, id);
        }

        if (table === Constants.DocumentTable) {
            try {
                await scope.client.storage.assets.remove(documentAssetPath(id));
            } catch (error) {
                if (!isNimiStorageNotFoundError(error)) throw error;
            }
            return true;
        }

        if (table === Constants.RecentTable) {
            const current = await this.readRecentsIndex(scope);
            const next = current.filter((item) => item.id !== id);
            await this.writeRecentsIndex(scope, next);
            if (this.activeScope === scope && !scope.signal.aborted) {
                this.thumbnailCache.delete(id);
            }
            try {
                await scope.client.storage.assets.remove(thumbnailAssetPath(id));
            } catch (error) {
                if (!isNimiStorageNotFoundError(error)) throw error;
            }
            return true;
        }

        try {
            await scope.client.storage.removeJson(
                `chili3d-kv-${encodeAssetSegment(table)}-${encodeAssetSegment(id)}.json`,
            );
        } catch (error) {
            if (!isNimiStorageNotFoundError(error)) throw error;
        }
        return true;
    }

    async page(_database: string, table: string, page: number): Promise<any[]> {
        if (!this.activeScope && this.activeViewKey !== null) {
            if (table === Constants.RecentTable && this.recentsCache !== null) {
                const sorted = [...this.recentsCache].sort((a, b) => b.date - a.date);
                const start = Math.max(0, page) * PAGE_SIZE;
                return sorted.slice(start, start + PAGE_SIZE).map((entry) => ({
                    id: entry.id,
                    name: entry.name,
                    date: entry.date,
                    image: this.thumbnailCache.get(entry.id) ?? "",
                }));
            }
            return [];
        }

        const scope = this.getLiveScopeOrThrow();
        if (!scope) {
            await this.ensureGuestDB();
            return this.guestStorage.page(GUEST_DB_NAME, table, page);
        }

        if (table === Constants.RecentTable) {
            const records = await this.readRecentsIndex(scope);
            const sorted = [...records].sort((a, b) => b.date - a.date);
            const start = Math.max(0, page) * PAGE_SIZE;
            const slice = sorted.slice(start, start + PAGE_SIZE);
            return Promise.all(slice.map((entry) => this.hydrateRecentDto(scope, entry)));
        }

        return [];
    }

    private async readRecentsIndex(scope: NimiAppScope): Promise<StoredRecentRecord[]> {
        if (
            this.recentsCache !== null
            && this.recentsCacheScope === scope
            && this.activeScope === scope
        ) {
            return [...this.recentsCache];
        }
        try {
            const doc = await scope.client.storage.readJson(NIMI_RECENTS_JSON_PATH);
            const items = parseRecentsIndex(doc.value);
            if (this.activeScope === scope && !scope.signal.aborted) {
                this.recentsCache = items;
                this.recentsCacheScope = scope;
            }
            return [...items];
        } catch (error) {
            if (isNimiStorageNotFoundError(error)) {
                if (this.activeScope === scope && !scope.signal.aborted) {
                    this.recentsCache = [];
                    this.recentsCacheScope = scope;
                }
                return [];
            }
            throw error;
        }
    }

    private async writeRecentsIndex(scope: NimiAppScope, items: StoredRecentRecord[]): Promise<void> {
        const payload: StoredRecentsIndex = {
            format: "chili3d.recents/v1",
            items,
        };
        await scope.client.storage.writeJson(NIMI_RECENTS_JSON_PATH, normalizeJsonPayload(payload));
        if (this.activeScope === scope && !scope.signal.aborted) {
            this.recentsCache = [...items];
            this.recentsCacheScope = scope;
        }
    }

    private async hydrateRecentDto(
        scope: NimiAppScope,
        record: StoredRecentRecord,
    ): Promise<RecentDocumentDTO> {
        let image: string | undefined;
        if (record.thumbnailPath) {
            try {
                const bytes = await readAssetBytes(scope, record.thumbnailPath);
                image = new TextDecoder().decode(bytes);
                if (this.activeScope === scope && !scope.signal.aborted) {
                    this.thumbnailCache.set(record.id, image);
                }
            } catch (error) {
                if (!isNimiStorageNotFoundError(error)) {
                    Logger.warn(`Failed to load thumbnail for ${record.id}`, error);
                }
            }
        }
        return {
            id: record.id,
            name: record.name,
            date: record.date,
            image: image ?? (this.activeScope === scope ? (this.thumbnailCache.get(record.id) ?? "") : ""),
        };
    }
}
