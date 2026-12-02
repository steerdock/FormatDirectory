import type * as vscode from "vscode";
import type { t } from "./i18n";
import * as crypto from "crypto";
interface FileChange {
    uri: string; // Stored as string for persistence
    backupUri: string;
    formattedHash?: string;
    setAside?: boolean;
}

export interface FormattedFile {
    uri: vscode.Uri;
    hash?: string;
}

function hashBytes(bytes: Uint8Array): string {
    return crypto.createHash("sha256").update(bytes).digest("hex");
}

function matchesText(bytes: Uint8Array, text: string): boolean {
    // Only accept losslessly decoded text. Unknown encodings leave the backup
    // unverified rather than recording unrelated disk bytes as formatter output.
    const content = Buffer.from(bytes);
    const utf8 = Buffer.from(text, "utf8");
    if (content.equals(utf8) || (content.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) && content.subarray(3).equals(utf8))) {
        return true;
    }
    if (content.length < 2) {
        return false;
    }
    const bom = content.readUInt16BE();
    if (bom !== 0xfffe && bom !== 0xfeff) {
        return false;
    }
    const utf16 = Buffer.from(text, "utf16le");
    return content.subarray(2).equals(bom === 0xfffe ? utf16 : utf16.swap16());
}
interface HistoryItem {
    id: string; // Unique ID for the batch
    timestamp: number;
    files: FileChange[];
}
export interface BackupResult {
    id: string;
    backups: ReadonlyMap<string, string>;
    failed: vscode.Uri[];
}
export class HistoryManager {
    private static readonly STORAGE_KEY = "formatDirectory.history";
    private static readonly MAX_HISTORY_ITEMS = 20;
    private static readonly BACKUP_CONCURRENCY = 50;
    constructor(private readonly context: vscode.ExtensionContext, private readonly api: typeof vscode, private readonly translate: typeof t) { }

    public async captureFormattedFile(uri: vscode.Uri, output: string): Promise<FormattedFile> {
        try {
            const bytes = await this.api.workspace.fs.readFile(uri);
            if (matchesText(bytes, output)) {
                return { uri, hash: hashBytes(bytes) };
            }
        } catch {
            // Keep the original backup, but never restore without a verified baseline.
        }
        return { uri };
    }

    public async matchesBackup(backupUri: string | undefined, uri: vscode.Uri, text: string): Promise<boolean> {
        if (!backupUri) {
            return false;
        }
        try {
            const original = await this.api.workspace.fs.readFile(this.api.Uri.parse(backupUri));
            const current = await this.api.workspace.fs.readFile(uri);
            return Buffer.from(original).equals(current) && matchesText(current, text);
        } catch {
            return false;
        }
    }
    private getHistory(): HistoryItem[] {
        return this.context.globalState.get<HistoryItem[]>(HistoryManager.STORAGE_KEY) || [];
    }
    private async saveHistory(history: HistoryItem[]) {
        await this.context.globalState.update(HistoryManager.STORAGE_KEY, history);
    }
    private async createBackupDir(): Promise<vscode.Uri> {
        const backupDir = this.api.Uri.joinPath(this.context.globalStorageUri, "backups");
        try {
            await this.api.workspace.fs.createDirectory(backupDir);
        } catch {
            // Context might throw if it exists, perfectly fine to ignore
        }
        return backupDir;
    }

    /**
     * Keep backup names short enough for Windows while retaining uniqueness.
     */
    private getBackupFileName(batchId: string, fsPath: string, index: number): string {
        const hash = crypto.createHash("sha256").update(fsPath).digest("hex").slice(0, 12);
        const baseName = fsPath.split(/[\\/]/).pop()?.replace(/[^a-zA-Z0-9.\-]/g, "_").slice(0, 80) || "file";
        return `${batchId}_${index}_${baseName}_${hash}.bak`;
    }
    public async add(files: vscode.Uri[]): Promise<BackupResult> {
        const changes: FileChange[] = [];
        const failed: vscode.Uri[] = [];
        const backupDir = await this.createBackupDir();
        const batchId = crypto.randomUUID();

        // Parallelize backup operations in batches
        const CONCURRENCY = HistoryManager.BACKUP_CONCURRENCY;
        for (let i = 0; i < files.length; i += CONCURRENCY) {
            const batch = files.slice(i, i + CONCURRENCY);
            const batchResults = await Promise.all(batch.map(async (file, batchIdx) => {
                const globalIdx = i + batchIdx;
                try {
                    const content = await this.api.workspace.fs.readFile(file);
                    const backupFileName = this.getBackupFileName(batchId, file.fsPath, globalIdx);
                    const backupUri = this.api.Uri.joinPath(backupDir, backupFileName);
                    await this.api.workspace.fs.writeFile(backupUri, content);
                    return {
                        uri: file.toString(),
                        backupUri: backupUri.toString()
                    };
                } catch {
                    failed.push(file);
                    return null;
                }
            }));
            for (const result of batchResults) {
                if (result) {
                    changes.push(result);
                }
            }
        }
        if (failed.length > 0) {
            await this.deleteBackups(changes);
            return {
                id: batchId,
                backups: new Map(),
                failed
            };
        }
        if (changes.length === 0) {
            return {
                id: batchId,
                backups: new Map(),
                failed
            };
        }
        const history = this.getHistory();
        const newItem: HistoryItem = {
            id: batchId,
            timestamp: Date.now(),
            files: changes
        };
        await this.saveHistory([...history, newItem]);
        return {
            id: newItem.id,
            backups: new Map(changes.map(change => [change.uri, change.backupUri])),
            failed
        };
    }
    public async retain(batchId: string, files: FormattedFile[]): Promise<void> {
        const history = this.getHistory();
        const item = history.find(entry => entry.id === batchId);
        if (!item) {
            return;
        }
        const hashes = new Map(files.map(file => [file.uri.toString(), file.hash]));
        const retained = item.files.filter(change => hashes.has(change.uri)).map(change => ({
            ...change,
            formattedHash: hashes.get(change.uri)
        }));
        await this.replaceBatch(history, item, retained);
        const updated = this.getHistory();
        const active = updated.filter(entry => entry.files.some(change => change.formattedHash && !change.setAside));
        if (active.length > HistoryManager.MAX_HISTORY_ITEMS) {
            const expired = new Set(active.slice(0, active.length - HistoryManager.MAX_HISTORY_ITEMS).map(entry => entry.id));
            const discarded: FileChange[] = [];
            const next = updated.flatMap(entry => {
                if (!expired.has(entry.id)) return [entry];
                discarded.push(...entry.files.filter(change => change.formattedHash && !change.setAside));
                const files = entry.files.filter(change => !change.formattedHash || change.setAside);
                return files.length ? [{ ...entry, files }] : [];
            });
            await this.saveHistory(next);
            await this.deleteBackups(discarded);
        }
    }

    private async replaceBatch(history: HistoryItem[], item: HistoryItem, retained: FileChange[]): Promise<void> {
        const next = history.flatMap(entry => entry.id !== item.id ? [entry] : retained.length ? [{ ...entry, files: retained }] : []);
        await this.saveHistory(next);
        const kept = new Set(retained.map(change => change.backupUri));
        await this.deleteBackups(item.files.filter(change => !kept.has(change.backupUri)));
    }

    private async deleteBackups(files: FileChange[]): Promise<void> {
        await Promise.all(files.map(async ({ backupUri }) => {
            try {
                await this.api.workspace.fs.delete(this.api.Uri.parse(backupUri));
            } catch {
                // History has already been updated; cleanup is best effort.
            }
        }));
    }
    public async undo(): Promise<void> {
        const history = this.getHistory();
        const lastItem = [...history].reverse().find(item => item.files.some(change => !change.setAside));
        if (!lastItem) {
            void this.api.window.showInformationMessage(this.translate("formatDirectory.noHistory"));
            return;
        }
        try {
            await this.api.window.withProgress({
                location: this.api.ProgressLocation.Notification,
                title: this.translate("formatDirectory.undoTitle"),
                cancellable: false
            }, async () => {
                const remaining: FileChange[] = [];
                let conflicts = 0;
                let failed = 0;
                const concurrency = HistoryManager.BACKUP_CONCURRENCY;
                const pending = lastItem.files.filter(change => !change.setAside);
                remaining.push(...lastItem.files.filter(change => change.setAside));
                for (let i = 0; i < pending.length; i += concurrency) {
                    const batch = pending.slice(i, i + concurrency);
                    const results = await Promise.all(batch.map(async change => ({ change, status: await this.restore(change) })));
                    for (const { change, status } of results) {
                        if (status === "conflict") {
                            remaining.push({ ...change, setAside: true });
                            conflicts++;
                        } else if (status === "failed") {
                            remaining.push(change);
                            failed++;
                        }
                    }
                }
                const restored = pending.length - conflicts - failed;
                if (restored > 0 || conflicts > 0) {
                    await this.replaceBatch(history, lastItem, remaining);
                }
                if (conflicts || failed) {
                    void this.api.window.showWarningMessage(this.translate("formatDirectory.undoPartial", restored, conflicts, failed));
                } else {
                    void this.api.window.showInformationMessage(this.translate("formatDirectory.undoComplete", restored));
                }
            });
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            void this.api.window.showErrorMessage(this.translate("formatDirectory.undoFailed", message));
        }
    }

    private async restore(change: FileChange): Promise<"restored" | "conflict" | "failed"> {
        if (!change.formattedHash) {
            return "conflict"; // Legacy backups have no safe comparison baseline.
        }
        const uri = this.api.Uri.parse(change.uri);
        try {
            const original = await this.api.workspace.fs.readFile(this.api.Uri.parse(change.backupUri));
            const current = await this.api.workspace.fs.readFile(uri);
            const dirty = this.api.workspace.textDocuments.some(document => document.uri.toString() === change.uri && document.isDirty);
            if (dirty || hashBytes(current) !== change.formattedHash) {
                return "conflict";
            }
            await this.api.workspace.fs.writeFile(uri, original);
            return "restored";
        } catch (error) {
            // Do not recreate deleted paths, and do not let them block older batches.
            return error instanceof this.api.FileSystemError && error.code === "FileNotFound" ? "conflict" : "failed";
        }
    }
}
