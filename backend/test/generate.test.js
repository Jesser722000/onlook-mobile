import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('../api/generate_v2.js', import.meta.url), 'utf8');
const input = 'data:image/jpeg;base64,YQ==';
const publicUrl = 'https://storage.invalid/image.jpg';

// Load the real handler with isolated, in-memory dependencies. No credentials
// or external packages are required, and every network boundary is a stub.
async function generate(item, storage, bytes) {
    const charges = [];
    const logs = [];
    const uploads = [];
    const supabase = {
        auth: { getUser: async () => ({ data: { user: { id: 'user' } } }) },
        rpc: async name => { charges.push(name); return { data: 7 }; },
        from: () => ({ insert: async row => logs.push(row) }),
        storage: { from: () => ({
            async upload(name, buffer) {
                uploads.push(buffer);
                if (storage === 'throws') throw new Error('offline');
                return { error: storage === 'error' ? { message: 'failed' } : null };
            },
            getPublicUrl: () => storage === 'manual' ? {} : { data: { publicUrl } },
        }) },
    };
    const context = vm.createContext({
        Buffer,
        console: { log() {}, error() {} },
        process: { env: { SUPABASE_URL: 'https://storage.invalid/' } },
        fetch: async () => {
            if (!bytes) throw new Error('download failed');
            return { arrayBuffer: async () => bytes };
        },
    });
    const stubs = {
        '@supabase/supabase-js': { createClient: () => supabase },
        crypto: { default: { randomUUID: () => 'id' } },
        openai: { default: class { images = { edit: async () => ({ data: [item] }) }; } },
        'openai/uploads': { toFile: async buf => buf },
        'p-limit': { default: () => work => work() },
    };
    const mod = new vm.SourceTextModule(source, { context });
    await mod.link(name => {
        const values = stubs[name];
        return new vm.SyntheticModule(Object.keys(values), function () {
            for (const [key, value] of Object.entries(values)) this.setExport(key, value);
        }, { context });
    });
    await mod.evaluate();
    const result = await mod.namespace.default({
        method: 'POST',
        headers: { authorization: 'Bearer test' },
        body: { userEmail: 'user@example.invalid', baseImage: input, productImage: input },
    }, { status: status => ({ json: body => ({ status, body }) }) });
    return { ...result, charges, logs, uploads };
}

for (const provider of ['base64', 'url']) {
    for (const storage of ['success', 'manual', 'error', 'throws']) {
        test(provider + ' result with ' + storage + ' storage', async () => {
            const bytes = Uint8Array.of(0, 1, 128, 255).buffer;
            const encoded = Buffer.from(bytes).toString('base64');
            const item = provider === 'url' ? { url: 'https://image.invalid/' } : { b64_json: encoded };
            const { status, body, charges, logs, uploads } = await generate(item, storage, bytes);
            const location = storage === 'success' ? publicUrl : storage === 'manual'
                ? 'https://storage.invalid/storage/v1/object/public/onlook_public/id.jpg' : null;

            assert.equal(status, 200);
            assert.equal(body.success, true);
            assert.equal(body.imageUrl, location || 'data:image/jpeg;base64,' + encoded);
            assert.equal(body.debug_public_url, location);
            assert.equal(body.debug_upload_error, storage === 'error'
                ? JSON.stringify({ message: 'failed' }) : storage === 'throws' ? 'offline' : null);
            assert.equal(body.remainingCredits, 7);
            assert.deepEqual(charges, ['consume_credit']);
            assert.equal(logs[0].image_url, location);
            assert.equal(logs[0].status, 'success');
            assert.equal(uploads.length, 1);
            assert.deepEqual(uploads[0], Buffer.from(bytes));
            // A URL result must go straight to storage, without a base64 round trip.
            if (provider === 'url') assert.ok(uploads[0].buffer === bytes, 'must reuse downloaded bytes');
        });
    }
}

test('provider base64 takes precedence and stays intact for the fallback', async () => {
    const item = { b64_json: 'YQ', url: 'https://image.invalid/' };
    const { body, uploads } = await generate(item, 'error');
    assert.deepEqual(uploads[0], Buffer.from('a'));
    assert.equal(body.imageUrl, 'data:image/jpeg;base64,YQ');
});

for (const [failure, item] of [['missing image', {}], ['download failure', { url: 'https://image.invalid/' }]]) {
    test(failure + ' still refunds the credit', async () => {
        const { status, charges, logs, uploads } = await generate(item);
        assert.equal(status, 500);
        assert.deepEqual(charges, ['consume_credit', 'refund_credit']);
        assert.equal(logs[0].status, 'failed');
        assert.equal(uploads.length, 0);
    });
}
