import * as assert from 'assert';
import type * as vscode from 'vscode';
import { HistoryManager } from '../src/history';

function fixture() {
    const uri = (path: string) => ({ fsPath: path, toString: () => path }) as vscode.Uri;
    const files = new Map<string, Uint8Array>();
    const failWrite = new Set<string>();
    const dirty = new Set<string>();
    const restored: string[] = [];
    const notices: string[] = [];
    let history: unknown = [];
    class MissingFile extends Error { readonly code = 'FileNotFound'; }
    const api = {
        FileSystemError: MissingFile,
        Uri: { parse: uri, joinPath: (base: vscode.Uri, name: string) => uri(`${base}/${name}`) },
        ProgressLocation: { Notification: 15 },
        window: {
            withProgress: (_options: unknown, run: () => Promise<void>) => run(),
            showInformationMessage: (message: string) => notices.push(message),
            showWarningMessage: (message: string) => notices.push(message),
            showErrorMessage: (message: string) => notices.push(message)
        },
        workspace: {
            get textDocuments() { return [...dirty].map(path => ({ uri: uri(path), isDirty: true })); },
            fs: {
                async createDirectory() { },
                async readFile(file: vscode.Uri) {
                    const data = files.get(file.toString());
                    if (!data) throw new MissingFile('not found');
                    return data;
                },
                async writeFile(file: vscode.Uri, content: Uint8Array) {
                    const key = file.toString();
                    if (failWrite.has(key)) throw new Error('write failed');
                    if (!key.startsWith('/storage/')) restored.push(key);
                    files.set(key, content);
                },
                async delete(file: vscode.Uri) { files.delete(file.toString()); }
            }
        }
    } as unknown as typeof vscode;
    const context = {
        globalStorageUri: uri('/storage'),
        globalState: { get: () => structuredClone(history), update: (_key: string, data: unknown) => { history = structuredClone(data); } }
    } as unknown as vscode.ExtensionContext;
    const manager = new HistoryManager(context, api, (key, ...args) => [key, ...args].join(':'));
    const set = (path: string, value: string) => files.set(path, Buffer.from(value));
    const get = (path: string) => Buffer.from(files.get(path) ?? []).toString();
    async function format(...paths: string[]) {
        paths.forEach(path => set(path, 'original'));
        const backup = await manager.add(paths.map(uri));
        paths.forEach(path => set(path, 'formatted'));
        await manager.retain(backup.id, await Promise.all(paths.map(path => manager.captureFormattedFile(uri(path), 'formatted'))));
    }
    return { manager, uri, set, get, format, restored, notices, failWrite, dirty, files };
}

describe('format history undo', () => {
    it('rejects input that was saved after the batch backup', async () => {
        const f = fixture();
        const file = f.uri('/edited');
        f.set('/edited', 'original');
        const backup = await f.manager.add([file]);
        const original = backup.backups.get(file.toString());
        assert.strictEqual(await f.manager.matchesBackup(original, file, 'original'), true);
        f.set('/edited', 'saved after backup');
        assert.strictEqual(await f.manager.matchesBackup(original, file, 'saved after backup'), false);
        assert.strictEqual(await f.manager.matchesBackup(original, file, 'original'), false);
    });

    it('does not bless an intervening save as formatter output', async () => {
        const f = fixture();
        const file = f.uri('/edited');
        f.set('/edited', 'original');
        const backup = await f.manager.add([file]);
        f.set('/edited', 'intervening save');
        const capture = await f.manager.captureFormattedFile(file, 'formatter output');
        assert.strictEqual(capture.hash, undefined);
        await f.manager.retain(backup.id, [capture]);
        await f.manager.undo();
        assert.strictEqual(f.get('/edited'), 'intervening save');
    });

    it('restores unchanged formatting output without overwriting later saved or unsaved edits', async () => {
        const f = fixture();
        await f.format('/unchanged', '/edited', '/dirty');
        f.set('/edited', 'user edit');
        f.dirty.add('/dirty');
        await f.manager.undo();
        assert.deepStrictEqual(f.restored, ['/unchanged']);
        assert.strictEqual(f.get('/unchanged'), 'original');
        assert.strictEqual(f.get('/edited'), 'user edit');
        assert.strictEqual(f.get('/dirty'), 'formatted');
        assert.strictEqual(f.notices.at(-1), 'formatDirectory.undoPartial:1:2:0');
    });

    it('retries only unrestored files after a partial write failure', async () => {
        const f = fixture();
        await f.format('/first', '/second');
        f.failWrite.add('/second');
        await f.manager.undo();
        assert.strictEqual(f.notices.at(-1), 'formatDirectory.undoPartial:1:0:1');
        assert.strictEqual([...f.files.keys()].filter(path => path.startsWith('/storage/')).length, 1);
        f.set('/first', 'new edit');
        f.failWrite.clear();
        await f.manager.undo();
        assert.deepStrictEqual(f.restored, ['/first', '/second']);
        assert.strictEqual(f.get('/first'), 'new edit');
        assert.strictEqual(f.get('/second'), 'original');
        await f.manager.undo();
        assert.strictEqual(f.notices.at(-1), 'formatDirectory.noHistory');
    });

    it('keeps unverifiable backups without blocking older batches', async () => {
        const f = fixture();
        await f.format('/older');
        f.set('/legacy', 'original');
        await f.manager.add([f.uri('/legacy')]);
        f.set('/legacy', 'new edit');
        await f.manager.undo();
        assert.strictEqual(f.notices.at(-1), 'formatDirectory.undoPartial:0:1:0');
        assert.strictEqual(f.get('/legacy'), 'new edit');
        assert.deepStrictEqual(f.restored, []);
        await f.manager.undo();
        assert.deepStrictEqual(f.restored, ['/older']);
        assert.strictEqual([...f.files.keys()].filter(path => path.startsWith('/storage/')).length, 1);
    });

    it('does not recreate a file deleted after formatting', async () => {
        const f = fixture();
        await f.format('/deleted');
        f.files.delete('/deleted');
        await f.manager.undo();
        assert.strictEqual(f.files.has('/deleted'), false);
        assert.strictEqual(f.notices.at(-1), 'formatDirectory.undoPartial:0:1:0');
    });
});
