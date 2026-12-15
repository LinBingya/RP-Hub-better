// RP-Hub full local backup (Route A) & GitHub private-repo incremental sync (Route D1).
// Zero-credential whitelist contract, canonical SHA-256 content addressing, three-way per-repo-branch baselines.
(function () {
    const BACKUP_TYPE = 'rp-hub-full-backup';
    const BACKUP_VERSION = 1;
    const GITHUB_SYNC_TYPE = 'rp-hub-github-sync';
    const GITHUB_SYNC_VERSION = 1;
    const GITHUB_API_BASE = 'https://api.github.com';
    const GITHUB_SYNC_ROOT = 'rphub-sync';
    const GITHUB_MANIFEST_PATH = `${GITHUB_SYNC_ROOT}/manifest.json`;
    const GITHUB_BLOBS_PREFIX = `${GITHUB_SYNC_ROOT}/blobs`;
    const MAX_GITHUB_BLOB_BYTES = 20 * 1024 * 1024; // Exact 20 MiB boundary
    const STORY_BRANCH_MAIN_ID = window.RPHubStoryBranches?.STORY_BRANCH_MAIN_ID || 'main';
    const EMBEDDING_STORAGE_ENCODING = 'int8:maxabs:v1';
    const EMBEDDING_META_FIELDS = ['embeddingQ', 'embeddingScale', 'embeddingDims', 'embeddingEncoding', 'embeddingModel', 'embeddingApiUrl'];
    const EXPORTABLE_MEMORY_FIELDS = new Set([
        'id', 'no', 'timestamp', 'turn', 'turnStart', 'turnEnd', 'summary', 'enabled',
        'classicMemory', 'secondaryCompressed', 'summaryModel', 'embeddingProtocol',
        'sourceUserIds', 'sourceAssistantIds', 'sourceUserText', 'sourceAssistantText',
        ...EMBEDDING_META_FIELDS
    ]);

    const SAFE_SETTINGS_SCALAR_KEYS = [
        'apiProviderId',
        'model',
        'contextSize',
        'temperature',
        'reasoningEffort',
        'stream',
        'activeToolAggressiveness',
        'useCharacterBackground',
        'immersiveMode',
        'showLatestUsageBar',
        'preventTruncation',
        'styleFilterEnabled',
        'uiTemplateEnabled',
        'uiTemplateModel',
        'uiTemplateProviderId',
        'uiTemplateAnalysisDepth',
        'uiTemplateInjectContext',
        'uiTemplateMainModelAnalysis',
        'fontSize',
        'imageStyle',
        'customImageArtists',
        'imageModel',
        'imageSize',
        'imageGenCount',
        'qualityModel',
        'balancedModel',
        'fastModel',
        'customApiProvidersMigrated'
    ];

    const SAFE_MEMORY_SETTINGS_KEYS = [
        'enabled',
        'mode',
        'embeddingModel',
        'classicModel',
        'summaryProviderId',
        'embeddingProviderId',
        'summaryKeepFloors',
        'classicConcurrency',
        'recallLimit'
    ];

    const SAFE_ACTIVE_TOOL_KEYS = [
        'id',
        'name',
        'enabled',
        'type',
        'callName',
        'resultCount',
        'resultCountVersion',
        'description',
        'displayDescription'
    ];

    const SAFE_GLOBAL_UI_TEMPLATE_DEF_KEYS = [
        'id',
        'name',
        'enabled',
        'scope',
        'order',
        'placement',
        'htmlTemplate',
        'initialVariableState',
        'variableSchema',
        'updateMode'
    ];

    const FORBIDDEN_CREDENTIAL_KEYS = new Set([
        'apiKey',
        'tavilyApiKey',
        'imageGenKey',
        'uiTemplateApiKey',
        'summaryApiKey',
        'embeddingApiKey',
        'githubSync'
    ]);

    const FORBIDDEN_CHARACTER_TOP_KEYS = new Set([
        'settings',
        'githubSync',
        'apiKey',
        'apiProviderKeys',
        'tavilyApiKey',
        'imageGenKey',
        'uiTemplateApiKey',
        'summaryApiKey',
        'embeddingApiKey'
    ]);

    const textEncoder = new TextEncoder();
    const textDecoder = new TextDecoder();

    const deepClone = (value) => {
        if (value === undefined) return undefined;
        return JSON.parse(JSON.stringify(value));
    };

    const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

    const buildScopeId = (uuid, branchId = STORY_BRANCH_MAIN_ID) => {
        if (window.RPHubStoryBranches?.buildStoryBranchScopeId) {
            return window.RPHubStoryBranches.buildStoryBranchScopeId(uuid, branchId);
        }
        const safeUuid = String(uuid || '').trim();
        const safeBranch = String(branchId || STORY_BRANCH_MAIN_ID).trim() || STORY_BRANCH_MAIN_ID;
        if (!safeUuid) return '';
        return safeBranch === STORY_BRANCH_MAIN_ID ? safeUuid : `${safeUuid}__branch__${safeBranch}`;
    };

    // --- URL sanitization & normalization ---
    const stripUrlCredentials = (rawUrl) => {
        const text = String(rawUrl || '').trim();
        if (!text) return '';
        try {
            const parsed = new URL(text);
            parsed.username = '';
            parsed.password = '';
            parsed.search = '';
            parsed.hash = '';
            const href = parsed.href;
            // Preserve clean origin without adding a trailing slash when input had no path
            if (parsed.pathname === '/' && !text.replace(/[?#].*$/, '').endsWith('/')) {
                return href.replace(/\/$/, '');
            }
            return href;
        } catch (_) {
            return text
                .replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/@?#]*@)/, '$1')
                .replace(/[?#].*$/, '')
                .trim();
        }
    };

    // Preserve protocol/host case-insensitivity via URL parser while keeping path case-sensitive (P0-3)
    const normalizeComparableUrl = (rawUrl) => {
        const stripped = stripUrlCredentials(rawUrl);
        if (!stripped) return '';
        try {
            const parsed = new URL(stripped);
            const origin = `${parsed.protocol}//${parsed.host}`;
            const pathname = parsed.pathname.replace(/\/+$/, '');
            return `${origin}${pathname}`;
        } catch (_) {
            return stripped.replace(/\/+$/, '');
        }
    };

    const isSha256Hex = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

    const isValidSyncBlobPath = (value) => (
        typeof value === 'string'
        && value.startsWith(`${GITHUB_BLOBS_PREFIX}/`)
        && value.endsWith('.json.gz')
        && !value.includes('..')
        && value.length > GITHUB_BLOBS_PREFIX.length + 10
    );

    // --- Canonical JSON & SHA-256 (WebCrypto + pure-JS fallback for non-HTTPS LAN) ---
    const canonicalizeValue = (value) => {
        if (value === null || typeof value !== 'object') return value;
        if (Array.isArray(value)) {
            return value.map(item => (item === undefined ? null : canonicalizeValue(item)));
        }
        const out = {};
        Object.keys(value).sort().forEach(key => {
            const item = value[key];
            if (item === undefined || typeof item === 'function') return;
            out[key] = canonicalizeValue(item);
        });
        return out;
    };

    const canonicalJsonStringify = (value) => JSON.stringify(canonicalizeValue(value));

    const SHA256_K = new Uint32Array([
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
    ]);

    const sha256PureJs = (bytes) => {
        const len = bytes.length;
        const bitLenHi = Math.floor((len * 8) / 0x100000000);
        const bitLenLo = (len * 8) >>> 0;
        const paddedLen = ((len + 9 + 63) >> 6) << 6;
        const buf = new Uint8Array(paddedLen);
        buf.set(bytes);
        buf[len] = 0x80;
        const view = new DataView(buf.buffer);
        view.setUint32(paddedLen - 8, bitLenHi, false);
        view.setUint32(paddedLen - 4, bitLenLo, false);

        let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
        let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
        const w = new Uint32Array(64);

        for (let offset = 0; offset < paddedLen; offset += 64) {
            for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
            for (let i = 16; i < 64; i++) {
                const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
                const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
                w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
            }
            let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
            for (let i = 0; i < 64; i++) {
                const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
                const ch = (e & f) ^ ((~e) & g);
                const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
                const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
                const maj = (a & b) ^ (a & c) ^ (b & c);
                const t2 = (S0 + maj) >>> 0;
                h = g; g = f; f = e; e = (d + t1) >>> 0;
                d = c; c = b; b = a; a = (t1 + t2) >>> 0;
            }
            h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
            h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
        }
        return [h0, h1, h2, h3, h4, h5, h6, h7].map(n => n.toString(16).padStart(8, '0')).join('');
    };

    const sha256Hex = async (bytes) => {
        const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        if (typeof crypto !== 'undefined' && crypto?.subtle && typeof crypto.subtle.digest === 'function') {
            try {
                const digest = await crypto.subtle.digest('SHA-256', u8);
                return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
            } catch (_) {
                // Fallback to pure JS
            }
        }
        return sha256PureJs(u8);
    };

    const computeCanonicalSha256 = async (obj) => sha256Hex(textEncoder.encode(canonicalJsonStringify(obj)));

    // --- Base64 & Gzip helpers ---
    const bytesToBase64 = (bytes) => {
        const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        if (typeof btoa === 'function') {
            let binary = '';
            const chunk = 0x8000;
            for (let i = 0; i < u8.length; i += chunk) {
                binary += String.fromCharCode(...u8.subarray(i, i + chunk));
            }
            return btoa(binary);
        }
        if (typeof Buffer === 'function') return Buffer.from(u8).toString('base64');
        throw new Error('当前环境缺少 Base64 编码支持');
    };

    const base64ToBytes = (base64) => {
        const cleaned = String(base64 || '').replace(/\s+/g, '');
        if (typeof atob === 'function') {
            const binary = atob(cleaned);
            const u8 = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) u8[i] = binary.charCodeAt(i);
            return u8;
        }
        if (typeof Buffer === 'function') return new Uint8Array(Buffer.from(cleaned, 'base64'));
        throw new Error('当前环境缺少 Base64 解码支持');
    };

    const isGzipBytes = (bytes) => bytes && bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;

    const gzipCompressBytes = async (uint8Bytes) => {
        const u8 = uint8Bytes instanceof Uint8Array ? uint8Bytes : new Uint8Array(uint8Bytes);
        if (typeof CompressionStream === 'function') {
            const stream = new Blob([u8]).stream().pipeThrough(new CompressionStream('gzip'));
            const buf = await new Response(stream).arrayBuffer();
            return { bytes: new Uint8Array(buf), compressed: true };
        }
        return { bytes: u8, compressed: false };
    };

    const gunzipOrText = async (inputBytes) => {
        const u8 = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes);
        if (isGzipBytes(u8)) {
            if (typeof DecompressionStream !== 'function') {
                throw new Error('当前浏览器不支持原生 gzip 解压（缺少 DecompressionStream），请在导出端改用未压缩的 .json 备份文件或升级浏览器后重试。');
            }
            try {
                const stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream('gzip'));
                const buf = await new Response(stream).arrayBuffer();
                return textDecoder.decode(new Uint8Array(buf));
            } catch (error) {
                throw new Error(`备份文件 gzip 解压失败，文件可能已损坏：${error?.message || error}`);
            }
        }
        return textDecoder.decode(u8);
    };

    // --- Memory & Embedding Validation (reusing M3 exact 6-field contract) ---
    const decodeBase64ByteLength = (base64) => {
        const raw = String(base64 || '').trim();
        if (!raw) return -1;
        try {
            if (typeof atob === 'function') return atob(raw).length;
            if (typeof Buffer === 'function') return Buffer.from(raw, 'base64').length;
        } catch (_) {
            return -1;
        }
        return -1;
    };

    const validateImportedEmbedding = (memory) => {
        if (!memory || typeof memory !== 'object') return { valid: false, hadEmbedding: false };
        const hadEmbedding = EMBEDDING_META_FIELDS.some(k => memory[k] !== undefined && memory[k] !== null && memory[k] !== '');
        if (!hadEmbedding) return { valid: false, hadEmbedding: false };
        const dims = memory.embeddingDims;
        const scale = memory.embeddingScale;
        const model = typeof memory.embeddingModel === 'string' ? memory.embeddingModel.trim() : '';
        const apiUrl = typeof memory.embeddingApiUrl === 'string' ? memory.embeddingApiUrl.trim() : '';
        const decodedLen = typeof memory.embeddingQ === 'string' ? decodeBase64ByteLength(memory.embeddingQ) : -1;
        const isValid = memory.embeddingEncoding === EMBEDDING_STORAGE_ENCODING
            && Number.isInteger(dims) && dims >= 1 && dims <= 16384
            && decodedLen === dims
            && typeof scale === 'number' && Number.isFinite(scale) && scale > 0
            && model.length > 0 && model.length <= 512
            && apiUrl.length > 0 && apiUrl.length <= 512;
        if (!isValid) {
            EMBEDDING_META_FIELDS.forEach(k => delete memory[k]);
            return { valid: false, hadEmbedding: true };
        }
        return { valid: true, hadEmbedding: true };
    };

    const pickExportableMemoryFields = (memory, includeSources = true) => {
        if (!isPlainObject(memory)) return null;
        const out = {};
        Object.keys(memory).forEach(key => {
            if (EXPORTABLE_MEMORY_FIELDS.has(key)) {
                out[key] = key === 'embeddingApiUrl' ? stripUrlCredentials(memory[key]) : deepClone(memory[key]);
            }
        });
        if (includeSources !== false && Array.isArray(memory.sourceMemories)) {
            out.sourceMemories = memory.sourceMemories
                .map(src => pickExportableMemoryFields(src, false))
                .filter(Boolean);
        }
        return out;
    };

    // --- Section 1.1: Strict Whitelist Sanitization & Pre-Serialization Assertion ---
    const sanitizeSettingsForBackup = (rawSettings = {}) => {
        const src = isPlainObject(rawSettings) ? rawSettings : {};
        const out = {};
        SAFE_SETTINGS_SCALAR_KEYS.forEach(key => {
            if (src[key] !== undefined) out[key] = deepClone(src[key]);
        });
        out.apiUrl = stripUrlCredentials(src.apiUrl);
        out.uiTemplateApiUrl = stripUrlCredentials(src.uiTemplateApiUrl);
        const normalizeApiFmt = (v) => {
            const fmt = String(v || '').trim().toLowerCase();
            return ['auto', 'openai', 'gemini'].includes(fmt) ? fmt : 'auto';
        };
        out.customApiProviders = Array.isArray(src.customApiProviders)
            ? src.customApiProviders
                .filter(p => isPlainObject(p) && String(p.id || '').trim())
                .map(p => ({
                    id: String(p.id).trim(),
                    name: String(p.name || '').trim() || String(p.id).trim(),
                    apiUrl: stripUrlCredentials(p.apiUrl),
                    icon: String(p.icon || ''),
                    apiFormat: normalizeApiFmt(p.apiFormat)
                }))
            : [];
        out.apiProviderModels = {};
        if (isPlainObject(src.apiProviderModels)) {
            Object.keys(src.apiProviderModels).forEach(pid => {
                const entry = src.apiProviderModels[pid];
                if (!isPlainObject(entry)) return;
                out.apiProviderModels[pid] = {
                    qualityModel: String(entry.qualityModel || ''),
                    balancedModel: String(entry.balancedModel || ''),
                    fastModel: String(entry.fastModel || ''),
                    mode: ['quality', 'balanced', 'fast'].includes(entry.mode) ? entry.mode : 'quality'
                };
            });
        }
        if (isPlainObject(src.presetGroupMeta)) {
            out.presetGroupMeta = deepClone(src.presetGroupMeta);
        }
        const normalizeIndReasoning = (rawValue) => {
            if (rawValue === undefined || rawValue === null) return 'low';
            if (typeof rawValue === 'string') {
                const trimmed = rawValue.trim();
                if (['', 'none', 'low', 'medium', 'high'].includes(trimmed)) return trimmed;
            }
            return 'low';
        };
        const normalizeIndMaxTokens = (rawValue) => {
            if (rawValue === undefined || rawValue === null) return 16384;
            if (rawValue === '' || rawValue === 0) return 0;
            if (typeof rawValue === 'string') {
                const trimmed = rawValue.trim();
                if (trimmed === '' || trimmed === '0') return 0;
            }
            const n = Number(rawValue);
            if (Number.isFinite(n) && n > 0) return Math.max(1024, Math.min(65536, Math.round(n)));
            return 16384;
        };
        const img = isPlainObject(src.independentImage) ? src.independentImage : {};
        out.independentImage = {
            enabled: Boolean(img.enabled),
            providerId: String(img.providerId || '').trim(),
            url: stripUrlCredentials(img.url),
            model: String(img.model || ''),
            count: Number.isFinite(Number(img.count)) ? Number(img.count) : 2,
            instruction: String(img.instruction || ''),
            reasoningEffort: normalizeIndReasoning(img.reasoningEffort),
            maxTokens: normalizeIndMaxTokens(img.maxTokens)
        };
        return out;
    };

    const sanitizeMemorySettingsForBackup = (rawMem = {}) => {
        const src = isPlainObject(rawMem) ? rawMem : {};
        const out = {};
        SAFE_MEMORY_SETTINGS_KEYS.forEach(key => {
            if (src[key] !== undefined) out[key] = deepClone(src[key]);
        });
        out.summaryApiUrl = stripUrlCredentials(src.summaryApiUrl);
        out.embeddingApiUrl = stripUrlCredentials(src.embeddingApiUrl);
        return out;
    };

    const sanitizeActiveToolsForBackup = (rawTools = []) => {
        if (!Array.isArray(rawTools)) return [];
        return rawTools.filter(isPlainObject).map(tool => {
            const out = {};
            SAFE_ACTIVE_TOOL_KEYS.forEach(key => {
                if (tool[key] !== undefined) out[key] = deepClone(tool[key]);
            });
            return out;
        });
    };

    const sanitizeGlobalUiTemplatesForBackup = (rawTemplates = []) => {
        if (!Array.isArray(rawTemplates)) return [];
        return rawTemplates.filter(isPlainObject).map(tpl => {
            const out = {};
            SAFE_GLOBAL_UI_TEMPLATE_DEF_KEYS.forEach(key => {
                if (tpl[key] !== undefined) out[key] = deepClone(tpl[key]);
            });
            out.scope = 'global';
            return out;
        });
    };

    const assertNoCredentialInUrlField = (url, path) => {
        const text = String(url || '').trim();
        if (!text) return;
        if (/[?#]/.test(text) || /^https?:\/\/[^/]*@/i.test(text)) {
            throw new Error(`安全拦截：导出数据 URL 字段 ${path} 仍含鉴权参数或用户信息`);
        }
    };

    // Pre-serialization & inbound security guard on globals, manifest, and character card/metadata (excludes free chat text)
    const assertZeroCredentials = (payload, scopeLabel = 'payload') => {
        const scanObject = (node, path, { forbidSettingsKey = false } = {}) => {
            if (!node || typeof node !== 'object') return;
            if (Array.isArray(node)) {
                node.forEach((item, idx) => scanObject(item, `${path}[${idx}]`, { forbidSettingsKey }));
                return;
            }
            Object.keys(node).forEach(key => {
                const val = node[key];
                const childPath = `${path}.${key}`;
                if (forbidSettingsKey && key === 'settings' && val !== undefined && val !== null) {
                    throw new Error(`安全拦截：导出/导入角色配置包含禁止字段 ${childPath}`);
                }
                if (FORBIDDEN_CREDENTIAL_KEYS.has(key)) {
                    const hasValue = key === 'githubSync'
                        ? (val !== undefined && val !== null)
                        : Boolean(String(val || '').trim());
                    if (hasValue || key === 'githubSync') {
                        throw new Error(`安全拦截：配置数据检测到禁止字段 ${childPath}`);
                    }
                }
                if (key === 'apiProviderKeys' && isPlainObject(val)) {
                    const nonEmpty = Object.values(val).some(v => String(v || '').trim().length > 0);
                    if (nonEmpty) {
                        throw new Error(`安全拦截：配置数据检测到非空 ${childPath}`);
                    }
                }
                if (key === 'independentImage' && isPlainObject(val) && String(val.key || '').trim()) {
                    throw new Error(`安全拦截：配置数据检测到非空 ${childPath}.key`);
                }
                if (key === 'apiUrl' || key === 'uiTemplateApiUrl' || key === 'summaryApiUrl' || key === 'embeddingApiUrl') {
                    assertNoCredentialInUrlField(val, childPath);
                }
                if (key === 'independentImage' && isPlainObject(val) && val.url) {
                    assertNoCredentialInUrlField(val.url, `${childPath}.url`);
                }
                scanObject(val, childPath, { forbidSettingsKey });
            });
        };

        const scanCharacterBlock = (charBlock, prefix) => {
            if (!isPlainObject(charBlock)) return;
            Object.keys(charBlock).forEach(k => {
                if (FORBIDDEN_CHARACTER_TOP_KEYS.has(k)) {
                    throw new Error(`安全拦截：${prefix} 包含禁止字段 ${k}`);
                }
            });
            // Recursively scan card for embedded settings or credential keys (does NOT touch free chat text in chats)
            if (isPlainObject(charBlock.card)) {
                scanObject(charBlock.card, `${prefix}.card`, { forbidSettingsKey: true });
            }
            if (isPlainObject(charBlock.memories)) {
                Object.keys(charBlock.memories).forEach(scopeId => {
                    const list = charBlock.memories[scopeId];
                    if (!Array.isArray(list)) return;
                    list.forEach((m, mi) => {
                        if (m?.embeddingApiUrl) assertNoCredentialInUrlField(m.embeddingApiUrl, `${prefix}.memories.${scopeId}[${mi}].embeddingApiUrl`);
                        if (Array.isArray(m?.sourceMemories)) {
                            m.sourceMemories.forEach((s, si) => {
                                if (s?.embeddingApiUrl) assertNoCredentialInUrlField(s.embeddingApiUrl, `${prefix}.memories.${scopeId}[${mi}].sourceMemories[${si}].embeddingApiUrl`);
                            });
                        }
                    });
                });
            }
        };

        if (!isPlainObject(payload)) return;
        if (payload.globals) scanObject(payload.globals, `${scopeLabel}.globals`);
        if (payload.manifest) scanObject(payload.manifest, `${scopeLabel}.manifest`);
        if (Array.isArray(payload.characters)) {
            payload.characters.forEach((charBlock, idx) => scanCharacterBlock(charBlock, `${scopeLabel}.characters[${idx}]`));
        }
        // Direct call on a standalone globals object or single character block
        if (!payload.globals && !payload.manifest && !Array.isArray(payload.characters)) {
            if (payload.card && payload.uuid) {
                scanCharacterBlock(payload, scopeLabel);
            } else {
                scanObject(payload, scopeLabel);
            }
        }
    };

    // --- Section 1.1 P0-3: Offline nextSettings / memorySettings / activeTools Credential Derivation ---
    const buildNextSettingsFromBackup = (localSettings = {}, backupSettings = {}, builtInProviders = []) => {
        const local = deepClone(isPlainObject(localSettings) ? localSettings : {});
        const incoming = sanitizeSettingsForBackup(backupSettings);
        const warnings = [];

        const builtInList = Array.isArray(builtInProviders) ? builtInProviders : [];
        const localUrlMap = new Map();
        builtInList.forEach(p => {
            if (p?.id) localUrlMap.set(p.id, normalizeComparableUrl(p.apiUrl));
        });
        (Array.isArray(local.customApiProviders) ? local.customApiProviders : []).forEach(p => {
            if (p?.id) localUrlMap.set(p.id, normalizeComparableUrl(p.apiUrl));
        });

        const next = deepClone(local);
        SAFE_SETTINGS_SCALAR_KEYS.forEach(key => {
            if (incoming[key] !== undefined) next[key] = deepClone(incoming[key]);
        });
        next.customApiProviders = deepClone(incoming.customApiProviders || []);
        next.customApiProvidersMigrated = true;
        next.apiProviderModels = deepClone(incoming.apiProviderModels || {});
        if (incoming.presetGroupMeta) {
            next.presetGroupMeta = deepClone(incoming.presetGroupMeta);
        }

        // Preserve local manual URLs & keys for uiTemplate and independentImage; warn if incoming URL differs
        const localUiUrl = String(local.uiTemplateApiUrl || '').trim();
        const incomingUiUrl = String(incoming.uiTemplateApiUrl || '').trim();
        next.uiTemplateApiUrl = localUiUrl;
        next.uiTemplateApiKey = String(local.uiTemplateApiKey || '');
        if (incomingUiUrl && normalizeComparableUrl(incomingUiUrl) !== normalizeComparableUrl(localUiUrl)) {
            warnings.push(`备份中的「UI 模板手填接口地址」与本机不同（已保留本机设置，未自动覆写，请按需手动确认）`);
        }

        const localImg = isPlainObject(local.independentImage) ? local.independentImage : {};
        const incomingImg = isPlainObject(incoming.independentImage) ? incoming.independentImage : {};
        const localImgUrl = String(localImg.url || '').trim();
        const incomingImgUrl = String(incomingImg.url || '').trim();
        next.independentImage = {
            enabled: Boolean(incomingImg.enabled),
            providerId: String(incomingImg.providerId || '').trim(),
            url: localImgUrl,
            key: String(localImg.key || ''),
            model: String(incomingImg.model || ''),
            count: Number.isFinite(Number(incomingImg.count)) ? Number(incomingImg.count) : 2,
            instruction: String(incomingImg.instruction || ''),
            reasoningEffort: incomingImg.reasoningEffort,
            maxTokens: incomingImg.maxTokens
        };
        if (incomingImgUrl && normalizeComparableUrl(incomingImgUrl) !== normalizeComparableUrl(localImgUrl)) {
            warnings.push(`备份中的「副模型配图手填接口地址」与本机不同（已保留本机设置，未自动覆写，请按需手动确认）`);
        }

        // Preserve local githubSync & imageGenKey
        next.imageGenKey = String(local.imageGenKey || '');
        next.githubSync = deepClone(local.githubSync || { owner: '', repo: '', branch: 'main', token: '', baselines: {} });

        // Build next provider URL map and verify (providerId, normalizedApiUrl) pairs
        const nextUrlMap = new Map();
        const nextRawUrlMap = new Map();
        builtInList.forEach(p => {
            if (p?.id) {
                nextUrlMap.set(p.id, normalizeComparableUrl(p.apiUrl));
                nextRawUrlMap.set(p.id, String(p.apiUrl || ''));
            }
        });
        next.customApiProviders.forEach(p => {
            if (p?.id) {
                nextUrlMap.set(p.id, normalizeComparableUrl(p.apiUrl));
                nextRawUrlMap.set(p.id, String(p.apiUrl || ''));
            }
        });

        const localKeys = isPlainObject(local.apiProviderKeys) ? local.apiProviderKeys : {};
        const nextApiProviderKeys = {};
        nextUrlMap.forEach((nextNormUrl, pid) => {
            const prevKey = String(localKeys[pid] || '');
            const prevNormUrl = localUrlMap.get(pid) || '';
            if (prevKey && prevNormUrl && nextNormUrl && prevNormUrl === nextNormUrl) {
                nextApiProviderKeys[pid] = prevKey;
            } else {
                nextApiProviderKeys[pid] = '';
            }
        });
        next.apiProviderKeys = nextApiProviderKeys;

        // Validate apiProviderId & resolve apiUrl
        if (!next.apiProviderId || !nextUrlMap.has(next.apiProviderId)) {
            next.apiProviderId = builtInList[0]?.id || next.customApiProviders[0]?.id || '';
        }
        next.apiUrl = nextRawUrlMap.get(next.apiProviderId) ?? '';

        // Strictly derive nextSettings.apiKey ONLY from verified nextApiProviderKeys[nextApiProviderId]
        next.apiKey = nextApiProviderKeys[next.apiProviderId] || '';

        // Clear dangling provider refs on slots if provider does not exist in next
        if (next.uiTemplateProviderId && !nextUrlMap.has(next.uiTemplateProviderId)) {
            next.uiTemplateProviderId = '';
        }
        if (next.independentImage.providerId && !nextUrlMap.has(next.independentImage.providerId)) {
            next.independentImage.providerId = '';
        }

        return { nextSettings: next, warnings };
    };

    const buildNextMemorySettingsFromBackup = (localMemSettings = {}, backupMemSettings = {}, validProviderIds = null) => {
        const local = deepClone(isPlainObject(localMemSettings) ? localMemSettings : {});
        const incoming = sanitizeMemorySettingsForBackup(backupMemSettings);
        const warnings = [];
        const next = deepClone(local);

        SAFE_MEMORY_SETTINGS_KEYS.forEach(key => {
            if (incoming[key] !== undefined) next[key] = deepClone(incoming[key]);
        });

        // Always keep local manual slot URLs & keys to prevent M1 fallback sending local mainKey to foreign URL
        const localSumUrl = String(local.summaryApiUrl || '').trim();
        const incomingSumUrl = String(incoming.summaryApiUrl || '').trim();
        next.summaryApiUrl = localSumUrl;
        next.summaryApiKey = String(local.summaryApiKey || '');
        if (incomingSumUrl && normalizeComparableUrl(incomingSumUrl) !== normalizeComparableUrl(localSumUrl)) {
            warnings.push(`备份中的「记忆总结手填接口地址」与本机不同（已保留本机配置，请按需手动填写）`);
        }

        const localEmbUrl = String(local.embeddingApiUrl || '').trim();
        const incomingEmbUrl = String(incoming.embeddingApiUrl || '').trim();
        next.embeddingApiUrl = localEmbUrl;
        next.embeddingApiKey = String(local.embeddingApiKey || '');
        if (incomingEmbUrl && normalizeComparableUrl(incomingEmbUrl) !== normalizeComparableUrl(localEmbUrl)) {
            warnings.push(`备份中的「向量检索手填接口地址」与本机不同（已保留本机配置，请按需手动填写）`);
        }

        if (validProviderIds instanceof Set) {
            if (next.summaryProviderId && !validProviderIds.has(next.summaryProviderId)) {
                next.summaryProviderId = '';
            }
            if (next.embeddingProviderId && !validProviderIds.has(next.embeddingProviderId)) {
                next.embeddingProviderId = '';
            }
        }

        return { nextMemorySettings: next, warnings };
    };

    const buildNextActiveToolsFromBackup = (localTools = [], backupTools = []) => {
        const localList = Array.isArray(localTools) ? localTools : [];
        const byId = new Map();
        const byCallName = new Map();
        localList.forEach(t => {
            if (!isPlainObject(t)) return;
            const keyVal = String(t.tavilyApiKey || '');
            if (t.id) byId.set(String(t.id), keyVal);
            if (t.callName) byCallName.set(String(t.callName), keyVal);
        });
        return sanitizeActiveToolsForBackup(backupTools).map(tool => {
            const restoredKey = (tool.id && byId.has(String(tool.id)))
                ? byId.get(String(tool.id))
                : ((tool.callName && byCallName.has(String(tool.callName))) ? byCallName.get(String(tool.callName)) : '');
            if (restoredKey || tool.type === 'web_search' || tool.callName === 'web_search') {
                return { ...tool, tavilyApiKey: restoredKey };
            }
            return tool;
        });
    };

    // --- Section 1.2 & 2.2: Validation, Ownership & Nested Embedding Checks ---
    const extractCharacterBusinessPayload = (block) => ({
        uuid: block.uuid,
        card: block.card,
        branches: block.branches,
        chats: block.chats,
        memories: block.memories,
        globalUiRuntime: block.globalUiRuntime || {}
    });

    const validateCharacterBlock = async (rawBlock, { verifyHash = true, expectedHash = null } = {}) => {
        if (!isPlainObject(rawBlock)) {
            throw new Error('角色数据块格式无效（必须是 JSON 对象）');
        }
        Object.keys(rawBlock).forEach(k => {
            if (FORBIDDEN_CHARACTER_TOP_KEYS.has(k)) {
                throw new Error(`角色数据块包含禁止字段：${k}`);
            }
        });
        assertZeroCredentials(rawBlock, 'character-block');
        const uuid = typeof rawBlock.uuid === 'string' ? rawBlock.uuid.trim() : '';
        if (!uuid || uuid !== rawBlock.uuid) {
            throw new Error('角色数据块缺少合法 uuid');
        }
        if (uuid.includes('__branch__')) {
            throw new Error(`非法角色 uuid（不可包含 __branch__）：${uuid}`);
        }
        if (!isPlainObject(rawBlock.card)) {
            throw new Error(`角色 ${uuid} 缺少 card 对象`);
        }
        if (String(rawBlock.card.uuid || '') !== uuid) {
            throw new Error(`角色归属校验失败：外层 uuid (${uuid}) 与 card.uuid (${rawBlock.card.uuid || ''}) 不一致`);
        }

        // Branches structure & uniqueness
        const rawBranchesObj = rawBlock.branches;
        if (!isPlainObject(rawBranchesObj) || !Array.isArray(rawBranchesObj.branches) || rawBranchesObj.branches.length === 0) {
            throw new Error(`角色 ${uuid} 缺少有效的 branches 分支定义`);
        }
        const branchIds = new Set();
        rawBranchesObj.branches.forEach(b => {
            if (!isPlainObject(b) || typeof b.id !== 'string' || !b.id.trim()) {
                throw new Error(`角色 ${uuid} 存在无效分支 ID`);
            }
            if (b.id.includes('__branch__')) {
                throw new Error(`角色 ${uuid} 存在非法分支 ID：${b.id}`);
            }
            if (branchIds.has(b.id)) {
                throw new Error(`角色 ${uuid} 存在重复分支 ID：${b.id}`);
            }
            branchIds.add(b.id);
        });
        const activeBranchId = String(rawBranchesObj.activeBranchId || '');
        if (!activeBranchId || !branchIds.has(activeBranchId)) {
            throw new Error(`角色 ${uuid} 的 activeBranchId (${activeBranchId}) 不在已声明分支列表中`);
        }

        const declaredScopeIds = new Set();
        branchIds.forEach(bid => declaredScopeIds.add(buildScopeId(uuid, bid)));

        // Chats ownership & completeness (empty [] is valid; missing key is rejected)
        if (!isPlainObject(rawBlock.chats)) {
            throw new Error(`角色 ${uuid} 缺少 chats 对象`);
        }
        Object.keys(rawBlock.chats).forEach(scopeId => {
            if (!declaredScopeIds.has(scopeId)) {
                throw new Error(`角色 ${uuid} 聊天数据存在越权或未声明的分支作用域：${scopeId}`);
            }
            if (!Array.isArray(rawBlock.chats[scopeId])) {
                throw new Error(`角色 ${uuid} 分支 ${scopeId} 的聊天记录格式无效`);
            }
        });
        declaredScopeIds.forEach(scopeId => {
            if (!Object.prototype.hasOwnProperty.call(rawBlock.chats, scopeId)) {
                throw new Error(`角色 ${uuid} 缺少已声明分支的聊天数据块：${scopeId}`);
            }
        });

        // Memories ownership & completeness
        if (!isPlainObject(rawBlock.memories)) {
            throw new Error(`角色 ${uuid} 缺少 memories 对象`);
        }
        Object.keys(rawBlock.memories).forEach(scopeId => {
            if (!declaredScopeIds.has(scopeId)) {
                throw new Error(`角色 ${uuid} 记忆数据存在越权或未声明的分支作用域：${scopeId}`);
            }
            if (!Array.isArray(rawBlock.memories[scopeId])) {
                throw new Error(`角色 ${uuid} 分支 ${scopeId} 的记忆列表格式无效`);
            }
        });
        declaredScopeIds.forEach(scopeId => {
            if (!Object.prototype.hasOwnProperty.call(rawBlock.memories, scopeId)) {
                throw new Error(`角色 ${uuid} 缺少已声明分支的记忆数据块：${scopeId}`);
            }
        });

        // globalUiRuntime ownership
        const rawRuntime = rawBlock.globalUiRuntime === undefined ? {} : rawBlock.globalUiRuntime;
        if (!isPlainObject(rawRuntime)) {
            throw new Error(`角色 ${uuid} 的 globalUiRuntime 格式无效`);
        }
        Object.keys(rawRuntime).forEach(tplId => {
            const byScope = rawRuntime[tplId];
            if (!isPlainObject(byScope)) {
                throw new Error(`角色 ${uuid} 的 globalUiRuntime[${tplId}] 格式无效`);
            }
            Object.keys(byScope).forEach(scopeId => {
                if (!declaredScopeIds.has(scopeId)) {
                    throw new Error(`角色 ${uuid} 的全局模板运行态包含越权作用域：${scopeId}`);
                }
            });
        });

        // Whole-block canonical SHA-256 verification BEFORE any embedding tolerance
        const business = extractCharacterBusinessPayload(rawBlock);
        const computedHash = await computeCanonicalSha256(business);
        const hasExpected = expectedHash !== null && expectedHash !== undefined;
        const targetHash = hasExpected ? expectedHash : (rawBlock.hash !== undefined && rawBlock.hash !== null ? rawBlock.hash : null);
        if (verifyHash && (hasExpected || targetHash !== null)) {
            if (!isSha256Hex(targetHash) || computedHash !== targetHash) {
                throw new Error(`角色「${rawBlock.card?.name || uuid}」数据哈希校验失败（预期 ${String(targetHash || '').slice(0, 12)}...，实际 ${computedHash.slice(0, 12)}...）`);
            }
        }

        // Now sanitize & validate embeddings on every top-level memory AND nested sourceMemories[]
        let corruptedEmbeddingCount = 0;
        const cleanedMemories = {};
        declaredScopeIds.forEach(scopeId => {
            const rawList = rawBlock.memories[scopeId];
            cleanedMemories[scopeId] = rawList.map(item => {
                const picked = pickExportableMemoryFields(item, true);
                if (!picked) return null;
                const check = validateImportedEmbedding(picked);
                if (check.hadEmbedding && !check.valid) corruptedEmbeddingCount++;
                if (Array.isArray(picked.sourceMemories)) {
                    picked.sourceMemories.forEach(src => {
                        const srcCheck = validateImportedEmbedding(src);
                        if (srcCheck.hadEmbedding && !srcCheck.valid) corruptedEmbeddingCount++;
                    });
                }
                return picked;
            }).filter(Boolean);
        });

        const cleanedBlock = {
            uuid,
            name: String(rawBlock.card?.name || rawBlock.name || '未命名角色'),
            hash: computedHash,
            card: deepClone(rawBlock.card),
            branches: deepClone(rawBranchesObj),
            chats: deepClone(rawBlock.chats),
            memories: cleanedMemories,
            globalUiRuntime: deepClone(rawRuntime)
        };

        return {
            block: cleanedBlock,
            hash: computedHash,
            corruptedEmbeddingCount,
            declaredScopeIds: [...declaredScopeIds]
        };
    };

    const validateLocalBackupEnvelope = async (parsed) => {
        if (!isPlainObject(parsed)) {
            throw new Error('备份文件不是有效的 JSON 对象');
        }
        if (parsed.type !== BACKUP_TYPE) {
            throw new Error(`不支持的备份文件类型：${String(parsed.type || '未知')}`);
        }
        if (parsed.version !== BACKUP_VERSION) {
            throw new Error(`不支持的备份文件版本：v${String(parsed.version)}（当前仅支持 v${BACKUP_VERSION}）`);
        }
        if (!isPlainObject(parsed.globals)) {
            throw new Error('备份文件缺少 globals 全局数据块');
        }
        if (!Array.isArray(parsed.characters)) {
            throw new Error('备份文件缺少 characters 角色列表');
        }

        const computedGlobalHash = await computeCanonicalSha256(parsed.globals);
        if (parsed.globalHash !== undefined && parsed.globalHash !== null) {
            if (!isSha256Hex(parsed.globalHash) || computedGlobalHash !== parsed.globalHash) {
                throw new Error('备份文件全局配置哈希校验失败，文件可能已被篡改或损坏');
            }
        }
        // Reject inbound credentials in globals (P0-3)
        assertZeroCredentials({ globals: parsed.globals }, 'local-backup-import');

        const seenUuids = new Set();
        const validatedChars = [];
        let totalCorruptedEmbeddings = 0;
        for (const rawChar of parsed.characters) {
            const res = await validateCharacterBlock(rawChar, { verifyHash: true });
            if (seenUuids.has(res.block.uuid)) {
                throw new Error(`备份文件存在重复角色 uuid：${res.block.uuid}`);
            }
            seenUuids.add(res.block.uuid);
            validatedChars.push(res.block);
            totalCorruptedEmbeddings += res.corruptedEmbeddingCount;
        }

        return {
            type: BACKUP_TYPE,
            version: BACKUP_VERSION,
            exportedAt: String(parsed.exportedAt || ''),
            globalHash: computedGlobalHash,
            globals: deepClone(parsed.globals),
            characters: validatedChars,
            corruptedEmbeddingCount: totalCorruptedEmbeddings
        };
    };

    // --- Section 1.1 P1-2: Dual-Key Global UI Templates Merge (templateId + scopeId) ---
    const mergeGlobalUiTemplates = ({
        localGlobalUiTemplates = [],
        incomingGlobalUiTemplates = [],
        importedCharacters = [], // array of validated character blocks (replacing/adding)
        retainedLocalCharacters = [], // array of local character blocks kept unchanged
        includeGlobals = true,
        mode = 'merge' // 'merge' | 'overwrite'
    }) => {
        const localList = Array.isArray(localGlobalUiTemplates) ? deepClone(localGlobalUiTemplates) : [];
        const incomingDefs = Array.isArray(incomingGlobalUiTemplates) ? sanitizeGlobalUiTemplatesForBackup(incomingGlobalUiTemplates) : [];

        // Collect all scopeIds owned by retained local characters and by imported characters
        const retainedScopeIds = new Set();
        retainedLocalCharacters.forEach(charBlock => {
            const branchList = charBlock?.branches?.branches || [{ id: STORY_BRANCH_MAIN_ID }];
            branchList.forEach(b => retainedScopeIds.add(buildScopeId(charBlock.uuid, b.id)));
        });

        const importedScopeIds = new Set();
        importedCharacters.forEach(charBlock => {
            const branchList = charBlock?.branches?.branches || [{ id: STORY_BRANCH_MAIN_ID }];
            branchList.forEach(b => importedScopeIds.add(buildScopeId(charBlock.uuid, b.id)));
        });

        const makeFullTemplate = (def) => ({
            id: String(def.id || ''),
            name: String(def.name || 'UI模板'),
            enabled: def.enabled !== false,
            scope: 'global',
            order: Number.isFinite(Number(def.order)) ? Number(def.order) : 100,
            placement: ['top', 'bottom'].includes(def.placement) ? def.placement : 'bottom',
            htmlTemplate: String(def.htmlTemplate || ''),
            initialVariableState: isPlainObject(def.initialVariableState) ? deepClone(def.initialVariableState) : {},
            variableState: isPlainObject(def.initialVariableState) ? deepClone(def.initialVariableState) : {},
            variableSchema: def.variableSchema !== undefined ? deepClone(def.variableSchema) : '',
            changeLog: [],
            runtimeByCharacter: {},
            updateMode: def.updateMode || 'merge'
        });

        let nextTemplates = [];
        const byId = new Map();
        const preservedLocalTemplateIds = [];

        if (includeGlobals) {
            incomingDefs.forEach(def => {
                if (!def.id || byId.has(def.id)) return;
                const tpl = makeFullTemplate(def);
                nextTemplates.push(tpl);
                byId.set(tpl.id, tpl);
            });

            if (mode === 'merge') {
                // Keep retained local-only characters' runtimes; if cloud deleted template T but local-only char C still references T, preserve T!
                localList.forEach(localTpl => {
                    if (!localTpl?.id) return;
                    const rtMap = isPlainObject(localTpl.runtimeByCharacter) ? localTpl.runtimeByCharacter : {};
                    const keptEntries = {};
                    Object.keys(rtMap).forEach(scopeId => {
                        if (retainedScopeIds.has(scopeId) && !importedScopeIds.has(scopeId)) {
                            keptEntries[scopeId] = deepClone(rtMap[scopeId]);
                        }
                    });
                    const keptKeys = Object.keys(keptEntries);
                    if (byId.has(localTpl.id)) {
                        const target = byId.get(localTpl.id);
                        keptKeys.forEach(scopeId => {
                            target.runtimeByCharacter[scopeId] = keptEntries[scopeId];
                        });
                    } else if (keptKeys.length > 0) {
                        // Cloud deleted template T, but retained local-only char still references T -> preserve T definition + runtime!
                        const preserved = makeFullTemplate(localTpl);
                        keptKeys.forEach(scopeId => {
                            preserved.runtimeByCharacter[scopeId] = keptEntries[scopeId];
                        });
                        nextTemplates.push(preserved);
                        byId.set(preserved.id, preserved);
                        preservedLocalTemplateIds.push(preserved.id);
                    }
                });
            }
        } else {
            // Keep local global template definitions and existing runtimes for retained chars
            localList.forEach(localTpl => {
                if (!localTpl?.id || byId.has(localTpl.id)) return;
                const cloned = deepClone(localTpl);
                if (!isPlainObject(cloned.runtimeByCharacter)) cloned.runtimeByCharacter = {};
                if (mode === 'overwrite') {
                    // Remove all non-retained runtimes when overwriting characters
                    const cleanedRt = {};
                    Object.keys(cloned.runtimeByCharacter).forEach(scopeId => {
                        if (retainedScopeIds.has(scopeId) && !importedScopeIds.has(scopeId)) {
                            cleanedRt[scopeId] = cloned.runtimeByCharacter[scopeId];
                        }
                    });
                    cloned.runtimeByCharacter = cleanedRt;
                } else {
                    // Remove stale scopes for characters being replaced before writing incoming runtimes
                    importedScopeIds.forEach(scopeId => {
                        delete cloned.runtimeByCharacter[scopeId];
                    });
                }
                nextTemplates.push(cloned);
                byId.set(cloned.id, cloned);
            });
        }

        // Write imported characters' globalUiRuntime strictly by templateId + scopeId
        let skippedRuntimeCount = 0;
        const skippedTemplateIds = new Set();
        const skippedByCharacterUuid = new Set();
        importedCharacters.forEach(charBlock => {
            const rtByTpl = isPlainObject(charBlock?.globalUiRuntime) ? charBlock.globalUiRuntime : {};
            Object.keys(rtByTpl).forEach(tplId => {
                const byScope = rtByTpl[tplId];
                if (!isPlainObject(byScope)) return;
                const targetTpl = byId.get(tplId);
                if (!targetTpl) {
                    const count = Object.keys(byScope).length;
                    if (count > 0) {
                        skippedRuntimeCount += count;
                        skippedTemplateIds.add(tplId);
                        if (charBlock?.uuid) skippedByCharacterUuid.add(charBlock.uuid);
                    }
                    return;
                }
                Object.keys(byScope).forEach(scopeId => {
                    const entry = byScope[scopeId];
                    if (!isPlainObject(entry)) return;
                    targetTpl.runtimeByCharacter[scopeId] = {
                        variableState: isPlainObject(entry.variableState) ? deepClone(entry.variableState) : {},
                        changeLog: Array.isArray(entry.changeLog) ? deepClone(entry.changeLog) : []
                    };
                });
            });
        });

        return {
            globalUiTemplates: nextTemplates,
            skippedRuntimeCount,
            skippedTemplateIds: [...skippedTemplateIds],
            skippedByCharacterUuid: [...skippedByCharacterUuid],
            preservedLocalTemplateIds
        };
    };

    // --- Section 1.4: Three-Way Per-Repo-Branch Baseline Matrix (P0-2) ---
    const getRepoBranchKey = (owner, repo, branch = 'main') => (
        `${String(owner || '').trim().toLowerCase()}/${String(repo || '').trim().toLowerCase()}@${String(branch || 'main').trim()}`
    );

    const resolveThreeWayItem = (baseHash, localHash, remoteHash) => {
        const B = baseHash ? String(baseHash) : null;
        const L = localHash ? String(localHash) : null;
        const R = remoteHash ? String(remoteHash) : null;

        if (B === null) {
            if (L === null && R !== null) {
                return { status: 'remote_only', action: 'keep_remote', needsConfirm: false, targetHash: R, nextBase: null };
            }
            if (L !== null && R === null) {
                return { status: 'local_added', action: 'upload_local', needsConfirm: false, targetHash: L, nextBase: L };
            }
            if (L !== null && R !== null) {
                if (L === R) {
                    return { status: 'synced', action: 'noop', needsConfirm: false, targetHash: R, nextBase: R };
                }
                return { status: 'conflict_no_base', action: 'conflict', needsConfirm: true, targetHash: L, nextBase: L };
            }
            return { status: 'both_absent', action: 'noop', needsConfirm: false, targetHash: null, nextBase: null };
        }

        // B !== null
        if (L === B && R === B) {
            return { status: 'synced', action: 'noop', needsConfirm: false, targetHash: B, nextBase: B };
        }
        if (L === B && R !== null && R !== B) {
            return { status: 'remote_updated', action: 'keep_remote', needsConfirm: false, targetHash: R, nextBase: B };
        }
        if (L === B && R === null) {
            return { status: 'remote_deleted', action: 'keep_remote_deleted', needsConfirm: false, targetHash: null, nextBase: B };
        }
        if (L !== null && L !== B && R === B) {
            return { status: 'local_updated', action: 'upload_local', needsConfirm: false, targetHash: L, nextBase: L };
        }
        if (L === null && R === B) {
            return { status: 'local_deleted', action: 'local_deleted_default_keep', needsConfirm: false, targetHash: R, nextBase: B };
        }
        if (L !== null && L !== B && R !== null && R !== B) {
            if (L === R) {
                return { status: 'synced', action: 'noop', needsConfirm: false, targetHash: R, nextBase: R };
            }
            return { status: 'conflict_both_edited', action: 'conflict', needsConfirm: true, targetHash: L, nextBase: L };
        }
        if (L !== null && L !== B && R === null) {
            return { status: 'conflict_edit_vs_remote_delete', action: 'conflict', needsConfirm: true, targetHash: L, nextBase: L };
        }
        if (L === null && R !== null && R !== B) {
            // Local deleted while remote edited -> safely preserve remote edit, keep B
            return { status: 'remote_updated', action: 'keep_remote', needsConfirm: false, targetHash: R, nextBase: B };
        }
        // L === null && R === null
        return { status: 'both_deleted', action: 'noop', needsConfirm: false, targetHash: null, nextBase: null };
    };

    const normalizeBaselineEntry = (raw) => {
        if (!isPlainObject(raw)) {
            return { manifestGitSha: '', globalHash: null, charHashes: {}, pendingPartialPulls: {}, lastSyncedAt: '' };
        }
        const charHashes = {};
        if (isPlainObject(raw.charHashes)) {
            Object.keys(raw.charHashes).forEach(uuid => {
                if (raw.charHashes[uuid]) charHashes[uuid] = String(raw.charHashes[uuid]);
            });
        }
        const pendingPartialPulls = {};
        if (isPlainObject(raw.pendingPartialPulls)) {
            Object.keys(raw.pendingPartialPulls).forEach(uuid => {
                const entry = raw.pendingPartialPulls[uuid];
                if (isPlainObject(entry) && entry.localHash && entry.remoteHash) {
                    pendingPartialPulls[uuid] = {
                        localHash: String(entry.localHash),
                        remoteHash: String(entry.remoteHash)
                    };
                }
            });
        }
        return {
            manifestGitSha: String(raw.manifestGitSha || ''),
            globalHash: raw.globalHash ? String(raw.globalHash) : null,
            charHashes,
            pendingPartialPulls,
            lastSyncedAt: String(raw.lastSyncedAt || '')
        };
    };

    const planUploadThreeWay = ({ localSnapshot, remoteManifest, baseline }) => {
        const base = normalizeBaselineEntry(baseline);
        const remoteCharsByUuid = new Map();
        (remoteManifest?.characters || []).forEach(entry => {
            if (entry?.uuid) remoteCharsByUuid.set(entry.uuid, entry);
        });
        const localCharsByUuid = new Map();
        (localSnapshot?.characters || []).forEach(charBlock => {
            if (charBlock?.uuid) localCharsByUuid.set(charBlock.uuid, charBlock);
        });

        const globalDecision = resolveThreeWayItem(
            base.globalHash,
            localSnapshot?.globalHash || null,
            remoteManifest?.globalHash || null
        );

        const allUuids = new Set([
            ...Object.keys(base.charHashes),
            ...Object.keys(base.pendingPartialPulls || {}),
            ...localCharsByUuid.keys(),
            ...remoteCharsByUuid.keys()
        ]);

        const items = [];
        allUuids.forEach(uuid => {
            const B = base.charHashes[uuid] || null;
            const localBlock = localCharsByUuid.get(uuid) || null;
            const remoteMeta = remoteCharsByUuid.get(uuid) || null;
            const L = localBlock?.hash || null;
            const R = remoteMeta?.hash || null;
            const pending = base.pendingPartialPulls?.[uuid] || null;

            let decision;
            if (pending) {
                // [P0-2] Prioritize pendingPartialPulls BEFORE standard three-way resolution:
                // this card was partially pulled (e.g., skipped missing global template runtime).
                if (L === null && R === null) {
                    decision = { status: 'both_deleted', action: 'noop', needsConfirm: false, targetHash: null, nextBase: null };
                } else if (L === null && R !== null) {
                    decision = resolveThreeWayItem(B, L, R);
                } else if (L !== null && R !== null && L === R) {
                    decision = { status: 'synced', action: 'noop', needsConfirm: false, targetHash: R, nextBase: R };
                } else if (L === pending.localHash) {
                    // Local was NOT edited since partial pull: never resurrect deleted remote or overwrite complete remote
                    if (R === null) {
                        decision = {
                            status: 'remote_deleted',
                            action: 'keep_remote_deleted',
                            needsConfirm: false,
                            targetHash: null,
                            nextBase: B,
                            keepPendingPartial: true
                        };
                    } else {
                        decision = {
                            status: 'remote_updated',
                            action: 'keep_remote',
                            needsConfirm: false,
                            targetHash: R,
                            nextBase: B,
                            keepPendingPartial: true
                        };
                    }
                } else {
                    // Local WAS edited while still missing skipped remote template runtime:
                    if (R === null) {
                        decision = {
                            status: 'conflict_edit_vs_remote_delete',
                            action: 'conflict',
                            needsConfirm: true,
                            targetHash: L,
                            nextBase: L,
                            partialPullConflict: true
                        };
                    } else {
                        // Even if R === B, flag explicit conflict & default to keeping complete remote unless user opts in
                        decision = {
                            status: 'conflict_partial_pull',
                            action: 'conflict',
                            needsConfirm: true,
                            targetHash: R,
                            nextBase: B,
                            partialPullConflict: true,
                            keepPendingPartial: true
                        };
                    }
                }
            } else {
                decision = resolveThreeWayItem(B, L, R);
            }

            const localBranchIds = (localBlock?.branches?.branches || []).map(b => b.id);
            const remoteBranchIds = Array.isArray(remoteMeta?.branchIds) ? remoteMeta.branchIds : [];
            const lostRemoteBranches = remoteBranchIds.filter(id => localBlock && !localBranchIds.includes(id));

            items.push({
                uuid,
                name: localBlock?.name || remoteMeta?.name || uuid,
                baseHash: B,
                localHash: L,
                remoteHash: R,
                ...decision,
                localBlock,
                remoteMeta,
                deleteRemoteChecked: false, // Default keep remote for local_deleted
                lostRemoteBranches
            });
        });

        const hasConflicts = globalDecision.needsConfirm || items.some(item => item.needsConfirm);
        return {
            globalDecision,
            items,
            hasConflicts,
            remoteExists: Boolean(remoteManifest)
        };
    };

    // [P0-1] Shared strict structural validation for remote manifest.json
    const validateRemoteManifest = (parsed) => {
        if (!isPlainObject(parsed)) {
            throw new Error('云端 manifest.json 格式无效（必须是 JSON 对象）');
        }
        if (parsed.type !== GITHUB_SYNC_TYPE) {
            throw new Error('云端 manifest.json 类型标识无效');
        }
        if (parsed.version !== GITHUB_SYNC_VERSION) {
            throw new Error(`云端清单版本不受支持（v${parsed.version}），请升级当前版本后再拉取`);
        }
        if (!isSha256Hex(parsed.globalHash)) {
            throw new Error('云端 manifest.json 缺少有效的 globalHash（必须是 64 位小写 SHA-256）');
        }
        if (!isValidSyncBlobPath(parsed.globalBlobPath)) {
            throw new Error('云端 manifest.json 缺少有效的 globalBlobPath 路径');
        }
        if (!Array.isArray(parsed.characters)) {
            throw new Error('云端 manifest.json 缺少有效的 characters 数组字段，已拒绝以免误清空本机数据');
        }
        const seenUuids = new Set();
        parsed.characters.forEach((entry, idx) => {
            if (!isPlainObject(entry)) {
                throw new Error(`云端清单第 ${idx + 1} 项角色元数据格式无效`);
            }
            const uuid = typeof entry.uuid === 'string' ? entry.uuid.trim() : '';
            if (!uuid || uuid !== entry.uuid || uuid.includes('__branch__')) {
                throw new Error(`云端清单第 ${idx + 1} 项角色 uuid 无效：${String(entry.uuid || '(空)')}`);
            }
            if (seenUuids.has(uuid)) {
                throw new Error(`云端清单存在重复角色 uuid：${uuid}`);
            }
            seenUuids.add(uuid);
            if (!isSha256Hex(entry.hash)) {
                throw new Error(`云端清单角色「${entry.name || uuid}」缺少有效的 SHA-256 哈希`);
            }
            if (!isValidSyncBlobPath(entry.blobPath)) {
                throw new Error(`云端清单角色「${entry.name || uuid}」缺少有效的 blobPath 路径`);
            }
        });
        assertZeroCredentials({ manifest: parsed }, 'remote-manifest');
        return parsed;
    };

    const sameManifestContent = (a, b) => {
        if (!a || !b) return false;
        if (String(a.globalHash || '') !== String(b.globalHash || '')) return false;
        const aChars = Array.isArray(a.characters) ? a.characters : [];
        const bChars = Array.isArray(b.characters) ? b.characters : [];
        if (aChars.length !== bChars.length) return false;
        const mapA = new Map(aChars.map(c => [c.uuid, c.hash]));
        for (const c of bChars) {
            if (mapA.get(c.uuid) !== c.hash) return false;
        }
        return true;
    };

    // --- Section 1.5: GitHub Private Repo Client (Mockable fetchImpl) ---
    const encodePathSegments = (path) => String(path || '').split('/').map(seg => encodeURIComponent(seg)).join('/');

    const createGitHubClient = ({ apiBase = GITHUB_API_BASE, fetchImpl = null } = {}) => {
        const doFetch = (...args) => {
            const fn = fetchImpl || globalThis.fetch;
            if (typeof fn !== 'function') throw new Error('当前环境缺少 fetch 接口');
            return fn(...args);
        };

        const parseJsonSafe = async (res) => {
            const text = await res.text().catch(() => '');
            if (!text) return null;
            try { return JSON.parse(text); } catch (_) { return { message: text }; }
        };

        const buildHeaders = (token, accept = 'application/vnd.github+json') => ({
            'Authorization': `Bearer ${String(token || '').trim()}`,
            'Accept': accept,
            'X-GitHub-Api-Version': '2022-11-28'
        });

        const normalizeConfig = (cfg = {}) => {
            const owner = String(cfg.owner || '').trim();
            const repo = String(cfg.repo || '').trim();
            const branch = String(cfg.branch || 'main').trim() || 'main';
            const token = String(cfg.token || '').trim();
            if (!owner || !repo) throw new Error('请先填写 GitHub 用户名（owner）和私有仓库名（repo）');
            if (!token) throw new Error('请先填写 GitHub Fine-grained Token');
            return { owner, repo, branch, token };
        };

        const verifyPrivateRepoAndBranch = async (rawCfg) => {
            const cfg = normalizeConfig(rawCfg);
            const repoUrl = `${apiBase}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}`;
            let repoRes;
            try {
                repoRes = await doFetch(repoUrl, { method: 'GET', headers: buildHeaders(cfg.token), cache: 'no-store' });
            } catch (err) {
                throw new Error(`无法连接 GitHub API，请检查网络：${err?.message || err}`);
            }
            if (repoRes.status === 401 || repoRes.status === 403) {
                throw new Error(`GitHub 鉴权失败（${repoRes.status}），请检查 Token 是否有效且具备该仓库 Contents 读写权限`);
            }
            if (repoRes.status === 404) {
                throw new Error(`仓库 ${cfg.owner}/${cfg.repo} 不存在，或 Token 无权访问该私有仓库`);
            }
            if (!repoRes.ok) {
                const body = await parseJsonSafe(repoRes);
                throw new Error(`校验仓库失败（${repoRes.status}）：${body?.message || '未知错误'}`);
            }
            const repoData = await parseJsonSafe(repoRes);
            if (!repoData || repoData.private !== true) {
                throw new Error(`安全拦截：仓库 ${cfg.owner}/${cfg.repo} 不是私有仓库（Private），禁止上传或同步任何存档数据！`);
            }

            const branchUrl = `${apiBase}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/branches/${encodeURIComponent(cfg.branch)}`;
            let branchRes;
            try {
                branchRes = await doFetch(branchUrl, { method: 'GET', headers: buildHeaders(cfg.token), cache: 'no-store' });
            } catch (err) {
                throw new Error(`校验分支失败，请检查网络：${err?.message || err}`);
            }
            if (branchRes.status === 401 || branchRes.status === 403) {
                throw new Error(`无权读取分支「${cfg.branch}」（${branchRes.status}），请检查 Token 权限`);
            }
            if (branchRes.status === 404) {
                throw new Error(`分支「${cfg.branch}」不存在（404）。请先在 GitHub 仓库勾选 Add a README file 初始化该分支后再同步`);
            }
            if (!branchRes.ok) {
                const body = await parseJsonSafe(branchRes);
                throw new Error(`校验分支失败（${branchRes.status}）：${body?.message || '未知错误'}`);
            }
            const branchData = await parseJsonSafe(branchRes);
            return { ok: true, cfg, repoData, branchData };
        };

        const readFileBytes = async (rawCfg, path) => {
            const cfg = normalizeConfig(rawCfg);
            const url = `${apiBase}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${encodePathSegments(path)}?ref=${encodeURIComponent(cfg.branch)}`;
            let res;
            try {
                res = await doFetch(url, {
                    method: 'GET',
                    headers: buildHeaders(cfg.token, 'application/vnd.github.object+json'),
                    cache: 'no-store'
                });
            } catch (err) {
                throw new Error(`读取云端文件失败（${path}）：${err?.message || err}`);
            }
            if (res.status === 404) {
                return { exists: false, sha: null, bytes: null };
            }
            if (res.status === 401 || res.status === 403) {
                throw new Error(`读取云端文件鉴权失败（${res.status}）`);
            }
            if (!res.ok) {
                const body = await parseJsonSafe(res);
                throw new Error(`读取云端文件失败（${res.status}）：${body?.message || path}`);
            }
            const data = await parseJsonSafe(res);
            if (!isPlainObject(data) || (data.type && data.type !== 'file') || !data.sha) {
                throw new Error(`云端文件响应格式异常（${path}）`);
            }
            if (data.encoding === 'base64' && typeof data.content === 'string' && data.content.trim()) {
                try {
                    return { exists: true, sha: String(data.sha), bytes: base64ToBytes(data.content) };
                } catch (_) {
                    throw new Error(`云端文件 Base64 内容损坏（${path}）`);
                }
            }
            if (data.encoding === 'none' && (!data.content || data.content === '')) {
                // Fallback for files > 1 MiB via Git Blobs API
                const blobUrl = `${apiBase}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/git/blobs/${encodeURIComponent(data.sha)}`;
                let blobRes;
                try {
                    blobRes = await doFetch(blobUrl, {
                        method: 'GET',
                        headers: buildHeaders(cfg.token, 'application/vnd.github+json'),
                        cache: 'no-store'
                    });
                } catch (err) {
                    throw new Error(`读取云端大块文件失败（${path}）：${err?.message || err}`);
                }
                if (!blobRes.ok) {
                    const body = await parseJsonSafe(blobRes);
                    throw new Error(`读取云端大块文件失败（${blobRes.status}）：${body?.message || path}`);
                }
                const blobData = await parseJsonSafe(blobRes);
                if (!isPlainObject(blobData) || blobData.encoding !== 'base64' || typeof blobData.content !== 'string') {
                    throw new Error(`云端大块文件内容损坏（${path}）`);
                }
                try {
                    return { exists: true, sha: String(data.sha), bytes: base64ToBytes(blobData.content) };
                } catch (_) {
                    throw new Error(`云端大块文件 Base64 解码失败（${path}）`);
                }
            }
            throw new Error(`云端文件编码格式不支持或内容已损坏（${path}）`);
        };

        const readRemoteManifest = async (rawCfg) => {
            const res = await readFileBytes(rawCfg, GITHUB_MANIFEST_PATH);
            if (!res.exists) return { exists: false, gitSha: null, manifest: null };
            let parsed;
            try {
                parsed = JSON.parse(textDecoder.decode(res.bytes));
            } catch (_) {
                throw new Error('云端 manifest.json 解析失败，文件已损坏');
            }
            validateRemoteManifest(parsed);
            return { exists: true, gitSha: res.sha, manifest: parsed };
        };

        const blobExists = async (rawCfg, path) => {
            const cfg = normalizeConfig(rawCfg);
            const url = `${apiBase}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${encodePathSegments(path)}?ref=${encodeURIComponent(cfg.branch)}`;
            const res = await doFetch(url, {
                method: 'GET',
                headers: buildHeaders(cfg.token, 'application/vnd.github.object+json'),
                cache: 'no-store'
            });
            if (res.status === 404) return false;
            if (res.ok) return true;
            if (res.status === 401 || res.status === 403) {
                throw new Error(`检查云端分块权限失败（${res.status}）`);
            }
            const body = await parseJsonSafe(res);
            throw new Error(`检查云端分块失败（${res.status}）：${body?.message || path}`);
        };

        const putFileBytes = async (rawCfg, path, bytes, message, sha = null) => {
            const cfg = normalizeConfig(rawCfg);
            const url = `${apiBase}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${encodePathSegments(path)}`;
            const bodyObj = {
                message,
                content: bytesToBase64(bytes),
                branch: cfg.branch
            };
            if (sha) bodyObj.sha = sha;
            let res;
            try {
                res = await doFetch(url, {
                    method: 'PUT',
                    headers: {
                        ...buildHeaders(cfg.token, 'application/vnd.github+json'),
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify(bodyObj)
                });
            } catch (err) {
                const netErr = new Error(`上传文件网络中断（${path}）：${err?.message || err}`);
                netErr.isNetworkOrTimeout = true;
                throw netErr;
            }
            const data = await parseJsonSafe(res);
            if (!res.ok) {
                const err = new Error(`写入云端失败（${res.status}）：${data?.message || path}`);
                err.status = res.status;
                throw err;
            }
            return { sha: String(data?.content?.sha || '') };
        };

        const readAndVerifyJsonBlob = async (rawCfg, path, expectedHash) => {
            if (!isSha256Hex(expectedHash)) {
                throw new Error(`云端数据块缺少有效的预期 SHA-256 哈希（${path}）`);
            }
            const res = await readFileBytes(rawCfg, path);
            if (!res.exists) throw new Error(`云端数据块缺失：${path}`);
            const text = await gunzipOrText(res.bytes);
            let parsed;
            try {
                parsed = JSON.parse(text);
            } catch (_) {
                throw new Error(`云端数据块 JSON 解析失败：${path}`);
            }
            const actualHash = await computeCanonicalSha256(parsed);
            if (actualHash !== expectedHash) {
                throw new Error(`云端数据块哈希验真失败（${path}）：预期 ${expectedHash.slice(0, 12)}...，实际 ${actualHash.slice(0, 12)}...`);
            }
            return { data: parsed, hash: actualHash };
        };

        const preflightCompressBlobs = async (items) => {
            // items: [{ label, hash, path, data }]
            const prepared = [];
            for (const item of items) {
                const rawBytes = textEncoder.encode(canonicalJsonStringify(item.data));
                const { bytes, compressed } = await gzipCompressBytes(rawBytes);
                if (bytes.byteLength > MAX_GITHUB_BLOB_BYTES) {
                    const mb = (bytes.byteLength / (1024 * 1024)).toFixed(2);
                    throw new Error(`数据块「${item.label}」压缩后体积为 ${mb} MiB，超过 GitHub 单块 20 MiB 上限（${MAX_GITHUB_BLOB_BYTES} 字节），已中止上传（未写入任何文件）。请改用「本地全量备份」导出单文件。`);
                }
                prepared.push({ ...item, bytes, compressed });
            }
            return prepared;
        };

        const uploadWithImmutableBlobs = async ({
            cfg,
            pendingBlobs, // [{ label, hash, path, data }]
            targetManifest,
            previewManifestGitSha,
            remoteManifest,
            onProgress = () => {}
        }) => {
            // 0. Security guard on manifest & blobs
            assertZeroCredentials({ manifest: targetManifest }, 'github-manifest');
            for (const blob of pendingBlobs) {
                assertZeroCredentials(blob.data, `github-blob:${blob.label}`);
            }

            // 1. Verify private repo & branch BEFORE any PUT
            await verifyPrivateRepoAndBranch(cfg);

            // 2. Lost-response / no-op retry check: if remote manifest already equals targetManifest, zero PUTs!
            const latestRemote = await readRemoteManifest(cfg);
            if (latestRemote.exists && sameManifestContent(latestRemote.manifest, targetManifest)) {
                return {
                    manifestGitSha: latestRemote.gitSha,
                    uploadedBlobs: 0,
                    skippedBlobs: pendingBlobs.length,
                    recoveredFromLostResponse: true
                };
            }
            if (previewManifestGitSha && latestRemote.exists && latestRemote.gitSha !== previewManifestGitSha) {
                const err = new Error('云端存档清单已被其他设备更新，请重新预览后再上传');
                err.status = 409;
                throw err;
            }
            if (!previewManifestGitSha && latestRemote.exists) {
                const err = new Error('云端已出现新的存档清单，请重新预览后再上传');
                err.status = 409;
                throw err;
            }

            // 3. Preflight compress & strict 20 MiB check on ALL blobs BEFORE any PUT
            onProgress('正在压缩并预检数据块体积...');
            const preparedBlobs = await preflightCompressBlobs(pendingBlobs);

            // 4. Upload immutable blobs (never overwrite existing blob!)
            let uploadedBlobs = 0;
            let skippedBlobs = 0;
            const knownRemotePaths = new Set();
            if (remoteManifest?.globalBlobPath) knownRemotePaths.add(remoteManifest.globalBlobPath);
            (remoteManifest?.characters || []).forEach(c => { if (c?.blobPath) knownRemotePaths.add(c.blobPath); });

            for (let i = 0; i < preparedBlobs.length; i++) {
                const item = preparedBlobs[i];
                onProgress(`正在上传分块 ${i + 1}/${preparedBlobs.length}：${item.label}`);
                if (knownRemotePaths.has(item.path)) {
                    skippedBlobs++;
                    continue;
                }
                const exists = await blobExists(cfg, item.path);
                if (exists) {
                    skippedBlobs++;
                    continue;
                }
                try {
                    await putFileBytes(cfg, item.path, item.bytes, `rphub-sync: add blob ${item.hash.slice(0, 12)}`);
                    uploadedBlobs++;
                } catch (err) {
                    // If immutable content-addressed blob raced and already exists (422), verify existence
                    if (err.status === 422 && await blobExists(cfg, item.path)) {
                        skippedBlobs++;
                        continue;
                    }
                    throw err;
                }
            }

            // 5. Publish manifest.json LAST with previewed git SHA
            onProgress('正在发布云端清单 manifest.json...');
            const manifestBytes = textEncoder.encode(JSON.stringify(targetManifest, null, 2));
            try {
                const putRes = await putFileBytes(
                    cfg,
                    GITHUB_MANIFEST_PATH,
                    manifestBytes,
                    `rphub-sync: publish manifest ${targetManifest.updatedAt || ''}`,
                    previewManifestGitSha || null
                );
                return {
                    manifestGitSha: putRes.sha,
                    uploadedBlobs,
                    skippedBlobs,
                    recoveredFromLostResponse: false
                };
            } catch (err) {
                if (err.status === 409 || err.status === 422) {
                    throw new Error('云端清单在发布时发生并发冲突（409/422），未强行覆盖，请重新预览后再上传');
                }
                if (err.isNetworkOrTimeout) {
                    // Immediate lost-response verification: re-read manifest to check if commit landed
                    try {
                        const check = await readRemoteManifest(cfg);
                        if (check.exists && sameManifestContent(check.manifest, targetManifest)) {
                            return {
                                manifestGitSha: check.gitSha,
                                uploadedBlobs,
                                skippedBlobs,
                                recoveredFromLostResponse: true
                            };
                        }
                    } catch (_) {
                        // Still offline -> bubble up original error; next click will also recover
                    }
                }
                throw err;
            }
        };

        return {
            verifyPrivateRepoAndBranch,
            readFileBytes,
            readRemoteManifest,
            blobExists,
            putFileBytes,
            readAndVerifyJsonBlob,
            preflightCompressBlobs,
            uploadWithImmutableBlobs
        };
    };

    // --- Snapshot Collector & Atomic Apply Plan Builder ---
    const formatBackupTimestamp = (date = new Date()) => {
        const pad = n => String(n).padStart(2, '0');
        return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
    };

    const countCharacterStats = (charBlock) => {
        const branches = charBlock?.branches?.branches || [];
        let messageCount = 0;
        let memoryCount = 0;
        let vectorCount = 0;
        Object.values(charBlock?.chats || {}).forEach(list => {
            if (Array.isArray(list)) messageCount += list.length;
        });
        Object.values(charBlock?.memories || {}).forEach(list => {
            if (!Array.isArray(list)) return;
            memoryCount += list.length;
            list.forEach(m => {
                if (m?.embeddingQ && m?.embeddingEncoding === EMBEDDING_STORAGE_ENCODING) vectorCount++;
            });
        });
        return {
            branchIds: branches.map(b => b.id),
            branchCount: branches.length,
            messageCount,
            memoryCount,
            vectorCount
        };
    };

    // Builds writes, deletes, deletedLegacyLogicalKeys for RPHubStorage.batchCommitMainStorage
    const buildRestoreCommitPlan = ({
        localSnapshot,
        localRawState, // { settings, memorySettings, activeTools, globalUiTemplates, lastActiveCharIndex }
        incomingGlobals, // null if not applying globals
        incomingCharacters, // array of validated character blocks to import/pull
        mode = 'merge', // 'merge' | 'overwrite'
        includeGlobals = true,
        builtInProviders = [],
        nextGithubSyncBaselines = null // null for local import (NEVER modifies baselines!)
    }) => {
        const localChars = localSnapshot.characters || [];
        const localByUuid = new Map(localChars.map(c => [c.uuid, c]));
        const incomingByUuid = new Map(incomingCharacters.map(c => [c.uuid, c]));

        const finalCharacters = [];
        const retainedLocalCharacters = [];
        const replacedLocalCharacters = [];
        const removedLocalCharacters = [];

        if (mode === 'overwrite') {
            incomingCharacters.forEach(c => finalCharacters.push(c));
            localChars.forEach(lc => {
                if (incomingByUuid.has(lc.uuid)) replacedLocalCharacters.push(lc);
                else removedLocalCharacters.push(lc);
            });
        } else {
            // Smart Merge: keep local order for existing chars (updating matched ones), append new incoming chars
            const added = new Set();
            localChars.forEach(lc => {
                if (incomingByUuid.has(lc.uuid)) {
                    finalCharacters.push(incomingByUuid.get(lc.uuid));
                    replacedLocalCharacters.push(lc);
                    added.add(lc.uuid);
                } else {
                    finalCharacters.push(lc);
                    retainedLocalCharacters.push(lc);
                    added.add(lc.uuid);
                }
            });
            incomingCharacters.forEach(ic => {
                if (!added.has(ic.uuid)) {
                    finalCharacters.push(ic);
                    added.add(ic.uuid);
                }
            });
        }

        const writes = [];
        const deletes = [];
        const deletedLegacyLogicalKeys = [];
        const warnings = [];

        // Characters list
        writes.push({ logicalKey: 'characters', value: finalCharacters.map(c => deepClone(c.card)) });

        // Write imported/replaced character branches, chats, memories
        incomingCharacters.forEach(ic => {
            const nextScopeIds = new Set();
            writes.push({ logicalKey: `branches_${ic.uuid}`, value: deepClone(ic.branches) });
            (ic.branches?.branches || []).forEach(b => {
                const sid = buildScopeId(ic.uuid, b.id);
                nextScopeIds.add(sid);
                writes.push({ logicalKey: `chat_${sid}`, value: deepClone(ic.chats[sid] || []) });
                writes.push({ logicalKey: `classic_memories_${sid}`, value: deepClone(ic.memories[sid] || []) });
            });
            // Delete orphaned branches from replaced local char
            const oldLocal = localByUuid.get(ic.uuid);
            if (oldLocal) {
                (oldLocal.branches?.branches || []).forEach(b => {
                    const oldSid = buildScopeId(ic.uuid, b.id);
                    if (!nextScopeIds.has(oldSid)) {
                        deletes.push(`chat_${oldSid}`, `classic_memories_${oldSid}`);
                        deletedLegacyLogicalKeys.push(`chat_${oldSid}`, `classic_memories_${oldSid}`);
                    }
                });
            }
        });

        // Delete removed characters (overwrite mode)
        removedLocalCharacters.forEach(rc => {
            deletes.push(`branches_${rc.uuid}`);
            deletedLegacyLogicalKeys.push(`branches_${rc.uuid}`);
            (rc.branches?.branches || []).forEach(b => {
                const sid = buildScopeId(rc.uuid, b.id);
                deletes.push(`chat_${sid}`, `classic_memories_${sid}`);
                deletedLegacyLogicalKeys.push(`chat_${sid}`, `classic_memories_${sid}`);
            });
        });

        // Dual-key Global UI Templates merge (P1-2)
        const uiMerge = mergeGlobalUiTemplates({
            localGlobalUiTemplates: localRawState.globalUiTemplates || [],
            incomingGlobalUiTemplates: incomingGlobals?.global_ui_templates || [],
            importedCharacters: incomingCharacters,
            retainedLocalCharacters,
            includeGlobals: Boolean(includeGlobals && incomingGlobals),
            mode
        });
        writes.push({ logicalKey: 'global_ui_templates', value: uiMerge.globalUiTemplates });

        // Settings & Globals
        const applyGlobals = Boolean(includeGlobals && incomingGlobals);
        let nextSettings = deepClone(localRawState.settings || {});

        if (applyGlobals) {
            const builtSettings = buildNextSettingsFromBackup(localRawState.settings, incomingGlobals.settings || {}, builtInProviders);
            nextSettings = builtSettings.nextSettings;
            warnings.push(...builtSettings.warnings);

            const validProviderIds = new Set([
                ...(Array.isArray(builtInProviders) ? builtInProviders.map(p => p.id) : []),
                ...(Array.isArray(nextSettings.customApiProviders) ? nextSettings.customApiProviders.map(p => p.id) : [])
            ]);
            const builtMem = buildNextMemorySettingsFromBackup(localRawState.memorySettings, incomingGlobals.memory_settings || {}, validProviderIds);
            warnings.push(...builtMem.warnings);

            const nextActiveTools = buildNextActiveToolsFromBackup(localRawState.activeTools || [], incomingGlobals.active_tools || []);

            writes.push({ logicalKey: 'memory_settings', value: builtMem.nextMemorySettings });
            writes.push({ logicalKey: 'active_tools', value: nextActiveTools });
            if (Array.isArray(incomingGlobals.presets)) writes.push({ logicalKey: 'presets', value: deepClone(incomingGlobals.presets) });
            if (Array.isArray(incomingGlobals.global_regex)) writes.push({ logicalKey: 'global_regex', value: deepClone(incomingGlobals.global_regex) });
            if (Array.isArray(incomingGlobals.regex)) writes.push({ logicalKey: 'regex', value: deepClone(incomingGlobals.regex) });
            if (Array.isArray(incomingGlobals.global_worldinfo)) writes.push({ logicalKey: 'global_worldinfo', value: deepClone(incomingGlobals.global_worldinfo) });
            if (Array.isArray(incomingGlobals.worldinfo)) writes.push({ logicalKey: 'worldinfo', value: deepClone(incomingGlobals.worldinfo) });
            if (isPlainObject(incomingGlobals.worldinfo_settings)) writes.push({ logicalKey: 'worldinfo_settings', value: deepClone(incomingGlobals.worldinfo_settings) });
            if (isPlainObject(incomingGlobals.user)) writes.push({ logicalKey: 'user', value: deepClone(incomingGlobals.user) });
            if (Array.isArray(incomingGlobals.user_profiles)) writes.push({ logicalKey: 'user_profiles', value: deepClone(incomingGlobals.user_profiles) });
            if (incomingGlobals.active_profile_id) writes.push({ logicalKey: 'active_profile_id', value: String(incomingGlobals.active_profile_id) });
        }

        // Update githubSync.baselines ONLY when explicitly passed (cloud sync); local import passes null!
        if (nextGithubSyncBaselines !== null) {
            if (!isPlainObject(nextSettings.githubSync)) {
                nextSettings.githubSync = { owner: '', repo: '', branch: 'main', token: '', baselines: {} };
            }
            nextSettings.githubSync.baselines = deepClone(nextGithubSyncBaselines);
        }

        if (applyGlobals || nextGithubSyncBaselines !== null) {
            writes.push({ logicalKey: 'settings', value: nextSettings });
        }

        // Map lastActiveCharUuid -> new index (fallback 0 or -1)
        const preferredUuid = applyGlobals && incomingGlobals?.lastActiveCharUuid
            ? String(incomingGlobals.lastActiveCharUuid)
            : (localChars[localRawState.lastActiveCharIndex]?.uuid || '');
        let nextLastActiveIdx = preferredUuid
            ? finalCharacters.findIndex(c => c.uuid === preferredUuid)
            : -1;
        if (nextLastActiveIdx < 0) {
            nextLastActiveIdx = finalCharacters.length > 0 ? 0 : -1;
        }
        if (nextLastActiveIdx >= 0) {
            writes.push({ logicalKey: 'last_active_char', value: nextLastActiveIdx });
        } else {
            deletes.push('last_active_char');
            deletedLegacyLogicalKeys.push('last_active_char');
        }

        return {
            writes,
            deletes,
            deletedLegacyLogicalKeys,
            warnings,
            skippedGlobalUiRuntimeCount: uiMerge.skippedRuntimeCount,
            skippedGlobalUiTemplateIds: uiMerge.skippedTemplateIds,
            skippedGlobalUiRuntimeCharUuids: uiMerge.skippedByCharacterUuid,
            preservedLocalTemplateIds: uiMerge.preservedLocalTemplateIds,
            mergedGlobalUiTemplates: uiMerge.globalUiTemplates,
            nextLastActiveIdx,
            finalCharacterCount: finalCharacters.length
        };
    };

    const extractAppliedGlobalUiRuntime = (charBlock, templates) => {
        const scopeIds = new Set((charBlock?.branches?.branches || []).map(b => buildScopeId(charBlock.uuid, b.id)));
        const out = {};
        (templates || []).forEach(tpl => {
            if (!tpl?.id || !isPlainObject(tpl.runtimeByCharacter)) return;
            scopeIds.forEach(sid => {
                const rt = tpl.runtimeByCharacter[sid];
                if (!isPlainObject(rt)) return;
                if (!out[tpl.id]) out[tpl.id] = {};
                out[tpl.id][sid] = {
                    variableState: isPlainObject(rt.variableState) ? deepClone(rt.variableState) : {},
                    changeLog: Array.isArray(rt.changeLog) ? deepClone(rt.changeLog) : []
                };
            });
        });
        return out;
    };

    // --- Vue Composable for app.js integration ---
    const useLocalGithubBackup = (deps) => {
        const { reactive } = Vue;
        const client = createGitHubClient({ fetchImpl: deps.fetchImpl });

        const state = reactive({
            busy: false,
            progressText: '',
            configExpanded: false,
            guideExpanded: false,
            testingConnection: false,
            connectionStatus: '', // '' | 'ok' | 'error'
            connectionMessage: '',
            lastSyncSummary: '',
            // Unified confirmation/preview modal
            modal: {
                show: false,
                kind: '', // 'local_import' | 'github_pull' | 'github_upload'
                title: '',
                mode: 'merge', // 'merge' | 'overwrite' (for import / pull)
                includeGlobals: true,
                summary: null, // { added, updated, unchanged, conflicts, remoteDeleted, localDeleted, branchLossWarnings, globalChanged, totalChars }
                uploadItems: [], // mutable items for local_deleted deleteRemoteChecked checkboxes
                partialConflictItems: [], // mutable items for conflict_partial_pull overwriteRemoteChecked checkboxes (default false = keep remote)
                warnings: [],
                _context: null
            }
        });

        const getStorage = () => deps.storage || window.RPHubStorage;

        const readLocalSnapshot = async () => {
            const storage = getStorage();
            await storage.initDB();
            const rawState = await deps.readCurrentRawState();
            const chars = Array.isArray(rawState.characters) ? rawState.characters : [];
            const globalTemplates = Array.isArray(rawState.globalUiTemplates) ? rawState.globalUiTemplates : [];

            const globals = {
                settings: sanitizeSettingsForBackup(rawState.settings),
                memory_settings: sanitizeMemorySettingsForBackup(rawState.memorySettings),
                active_tools: sanitizeActiveToolsForBackup(rawState.activeTools),
                presets: deepClone(rawState.presets || []),
                global_regex: deepClone(rawState.globalRegexScripts || []),
                regex: deepClone(rawState.regexScripts || []),
                global_worldinfo: deepClone(rawState.globalWorldInfo || []),
                worldinfo: deepClone(rawState.worldInfo || []),
                worldinfo_settings: deepClone(rawState.worldInfoSettings || {}),
                global_ui_templates: sanitizeGlobalUiTemplatesForBackup(globalTemplates),
                user: deepClone(rawState.user || {}),
                user_profiles: deepClone(rawState.userProfiles || []),
                active_profile_id: String(rawState.activeProfileId || ''),
                lastActiveCharUuid: rawState.lastActiveCharUuid ? String(rawState.lastActiveCharUuid) : ''
            };
            const globalHash = await computeCanonicalSha256(globals);

            const charBlocks = [];
            for (const char of chars) {
                if (!char || !char.uuid) continue;
                const savedBranches = await storage.getScopedStoredValue('branches', char.uuid);
                const stableTs = Number(char?.createdAt) || 0;
                const rawNormalizedBranches = deps.normalizeStoryBranches
                    ? deps.normalizeStoryBranches(char, savedBranches)
                    : (Array.isArray(savedBranches?.branches) && savedBranches.branches.length
                        ? savedBranches.branches
                        : [{ id: STORY_BRANCH_MAIN_ID, name: '主线', parentId: null, createdAt: stableTs, updatedAt: stableTs, forkFloor: 0, floorCount: 0, messageCount: 0, wordCount: 0 }]);
                // [P1-2] Stabilize timestamps synthesized from Date.now() for characters without stored branches_<uuid>
                const savedBranchMap = new Map(
                    (Array.isArray(savedBranches?.branches) ? savedBranches.branches : [])
                        .filter(b => b && b.id)
                        .map(b => [String(b.id), b])
                );
                const normalizedBranches = deepClone(rawNormalizedBranches).map(b => {
                    const orig = savedBranchMap.get(String(b.id));
                    if (!orig) {
                        b.createdAt = stableTs;
                        b.updatedAt = stableTs;
                    } else {
                        if (!Number(orig.createdAt)) b.createdAt = stableTs;
                        if (!Number(orig.updatedAt)) b.updatedAt = Number(orig.createdAt) || stableTs;
                    }
                    return b;
                });
                const activeBranchId = normalizedBranches.some(b => b.id === savedBranches?.activeBranchId)
                    ? savedBranches.activeBranchId
                    : normalizedBranches[0].id;
                const branchesObj = { activeBranchId, branches: normalizedBranches };

                const chats = {};
                const memories = {};
                const scopeIds = [];
                for (const b of normalizedBranches) {
                    const sid = buildScopeId(char.uuid, b.id);
                    scopeIds.push(sid);
                    const rawChat = await storage.getScopedStoredValue('chat', sid);
                    chats[sid] = Array.isArray(rawChat) ? deepClone(rawChat) : [];
                    const rawMem = await storage.getScopedStoredValue('classic_memories', sid);
                    memories[sid] = Array.isArray(rawMem)
                        ? rawMem.map(item => pickExportableMemoryFields(item, true)).filter(Boolean)
                        : [];
                }

                // Extract globalUiRuntime strictly keyed by templateId -> scopeId
                const globalUiRuntime = {};
                globalTemplates.forEach(tpl => {
                    if (!tpl?.id || !isPlainObject(tpl.runtimeByCharacter)) return;
                    scopeIds.forEach(sid => {
                        const rt = tpl.runtimeByCharacter[sid];
                        if (!isPlainObject(rt)) return;
                        if (!globalUiRuntime[tpl.id]) globalUiRuntime[tpl.id] = {};
                        globalUiRuntime[tpl.id][sid] = {
                            variableState: isPlainObject(rt.variableState) ? deepClone(rt.variableState) : {},
                            changeLog: Array.isArray(rt.changeLog) ? deepClone(rt.changeLog) : []
                        };
                    });
                });

                const business = {
                    uuid: char.uuid,
                    card: deepClone(char),
                    branches: branchesObj,
                    chats,
                    memories,
                    globalUiRuntime
                };
                const hash = await computeCanonicalSha256(business);
                charBlocks.push({
                    uuid: char.uuid,
                    name: String(char.name || '未命名角色'),
                    hash,
                    ...business
                });
            }

            const fingerprint = await computeCanonicalSha256({
                globalHash,
                chars: charBlocks.map(c => ({ uuid: c.uuid, hash: c.hash }))
            });

            return {
                rawState,
                globals,
                globalHash,
                characters: charBlocks,
                fingerprint
            };
        };

        const prepareSnapshotSafe = async () => {
            if (typeof deps.flushPendingSavesOrThrow === 'function') {
                await deps.flushPendingSavesOrThrow();
            }
            return readLocalSnapshot();
        };

        const closeModal = () => {
            if (state.busy) return;
            state.modal.show = false;
            state.modal._context = null;
            state.modal.uploadItems = [];
            state.modal.partialConflictItems = [];
            state.modal.warnings = [];
        };

        // --- Route A: Full Local Backup Export ---
        const exportLocalBackup = async () => {
            if (state.busy) return;
            state.busy = true;
            state.progressText = '正在保存当前状态并打包全量备份...';
            try {
                const stopped = await deps.stopCurrentCharacterWork();
                if (!stopped) throw new Error('正在生成中，请先停止生成后再导出备份');
                const snapshot = await prepareSnapshotSafe();
                const payload = {
                    type: BACKUP_TYPE,
                    version: BACKUP_VERSION,
                    exportedAt: new Date().toISOString(),
                    globalHash: snapshot.globalHash,
                    globals: snapshot.globals,
                    characters: snapshot.characters
                };
                assertZeroCredentials(payload, 'local-backup');
                state.progressText = '正在压缩备份文件...';
                const rawBytes = textEncoder.encode(JSON.stringify(payload));
                const { bytes, compressed } = await gzipCompressBytes(rawBytes);
                const ext = compressed ? 'json.gz' : 'json';
                const filename = `rphub-full-backup-${formatBackupTimestamp()}.${ext}`;
                const blob = new Blob([bytes], { type: compressed ? 'application/gzip' : 'application/json' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = filename;
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                setTimeout(() => URL.revokeObjectURL(url), 5000);
                deps.toast(`全量备份已导出：${filename}（共 ${snapshot.characters.length} 张角色卡，不含任何密钥）`, 'success');
            } catch (error) {
                console.error('Local backup export failed:', error);
                deps.toast(error?.message || '导出全量备份失败', 'error', 5000);
            } finally {
                state.busy = false;
                state.progressText = '';
            }
        };

        // --- Route A: Full Local Backup Import (Step 1: Parse & Preview) ---
        const openLocalImportFile = async (file) => {
            if (!file || state.busy) return;
            state.busy = true;
            state.progressText = '正在解析并校验本地备份文件...';
            try {
                const arrayBuffer = await file.arrayBuffer();
                const jsonText = await gunzipOrText(new Uint8Array(arrayBuffer));
                let parsed;
                try {
                    parsed = JSON.parse(jsonText);
                } catch (_) {
                    throw new Error('备份文件 JSON 格式无效，无法解析');
                }
                const validated = await validateLocalBackupEnvelope(parsed);
                const localSnapshot = await prepareSnapshotSafe();
                const localByUuid = new Map(localSnapshot.characters.map(c => [c.uuid, c]));

                const added = [];
                const updated = [];
                const unchanged = [];
                const branchLossWarnings = [];

                validated.characters.forEach(ic => {
                    const local = localByUuid.get(ic.uuid);
                    if (!local) {
                        added.push({ uuid: ic.uuid, name: ic.name, stats: countCharacterStats(ic) });
                    } else if (local.hash === ic.hash) {
                        unchanged.push({ uuid: ic.uuid, name: ic.name });
                    } else {
                        updated.push({ uuid: ic.uuid, name: ic.name, stats: countCharacterStats(ic) });
                        const inBranchIds = new Set((ic.branches?.branches || []).map(b => b.id));
                        const lost = (local.branches?.branches || []).filter(b => !inBranchIds.has(b.id)).map(b => b.name || b.id);
                        if (lost.length > 0) {
                            branchLossWarnings.push(`角色「${ic.name}」覆盖后将移除本机独有分支：${lost.join('、')}`);
                        }
                    }
                });

                const localOnly = localSnapshot.characters
                    .filter(lc => !validated.characters.some(ic => ic.uuid === lc.uuid))
                    .map(lc => ({ uuid: lc.uuid, name: lc.name }));

                const warnings = [...branchLossWarnings];
                if (validated.corruptedEmbeddingCount > 0) {
                    warnings.push(`检测到 ${validated.corruptedEmbeddingCount} 条记忆向量损坏，导入时已自动清除损坏向量并完整保留摘要原文`);
                }

                state.modal.kind = 'local_import';
                state.modal.title = '导入本地全量备份';
                state.modal.mode = 'merge';
                state.modal.includeGlobals = true;
                state.modal.summary = {
                    fileName: file.name,
                    exportedAt: validated.exportedAt,
                    added,
                    updated,
                    unchanged,
                    localOnly,
                    globalChanged: validated.globalHash !== localSnapshot.globalHash,
                    totalChars: validated.characters.length
                };
                state.modal.warnings = warnings;
                state.modal._context = {
                    validated,
                    previewFingerprint: localSnapshot.fingerprint
                };
                state.modal.show = true;
            } catch (error) {
                console.error('Local backup parse failed:', error);
                deps.toast(error?.message || '读取本地备份失败', 'error', 6000);
            } finally {
                state.busy = false;
                state.progressText = '';
            }
        };

        // --- Route D1: Test Connection ---
        const testGithubConnection = async () => {
            if (state.testingConnection || state.busy) return;
            state.testingConnection = true;
            state.connectionStatus = '';
            state.connectionMessage = '';
            try {
                const cfg = deps.getGithubConfig();
                const res = await client.verifyPrivateRepoAndBranch(cfg);
                const manifestCheck = await client.readRemoteManifest(cfg);
                state.connectionStatus = 'ok';
                state.connectionMessage = manifestCheck.exists
                    ? `已连接私有库 ${res.cfg.owner}/${res.cfg.repo}@${res.cfg.branch}（云端已有 ${manifestCheck.manifest.characters?.length || 0} 张角色卡）`
                    : `已连接私有库 ${res.cfg.owner}/${res.cfg.repo}@${res.cfg.branch}（云端尚未初始化存档，可直接上传）`;
                deps.toast('GitHub 私有库连接验证通过', 'success');
            } catch (error) {
                state.connectionStatus = 'error';
                state.connectionMessage = error?.message || '连接验证失败';
                deps.toast(state.connectionMessage, 'error', 5000);
            } finally {
                state.testingConnection = false;
            }
        };

        // --- Route D1: Upload Preview ---
        const previewGithubUpload = async () => {
            if (state.busy) return;
            state.busy = true;
            state.progressText = '正在校验私有仓库并比对云端差异...';
            try {
                const cfg = deps.getGithubConfig();
                await client.verifyPrivateRepoAndBranch(cfg);
                const remoteRes = await client.readRemoteManifest(cfg);
                const localSnapshot = await prepareSnapshotSafe();
                const rbKey = getRepoBranchKey(cfg.owner, cfg.repo, cfg.branch);
                const baseline = localSnapshot.rawState.settings?.githubSync?.baselines?.[rbKey] || null;
                const plan = planUploadThreeWay({
                    localSnapshot,
                    remoteManifest: remoteRes.manifest,
                    baseline
                });

                const added = plan.items.filter(i => i.status === 'local_added');
                const updated = plan.items.filter(i => i.status === 'local_updated');
                const conflicts = plan.items.filter(i => i.needsConfirm);
                const remoteOnly = plan.items.filter(i => i.status === 'remote_only');
                const remoteUpdated = plan.items.filter(i => i.status === 'remote_updated');
                const remoteDeleted = plan.items.filter(i => i.status === 'remote_deleted');
                const localDeleted = plan.items.filter(i => i.status === 'local_deleted');
                const unchanged = plan.items.filter(i => i.status === 'synced');

                const warnings = [];
                if (plan.globalDecision.needsConfirm) {
                    warnings.push('全局设置（预设/世界书/正则/模板/人设）与云端存在并发编辑冲突，确认上传将以本机为准覆盖云端全局块');
                } else if (plan.globalDecision.status === 'remote_updated') {
                    warnings.push('云端全局设置较新，本次上传将自动沿用云端全局设置（本机待拉取）');
                }
                conflicts.forEach(item => {
                    if (item.status === 'conflict_partial_pull') {
                        warnings.push(`角色「${item.name}」此前部分拉取时跳过了缺失的全局模板运行态且本机已有编辑：默认保留云端完整版本；仅显式勾选覆盖才会以本机版本替换云端（将丢失未同步的全局模板变量与变更日志）`);
                    } else if (item.status === 'conflict_edit_vs_remote_delete') {
                        warnings.push(`角色「${item.name}」在云端已被删除但本机有编辑，确认上传将重新恢复该角色到云端`);
                    } else {
                        warnings.push(`角色「${item.name}」与云端存在编辑冲突，确认上传将以本机为准覆盖云端版本`);
                    }
                });
                remoteDeleted.forEach(item => {
                    if (item.keepPendingPartial) {
                        warnings.push(`角色「${item.name}」已在云端被删除且本机未编辑，本次上传将保持远端删除状态，不会重新上传`);
                    }
                });
                plan.items.forEach(item => {
                    if ((item.action === 'upload_local' || item.needsConfirm) && item.lostRemoteBranches.length > 0) {
                        warnings.push(`角色「${item.name}」上传后云端将不再包含分支：${item.lostRemoteBranches.join('、')}`);
                    }
                });

                state.modal.kind = 'github_upload';
                state.modal.title = '上传到 GitHub 私有云存档';
                state.modal.includeGlobals = true;
                state.modal.uploadItems = localDeleted.map(i => ({
                    uuid: i.uuid,
                    name: i.name,
                    deleteRemoteChecked: false
                }));
                state.modal.partialConflictItems = conflicts
                    .filter(i => i.status === 'conflict_partial_pull')
                    .map(i => ({
                        uuid: i.uuid,
                        name: i.name,
                        overwriteRemoteChecked: false
                    }));
                state.modal.summary = {
                    repoLabel: `${cfg.owner}/${cfg.repo}@${cfg.branch}`,
                    remoteExists: Boolean(remoteRes.exists && remoteRes.manifest),
                    added,
                    updated,
                    conflicts,
                    remoteOnly,
                    remoteUpdated,
                    remoteDeleted,
                    localDeleted,
                    unchanged,
                    globalStatus: plan.globalDecision.status,
                    hasConflicts: plan.hasConflicts
                };
                state.modal.warnings = warnings;
                state.modal._context = {
                    cfg: deepClone(cfg),
                    rbKey,
                    remoteRes,
                    plan,
                    previewFingerprint: localSnapshot.fingerprint
                };
                state.modal.show = true;
            } catch (error) {
                console.error('GitHub upload preview failed:', error);
                deps.toast(error?.message || '预览上传差异失败', 'error', 6000);
            } finally {
                state.busy = false;
                state.progressText = '';
            }
        };

        // --- Route D1: Pull Preview ---
        const previewGithubPull = async () => {
            if (state.busy) return;
            state.busy = true;
            state.progressText = '正在校验私有仓库并读取云端清单...';
            try {
                const cfg = deps.getGithubConfig();
                await client.verifyPrivateRepoAndBranch(cfg);
                const remoteRes = await client.readRemoteManifest(cfg);
                if (!remoteRes.exists || !remoteRes.manifest) {
                    throw new Error('云端尚无存档（未找到 rphub-sync/manifest.json），请先从有数据的设备上传');
                }
                const localSnapshot = await prepareSnapshotSafe();
                const localByUuid = new Map(localSnapshot.characters.map(c => [c.uuid, c]));
                const remoteChars = Array.isArray(remoteRes.manifest.characters) ? remoteRes.manifest.characters : [];

                const added = [];
                const updated = [];
                const unchanged = [];
                const branchLossWarnings = [];

                remoteChars.forEach(rc => {
                    const local = localByUuid.get(rc.uuid);
                    if (!local) {
                        added.push(rc);
                    } else if (local.hash === rc.hash) {
                        unchanged.push(rc);
                    } else {
                        updated.push(rc);
                        const remoteBranchIds = new Set(Array.isArray(rc.branchIds) ? rc.branchIds : []);
                        const lost = (local.branches?.branches || []).filter(b => !remoteBranchIds.has(b.id)).map(b => b.name || b.id);
                        if (lost.length > 0) {
                            branchLossWarnings.push(`角色「${rc.name}」拉取更新后将丢失本机独有分支：${lost.join('、')}`);
                        }
                    }
                });

                const localOnly = localSnapshot.characters
                    .filter(lc => !remoteChars.some(rc => rc.uuid === lc.uuid))
                    .map(lc => ({ uuid: lc.uuid, name: lc.name }));

                state.modal.kind = 'github_pull';
                state.modal.title = '从 GitHub 私有云拉取存档';
                state.modal.mode = 'merge';
                state.modal.includeGlobals = true;
                state.modal.summary = {
                    repoLabel: `${cfg.owner}/${cfg.repo}@${cfg.branch}`,
                    updatedAt: remoteRes.manifest.updatedAt || '',
                    added,
                    updated,
                    unchanged,
                    localOnly,
                    globalChanged: remoteRes.manifest.globalHash !== localSnapshot.globalHash,
                    totalChars: remoteChars.length
                };
                state.modal.warnings = branchLossWarnings;
                state.modal._context = {
                    cfg: deepClone(cfg),
                    rbKey: getRepoBranchKey(cfg.owner, cfg.repo, cfg.branch),
                    remoteRes,
                    previewFingerprint: localSnapshot.fingerprint
                };
                state.modal.show = true;
            } catch (error) {
                console.error('GitHub pull preview failed:', error);
                deps.toast(error?.message || '读取云端清单失败', 'error', 6000);
            } finally {
                state.busy = false;
                state.progressText = '';
            }
        };

        // --- Unified Confirm Executor with Freeze & Hash Re-check (P1-1 / M4-T09) ---
        const confirmModalAction = async () => {
            const ctx = state.modal._context;
            const kind = state.modal.kind;
            if (!ctx || state.busy) return;

            // Immediately freeze editing before any async step
            state.busy = true;
            state.progressText = '正在冻结编辑并排空待写任务...';
            try {
                const stopped = await deps.stopCurrentCharacterWork();
                if (!stopped) {
                    throw new Error('当前对话仍在运行且未能停止，已中止操作，本机数据未作任何改动');
                }
                const freshLocal = await prepareSnapshotSafe();
                if (freshLocal.fingerprint !== ctx.previewFingerprint) {
                    throw new Error('预览期间本机数据已发生变化，为防意外覆盖已中止操作，请重新预览');
                }

                const storage = getStorage();

                if (kind === 'local_import') {
                    state.progressText = '正在单事务原子写入本机数据库...';
                    const plan = buildRestoreCommitPlan({
                        localSnapshot: freshLocal,
                        localRawState: freshLocal.rawState,
                        incomingGlobals: ctx.validated.globals,
                        incomingCharacters: ctx.validated.characters,
                        mode: state.modal.mode,
                        includeGlobals: state.modal.includeGlobals,
                        builtInProviders: deps.builtInProviders || [],
                        nextGithubSyncBaselines: null // Local import NEVER touches githubSync.baselines
                    });

                    await storage.batchCommitMainStorage({
                        writes: plan.writes,
                        deletes: plan.deletes,
                        deletedLegacyLogicalKeys: plan.deletedLegacyLogicalKeys
                    });

                    state.progressText = '正在刷新界面状态...';
                    await deps.reloadAfterAtomicCommit({
                        preferredLastActiveIdx: plan.nextLastActiveIdx
                    });

                    state.modal.show = false;
                    state.modal._context = null;
                    const extra = [];
                    if (plan.skippedGlobalUiRuntimeCount > 0) {
                        extra.push(`跳过 ${plan.skippedGlobalUiRuntimeCount} 条本机缺失的全局模板运行态`);
                    }
                    if (plan.warnings.length > 0) {
                        extra.push(`${plan.warnings.length} 项地址差异已保留本机设置`);
                    }
                    const suffix = extra.length ? `（${extra.join('；')}）` : '';
                    deps.toast(`本地备份恢复完成（共 ${plan.finalCharacterCount} 张角色卡）${suffix}`, 'success', 6000);
                    return;
                }

                if (kind === 'github_upload') {
                    const { cfg, rbKey, remoteRes, plan } = ctx;
                    const deleteCheckedSet = new Set(
                        (state.modal.uploadItems || []).filter(i => i.deleteRemoteChecked).map(i => i.uuid)
                    );
                    const overwritePartialSet = new Set(
                        (state.modal.partialConflictItems || []).filter(i => i.overwriteRemoteChecked).map(i => i.uuid)
                    );
                    const includeGlobals = Boolean(state.modal.includeGlobals);
                    const prevBaselines = deepClone(freshLocal.rawState.settings?.githubSync?.baselines || {});
                    const prevEntry = normalizeBaselineEntry(prevBaselines[rbKey]);
                    const nextBase = normalizeBaselineEntry(prevEntry);

                    const pendingBlobs = [];
                    let targetGlobalHash = remoteRes.manifest?.globalHash || null;
                    let targetGlobalBlobPath = remoteRes.manifest?.globalBlobPath || '';

                    // Global block decision
                    if (includeGlobals) {
                        const gd = plan.globalDecision;
                        if (gd.action === 'upload_local' || gd.needsConfirm) {
                            targetGlobalHash = freshLocal.globalHash;
                            targetGlobalBlobPath = `${GITHUB_BLOBS_PREFIX}/${targetGlobalHash}.json.gz`;
                            pendingBlobs.push({
                                label: '全局配置与设定',
                                hash: targetGlobalHash,
                                path: targetGlobalBlobPath,
                                data: freshLocal.globals
                            });
                            nextBase.globalHash = targetGlobalHash;
                        } else if (gd.status === 'synced') {
                            targetGlobalHash = freshLocal.globalHash;
                            targetGlobalBlobPath = remoteRes.manifest?.globalBlobPath || `${GITHUB_BLOBS_PREFIX}/${targetGlobalHash}.json.gz`;
                            nextBase.globalHash = targetGlobalHash;
                        } else {
                            // remote_only / remote_updated -> keep remote, keep prevBase.globalHash untouched!
                            if (!targetGlobalHash) {
                                targetGlobalHash = freshLocal.globalHash;
                                targetGlobalBlobPath = `${GITHUB_BLOBS_PREFIX}/${targetGlobalHash}.json.gz`;
                                pendingBlobs.push({
                                    label: '全局配置与设定',
                                    hash: targetGlobalHash,
                                    path: targetGlobalBlobPath,
                                    data: freshLocal.globals
                                });
                                nextBase.globalHash = targetGlobalHash;
                            }
                        }
                    } else if (!targetGlobalHash) {
                        // [P1-1] Never silently upload globals when user unchecked includeGlobals on first-ever upload!
                        throw new Error('首次上传初始化云端存档必须勾选「同步全局设置」以建立完整清单；已取消本次上传，未写入任何文件');
                    }

                    // Per-character decisions following exact 10-row matrix
                    const targetChars = [];
                    for (const item of plan.items) {
                        if (item.status === 'local_deleted') {
                            if (deleteCheckedSet.has(item.uuid)) {
                                // User explicitly confirmed deleting from remote
                                delete nextBase.charHashes[item.uuid];
                                delete nextBase.pendingPartialPulls[item.uuid];
                                continue;
                            }
                            // Default keep remote & keep B unchanged
                            if (item.remoteMeta) targetChars.push(deepClone(item.remoteMeta));
                            continue;
                        }
                        if (item.status === 'conflict_partial_pull') {
                            if (!overwritePartialSet.has(item.uuid)) {
                                // [P0-2] Default keep complete remote version & preserve baseline + pendingPartialPulls
                                if (item.remoteMeta) targetChars.push(deepClone(item.remoteMeta));
                                continue;
                            }
                            // User explicitly opted into overwriting cloud despite missing skipped template runtime
                        }
                        if (item.action === 'upload_local' || item.needsConfirm) {
                            const lb = item.localBlock;
                            const blobPath = `${GITHUB_BLOBS_PREFIX}/${lb.hash}.json.gz`;
                            const stats = countCharacterStats(lb);
                            pendingBlobs.push({
                                label: lb.name,
                                hash: lb.hash,
                                path: blobPath,
                                data: extractCharacterBusinessPayload(lb)
                            });
                            targetChars.push({
                                uuid: lb.uuid,
                                name: lb.name,
                                hash: lb.hash,
                                blobPath,
                                ...stats
                            });
                            nextBase.charHashes[lb.uuid] = lb.hash;
                            delete nextBase.pendingPartialPulls[lb.uuid];
                            continue;
                        }
                        if (item.status === 'synced' && item.remoteMeta) {
                            targetChars.push(deepClone(item.remoteMeta));
                            nextBase.charHashes[item.uuid] = item.targetHash;
                            delete nextBase.pendingPartialPulls[item.uuid];
                            continue;
                        }
                        if (item.status === 'remote_only' || item.status === 'remote_updated') {
                            // Keep remote, do NOT modify nextBase for this item!
                            if (item.remoteMeta) targetChars.push(deepClone(item.remoteMeta));
                            continue;
                        }
                        if (item.status === 'remote_deleted') {
                            // Keep remote deleted (do NOT resurrect), keep B unchanged!
                            continue;
                        }
                        if (item.status === 'both_deleted') {
                            delete nextBase.charHashes[item.uuid];
                            delete nextBase.pendingPartialPulls[item.uuid];
                        }
                    }

                    const targetManifest = {
                        type: GITHUB_SYNC_TYPE,
                        version: GITHUB_SYNC_VERSION,
                        updatedAt: new Date().toISOString(),
                        globalHash: targetGlobalHash,
                        globalBlobPath: targetGlobalBlobPath,
                        characters: targetChars
                    };

                    const uploadRes = await client.uploadWithImmutableBlobs({
                        cfg,
                        pendingBlobs,
                        targetManifest,
                        previewManifestGitSha: remoteRes.gitSha,
                        remoteManifest: remoteRes.manifest,
                        onProgress: (msg) => { state.progressText = msg; }
                    });

                    // Save updated per-repo-branch baseline atomically
                    nextBase.manifestGitSha = uploadRes.manifestGitSha;
                    nextBase.lastSyncedAt = new Date().toISOString();
                    prevBaselines[rbKey] = nextBase;

                    const nextSettings = deepClone(freshLocal.rawState.settings || {});
                    if (!isPlainObject(nextSettings.githubSync)) {
                        nextSettings.githubSync = { owner: '', repo: '', branch: 'main', token: '', baselines: {} };
                    }
                    nextSettings.githubSync.baselines = prevBaselines;

                    await storage.batchCommitMainStorage({
                        writes: [{ logicalKey: 'settings', value: nextSettings }]
                    });
                    await deps.syncGithubBaselinesToMemory(prevBaselines);

                    state.modal.show = false;
                    state.modal._context = null;
                    state.lastSyncSummary = `最近上传：${new Date().toLocaleTimeString()}（新增/更新上传 ${uploadRes.uploadedBlobs} 块，复用 ${uploadRes.skippedBlobs} 块）`;
                    deps.toast(
                        uploadRes.recoveredFromLostResponse
                            ? '云端存档已与本次内容一致，同步确认完成'
                            : `云端同步完成：上传 ${uploadRes.uploadedBlobs} 个分块，跳过复用 ${uploadRes.skippedBlobs} 个分块`,
                        'success',
                        5000
                    );
                    return;
                }

                if (kind === 'github_pull') {
                    const { cfg, rbKey, remoteRes } = ctx;
                    const manifest = remoteRes.manifest;
                    const mode = state.modal.mode;
                    const includeGlobals = Boolean(state.modal.includeGlobals);
                    const localByUuid = new Map(freshLocal.characters.map(c => [c.uuid, c]));

                    // Download globals if checked & changed
                    let incomingGlobals = null;
                    if (includeGlobals) {
                        if (manifest.globalHash === freshLocal.globalHash) {
                            incomingGlobals = freshLocal.globals;
                        } else {
                            state.progressText = '正在下载并校验全局配置块...';
                            const gRes = await client.readAndVerifyJsonBlob(cfg, manifest.globalBlobPath, manifest.globalHash);
                            // [P0-3] Reject inbound credentials in cloud globals block
                            assertZeroCredentials({ globals: gRes.data }, 'github-pull-globals');
                            incomingGlobals = gRes.data;
                        }
                    }

                    // Download & validate only changed/missing characters (skip identical hashes!)
                    validateRemoteManifest(manifest);
                    const remoteChars = manifest.characters;
                    const downloadedChars = [];
                    let totalCorruptedEmbeddings = 0;

                    for (let i = 0; i < remoteChars.length; i++) {
                        const meta = remoteChars[i];
                        const existingLocal = localByUuid.get(meta.uuid);
                        if (existingLocal && existingLocal.hash === meta.hash) {
                            if (mode === 'overwrite') {
                                downloadedChars.push(existingLocal);
                            }
                            continue;
                        }
                        state.progressText = `正在下载角色 (${i + 1}/${remoteChars.length})：${meta.name || meta.uuid}`;
                        const blobRes = await client.readAndVerifyJsonBlob(cfg, meta.blobPath, meta.hash);
                        const validated = await validateCharacterBlock(blobRes.data, { verifyHash: true, expectedHash: meta.hash });
                        if (validated.block.uuid !== meta.uuid) {
                            throw new Error(`云端角色块 uuid 归属不一致：清单声明 ${meta.uuid}，数据块实际为 ${validated.block.uuid}`);
                        }
                        downloadedChars.push(validated.block);
                        totalCorruptedEmbeddings += validated.corruptedEmbeddingCount;
                    }

                    // Re-verify local snapshot did NOT mutate during download (M4-T09)
                    const preCommitLocal = await prepareSnapshotSafe();
                    if (preCommitLocal.fingerprint !== ctx.previewFingerprint) {
                        throw new Error('下载期间本机数据已发生变化，为防意外覆盖已中止写入，请重新拉取');
                    }

                    // Build commit plan first so we know actual post-merge global templates & skipped runtimes (P0-2)
                    state.progressText = '正在单事务原子写入本机数据库...';
                    const commitPlan = buildRestoreCommitPlan({
                        localSnapshot: preCommitLocal,
                        localRawState: preCommitLocal.rawState,
                        incomingGlobals,
                        incomingCharacters: downloadedChars,
                        mode,
                        includeGlobals,
                        builtInProviders: deps.builtInProviders || [],
                        nextGithubSyncBaselines: null
                    });

                    // Compute accurate per-item baseline strictly from what actually landed locally (P0-2)
                    const prevBaselines = deepClone(preCommitLocal.rawState.settings?.githubSync?.baselines || {});
                    const nextBase = normalizeBaselineEntry(prevBaselines[rbKey]);
                    nextBase.manifestGitSha = remoteRes.gitSha || '';
                    nextBase.lastSyncedAt = new Date().toISOString();

                    if (includeGlobals && manifest.globalHash && commitPlan.preservedLocalTemplateIds.length === 0 && commitPlan.warnings.length === 0) {
                        nextBase.globalHash = manifest.globalHash;
                    }

                    const downloadedByUuid = new Map(downloadedChars.map(c => [c.uuid, c]));
                    const remoteUuidSet = new Set(remoteChars.map(c => c.uuid));
                    for (const rc of remoteChars) {
                        const landedChar = downloadedByUuid.get(rc.uuid) || localByUuid.get(rc.uuid);
                        if (!landedChar) continue;
                        const appliedRuntime = extractAppliedGlobalUiRuntime(landedChar, commitPlan.mergedGlobalUiTemplates);
                        const actualLocalHash = await computeCanonicalSha256({
                            uuid: landedChar.uuid,
                            card: landedChar.card,
                            branches: landedChar.branches,
                            chats: landedChar.chats,
                            memories: landedChar.memories,
                            globalUiRuntime: appliedRuntime
                        });
                        if (actualLocalHash === rc.hash) {
                            nextBase.charHashes[rc.uuid] = rc.hash;
                            delete nextBase.pendingPartialPulls[rc.uuid];
                        } else {
                            // Partial apply (e.g. skipped missing global template or stripped corrupted embedding):
                            // keep previous common baseline & record pending partial hash so subsequent uploads keep remote intact!
                            nextBase.pendingPartialPulls[rc.uuid] = {
                                localHash: actualLocalHash,
                                remoteHash: rc.hash
                            };
                        }
                    }
                    if (mode === 'overwrite') {
                        Object.keys(nextBase.charHashes).forEach(uuid => {
                            if (!remoteUuidSet.has(uuid)) delete nextBase.charHashes[uuid];
                        });
                        Object.keys(nextBase.pendingPartialPulls).forEach(uuid => {
                            if (!remoteUuidSet.has(uuid)) delete nextBase.pendingPartialPulls[uuid];
                        });
                    }
                    prevBaselines[rbKey] = nextBase;

                    // Attach updated baselines into the same single-transaction settings write
                    const existingSettingsWrite = commitPlan.writes.find(w => w.logicalKey === 'settings');
                    if (existingSettingsWrite) {
                        if (!isPlainObject(existingSettingsWrite.value.githubSync)) {
                            existingSettingsWrite.value.githubSync = { owner: '', repo: '', branch: 'main', token: '', baselines: {} };
                        }
                        existingSettingsWrite.value.githubSync.baselines = deepClone(prevBaselines);
                    } else {
                        const nextSettings = deepClone(preCommitLocal.rawState.settings || {});
                        if (!isPlainObject(nextSettings.githubSync)) {
                            nextSettings.githubSync = { owner: '', repo: '', branch: 'main', token: '', baselines: {} };
                        }
                        nextSettings.githubSync.baselines = deepClone(prevBaselines);
                        commitPlan.writes.push({ logicalKey: 'settings', value: nextSettings });
                    }

                    await storage.batchCommitMainStorage({
                        writes: commitPlan.writes,
                        deletes: commitPlan.deletes,
                        deletedLegacyLogicalKeys: commitPlan.deletedLegacyLogicalKeys
                    });

                    state.progressText = '正在刷新界面状态...';
                    await deps.reloadAfterAtomicCommit({
                        preferredLastActiveIdx: commitPlan.nextLastActiveIdx
                    });

                    state.modal.show = false;
                    state.modal._context = null;
                    state.lastSyncSummary = `最近拉取：${new Date().toLocaleTimeString()}（共 ${commitPlan.finalCharacterCount} 张角色卡）`;
                    const extra = [];
                    if (totalCorruptedEmbeddings > 0) extra.push(`已自动清理 ${totalCorruptedEmbeddings} 条损坏向量`);
                    if (commitPlan.skippedGlobalUiRuntimeCount > 0) extra.push(`跳过 ${commitPlan.skippedGlobalUiRuntimeCount} 条本机缺失的全局模板运行态`);
                    if (commitPlan.warnings.length > 0) extra.push(`${commitPlan.warnings.length} 项地址差异已保留本机设置`);
                    const suffix = extra.length ? `（${extra.join('；')}）` : '';
                    deps.toast(`云端存档拉取完成（共 ${commitPlan.finalCharacterCount} 张角色卡）${suffix}`, 'success', 6000);
                }
            } catch (error) {
                console.error('Backup/Sync confirm failed:', error);
                deps.toast(error?.message || '操作失败，本机数据未作修改', 'error', 6500);
            } finally {
                state.busy = false;
                state.progressText = '';
            }
        };

        return {
            backupSyncState: state,
            exportLocalBackup,
            openLocalImportFile,
            testGithubConnection,
            previewGithubUpload,
            previewGithubPull,
            confirmBackupSyncModal: confirmModalAction,
            closeBackupSyncModal: closeModal
        };
    };

    window.RPHubLocalGithubBackup = Object.freeze({
        BACKUP_TYPE,
        BACKUP_VERSION,
        GITHUB_SYNC_TYPE,
        GITHUB_SYNC_VERSION,
        GITHUB_MANIFEST_PATH,
        GITHUB_BLOBS_PREFIX,
        MAX_GITHUB_BLOB_BYTES,
        stripUrlCredentials,
        normalizeComparableUrl,
        canonicalJsonStringify,
        sha256Hex,
        sha256PureJs,
        computeCanonicalSha256,
        bytesToBase64,
        base64ToBytes,
        gzipCompressBytes,
        gunzipOrText,
        validateImportedEmbedding,
        pickExportableMemoryFields,
        sanitizeSettingsForBackup,
        sanitizeMemorySettingsForBackup,
        sanitizeActiveToolsForBackup,
        sanitizeGlobalUiTemplatesForBackup,
        assertZeroCredentials,
        buildNextSettingsFromBackup,
        buildNextMemorySettingsFromBackup,
        buildNextActiveToolsFromBackup,
        validateCharacterBlock,
        validateLocalBackupEnvelope,
        validateRemoteManifest,
        mergeGlobalUiTemplates,
        getRepoBranchKey,
        resolveThreeWayItem,
        planUploadThreeWay,
        sameManifestContent,
        createGitHubClient,
        buildRestoreCommitPlan,
        useLocalGithubBackup
    });
})();
