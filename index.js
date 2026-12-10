import { CLASSIFIER_DEFAULTS, classifySpeakers, completionEndpoint } from './classifier.mjs';
import { buildSpeech, localSpeaker, normalizeName, parseDialogue, previousStory, speakerScene } from './protocol.mjs';

const KEY = 'native-dialogue-voice';
const PANEL = 'ndv-settings';
const DEFAULTS = { endpoint: '', tailnetHost: '', roleBooks: {}, classifier: CLASSIFIER_DEFAULTS };
const SECRET_KEY = KEY + ':classifier-key';
const audio = new Audio();
audio.preload = 'none';
const rendered = new WeakMap();
const classifications = new Map();
const overrides = new Map();
const audioCache = new Map();
let wire = null;
let currentAudio = null;
let currentJob = 0;
let currentController = null;
let renderPending = false;
let tabSecret = null;

function context() {
    return SillyTavern.getContext();
}

function settings() {
    const store = context().extensionSettings;
    return store[KEY] ??= structuredClone(DEFAULTS);
}

function cardKey(ctx) {
    if (ctx.groupId) return 'group:' + ctx.groupId;
    const character = ctx.characters?.[ctx.characterId];
    return character?.avatar ? 'card:' + character.avatar : 'card:' + (ctx.characterId ?? 'default');
}

function roleBook(key = cardKey(context())) {
    const all = settings().roleBooks;
    if (Object.hasOwn(all, key)) return all[key];
    if (key.startsWith('card:')) return all['char_' + context().characterId] ?? [];
    return [];
}

function endpoint(address = settings().endpoint) {
    const configured = address.trim();
    const host = location.hostname;
    const candidate = configured || (settings().tailnetHost === host && location.protocol === 'https:'
        ? 'https://' + host + ':8443/v1/audio/speech'
        : 'http://' + host + ':7880/v1/audio/speech');
    const url = new URL(candidate);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
        || !url.pathname.endsWith('/v1/audio/speech')) {
        throw new Error('请填写以 /v1/audio/speech 结尾的 HTTP 或 HTTPS 合成地址。');
    }
    if (location.protocol === 'https:' && url.protocol !== 'https:') {
        throw new Error('HTTPS 酒馆需要 HTTPS 的 TTS 地址。');
    }
    return url;
}

function classifierSettings() {
    return { ...CLASSIFIER_DEFAULTS, ...settings().classifier };
}

function readSecret(storage) {
    try { return JSON.parse(window[storage].getItem(SECRET_KEY)); } catch { return null; }
}

function storedKey(apiUrl) {
    return [tabSecret, readSecret('sessionStorage'), readSecret('localStorage')]
        .find(item => item?.apiUrl === apiUrl)?.key ?? '';
}

function writeKey(apiUrl, key, remember) {
    tabSecret = key ? { apiUrl, key } : null;
    for (const storage of ['sessionStorage', 'localStorage']) {
        try {
            if (tabSecret && (storage === 'localStorage') === remember) {
                window[storage].setItem(SECRET_KEY, JSON.stringify(tabSecret));
            } else {
                window[storage].removeItem(SECRET_KEY);
            }
        } catch {
            // The in-memory key still works if browser storage is unavailable.
        }
    }
}

function notice(message) {
    if (wire) wire.status.textContent = message;
    if (message) window.toastr?.info(message, '母语对白配音');
}

function element(tag, options = {}) {
    return Object.assign(document.createElement(tag), options);
}

async function fetchVoices(address) {
    const url = endpoint(address);
    url.pathname = url.pathname.replace(/\/v1\/audio\/speech$/, '/api/v1/voices');
    url.search = '';
    let reply;
    try {
        reply = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(12000) });
    } catch (error) {
        if (error.name === 'TimeoutError') throw new Error('读取音色列表超时，请确认 TTS 服务已就绪。');
        throw new Error('无法连接音色服务。请确认 TTS 地址可从当前浏览器访问，并检查跨域权限。');
    }
    if (!reply.ok) throw new Error('读取音色列表失败（HTTP ' + reply.status + '）。');
    const { data } = await reply.json();
    return data.filter(item => typeof item.id === 'string').map(item => item.id);
}

function refreshPanel() {
    if (!wire) return;
    wire.endpoint.value = settings().endpoint;
    wire.endpoint.placeholder = (() => { try { return endpoint().href; } catch { return ''; } })();
    showClassifier();
    refreshRolePanel();
}

function refreshRolePanel() {
    if (!wire) return;
    wire.card.textContent = context().groupId
        ? '当前群聊的角色音色'
        : '当前角色卡的音色 · ' + (context().characters?.[context().characterId]?.name || '默认');
    drawRoles(roleBook());
}

function showClassifier() {
    const config = classifierSettings();
    const fields = wire.classifier;
    fields.enabled.checked = config.enabled;
    fields.apiUrl.value = config.apiUrl;
    fields.model.value = config.model;
    fields.temperature.value = config.temperature ?? '';
    fields.tokenField.value = config.tokenField;
    fields.maxTokens.value = config.maxTokens;
    fields.timeout.value = config.timeout;
    fields.contextTurns.value = config.contextTurns;
    fields.key.value = '';
    fields.key.placeholder = storedKey(config.apiUrl) ? '此浏览器已保存密钥' : '需要授权时填写';
    fields.remember.checked = readSecret('localStorage')?.apiUrl === config.apiUrl;
}

function readClassifierFields(forTest = false) {
    const fields = wire.classifier;
    const address = fields.apiUrl.value.trim();
    const apiUrl = address ? completionEndpoint(address, location.protocol === 'https:') : '';
    const model = fields.model.value.trim();
    const enabled = fields.enabled.checked;
    if ((enabled || forTest) && (!apiUrl || !model)) throw new Error('请填写副模型 API 地址和模型名。');
    if (fields.key.value.trim() && !apiUrl) throw new Error('请先填写副模型 API 地址。');
    if ([fields.temperature, fields.maxTokens, fields.timeout].some(field => !field.validity.valid)) {
        throw new Error('请检查副模型的温度、Token 上限和超时秒数。');
    }
    return {
        enabled, apiUrl, model, temperature: fields.temperature.value === '' ? null : Number(fields.temperature.value),
        tokenField: fields.tokenField.value, maxTokens: Number(fields.maxTokens.value), timeout: Number(fields.timeout.value),
        contextTurns: Number(fields.contextTurns.value),
    };
}

async function testClassifier() {
    const config = readClassifierFields(true);
    const key = wire.classifier.key.value.trim() || storedKey(config.apiUrl);
    const sample = { id: 1, spoken: '今晚见。', before: '艾米说：', after: '' };
    const roster = [{ name: '艾米', aliases: [] }, { name: '路易', aliases: [] }];
    const assigned = await classifySpeakers(config, key, [sample], roster);
    if (assigned.get(1) !== '艾米') throw new Error('API 已响应，但没正确认出测试说话人。');
}

function drawRoles(roles) {
    wire.roles.replaceChildren();
    for (const role of roles) addRoleRow(role);
}

function addRoleRow(role = {}) {
    const row = element('div', { className: 'ndv-role-row' });
    const name = element('input', { className: 'text_pole', placeholder: '角色名', value: role.name ?? '', maxLength: 48 });
    const aliases = element('input', { className: 'text_pole', placeholder: '别名，逗号分隔', value: (role.aliases ?? []).join('，'), maxLength: 200 });
    const voice = element('input', { className: 'text_pole', placeholder: '选择或输入音色', value: role.voice ?? '', maxLength: 180 });
    const hint = element('input', { className: 'text_pole', placeholder: '角色特征（选填）', value: role.hint ?? '', maxLength: 120 });
    voice.setAttribute('list', 'ndv-voices');
    name.setAttribute('aria-label', '角色名');
    aliases.setAttribute('aria-label', '角色别名');
    voice.setAttribute('aria-label', '参考音色');
    hint.setAttribute('aria-label', '角色特征');
    const remove = element('button', { className: 'menu_button', textContent: '移除', type: 'button' });
    remove.addEventListener('click', () => row.remove());
    row.append(name, aliases, voice, hint, remove);
    wire.roles.append(row);
}

function readRoleRows() {
    const checked = new Set();
    const result = [];
    for (const row of wire.roles.children) {
        const [name, aliases, voice, hint] = [...row.querySelectorAll('input')].map(input => input.value.trim());
        if (!name && !voice && !aliases && !hint) continue;
        if (!name || !voice) throw new Error('每一行都需要角色名和音色。');
        const split = aliases.split(/[，,、]/).map(value => value.trim()).filter(Boolean);
        const unique = [...new Map(split.map(value => [normalizeName(value), value])).values()]
            .filter(value => normalizeName(value) !== normalizeName(name));
        for (const value of [name, ...unique]) {
            const key = normalizeName(value);
            if (checked.has(key)) throw new Error('角色名或别名重复：' + value);
            checked.add(key);
        }
        result.push({ name, aliases: unique, voice, ...(hint ? { hint } : {}) });
    }
    if (result.length > 40) throw new Error('单张卡片最多绑定 40 位角色。');
    return result;
}

function installPanel() {
    const mount = document.querySelector('#extensions_settings2, #extensions_settings');
    if (!mount) return;
    const panel = element('details', { id: PANEL, className: 'ndv-panel' });
    panel.innerHTML = [
        '<summary>母语对白配音</summary>',
        '<div class="ndv-controls">',
        '<label>TTS 地址 <input class="text_pole ndv-endpoint" type="url" spellcheck="false" autocomplete="off"></label>',
        '<fieldset class="ndv-classifier"><legend>副模型 · 识别说话人</legend>',
        '<label class="ndv-check"><input data-field="enabled" type="checkbox"> 启用副模型</label>',
        '<label>副模型 API 地址 <input class="text_pole" data-field="apiUrl" type="url" placeholder="https://openrouter.ai/api/v1" autocomplete="off" spellcheck="false"></label>',
        '<label>API 密钥 <input class="text_pole" data-field="key" type="password" autocomplete="new-password" spellcheck="false"></label>',
        '<label class="ndv-check"><input data-field="remember" type="checkbox"> 在此浏览器记住密钥</label>',
        '<label>模型名 <input class="text_pole" data-field="model" placeholder="google/gemini-2.5-flash-lite" autocomplete="off" spellcheck="false"></label>',
        '<label>附带前几条消息给副模型 <select class="text_pole" data-field="contextTurns">',
        '<option value="0">只看本条回复</option><option value="1">附带前 1 条</option>',
        '<option value="2">附带前 2 条</option><option value="3">附带前 3 条</option></select></label>',
        '<details class="ndv-advanced"><summary>请求参数</summary>',
        '<label>温度（留空用服务商默认值） <input class="text_pole" data-field="temperature" type="number" min="0" max="2" step="any"></label>',
        '<label>Token 参数名 <select class="text_pole" data-field="tokenField"><option>max_tokens</option><option>max_completion_tokens</option></select></label>',
        '<label>输出 Token 上限 <input class="text_pole" data-field="maxTokens" type="number" min="64" max="4096" step="1" required></label>',
        '<label>超时秒数 <input class="text_pole" data-field="timeout" type="number" min="3" max="120" step="1" required></label></details>',
        '<div class="ndv-actions"><button class="menu_button" type="button" data-action="save-api">保存副模型设置</button>',
        '<button class="menu_button" type="button" data-action="test-api">测试副模型</button>',
        '<button class="menu_button" type="button" data-action="forget-key">清除本机密钥</button></div>',
        '<small class="ndv-api-status" role="status"></small></fieldset>',
        '<div class="ndv-card"></div><div class="ndv-roles"></div><datalist id="ndv-voices"></datalist>',
        '<div class="ndv-actions">',
        '<button class="menu_button" type="button" data-action="add">添加角色</button>',
        '<button class="menu_button" type="button" data-action="voices">刷新音色</button>',
        '<button class="menu_button" type="button" data-action="save">保存配音设置</button></div>',
        '<small class="ndv-voice-status" role="status"></small></div>',
    ].join('');
    mount.append(panel);
    wire = {
        endpoint: panel.querySelector('.ndv-endpoint'),
        classifier: Object.fromEntries(
            [...panel.querySelectorAll('[data-field]')].map(field => [field.dataset.field, field])),
        apiStatus: panel.querySelector('.ndv-api-status'),
        card: panel.querySelector('.ndv-card'), roles: panel.querySelector('.ndv-roles'),
        voices: panel.querySelector('datalist'), status: panel.querySelector('.ndv-voice-status'),
    };
    refreshPanel();
    async function loadVoices() {
        const voices = await fetchVoices(wire.endpoint.value);
        wire.voices.replaceChildren(...voices.map(voice => new Option(voice, voice)));
        panel.querySelectorAll('.ndv-voice-choice').forEach(select => select.remove());
        for (const row of wire.roles.children) attachVoicePicker(row);
        wire.status.textContent = '已读取 ' + voices.length + ' 个参考音色。';
    }

    function attachVoicePicker(row) {
        if (!wire.voices.options.length || row.querySelector('select')) return;
        const input = row.querySelector('[aria-label="参考音色"]');
        const select = element('select', { className: 'text_pole ndv-voice-choice' });
        select.setAttribute('aria-label', '从音色库选择');
        select.add(new Option('从音色库选择', ''));
        for (const option of wire.voices.options) select.add(new Option(option.value, option.value));
        if ([...select.options].some(option => option.value === input.value)) select.value = input.value;
        select.addEventListener('change', () => { if (select.value) input.value = select.value; });
        select.addEventListener('focus', () => {
            select.value = [...select.options].some(option => option.value === input.value) ? input.value : '';
        });
        row.insertBefore(select, row.lastElementChild);
    }

    panel.addEventListener('toggle', () => {
        if (!panel.open) return;
        void loadVoices().catch(error => { wire.status.textContent = error.message; });
    });
    panel.addEventListener('click', async event => {
        const button = event.target.closest('button');
        const action = button?.dataset.action;
        try {
            if (action === 'save-api') {
                const next = readClassifierFields();
                const key = wire.classifier.key.value.trim() || storedKey(next.apiUrl);
                settings().classifier = next;
                delete settings().profileId;
                writeKey(next.apiUrl, key, wire.classifier.remember.checked);
                classifications.clear();
                context().saveSettingsDebounced();
                showClassifier();
                wire.apiStatus.textContent = next.enabled ? '已保存，副模型已启用。' : '已保存，副模型未启用。';
            } else if (action === 'test-api') {
                button.disabled = true;
                wire.apiStatus.textContent = '正在发送一条虚构对白测试…';
                try {
                    await testClassifier();
                    wire.apiStatus.textContent = '测试通过，副模型识别为「艾米」。';
                } finally {
                    button.disabled = false;
                }
            } else if (action === 'forget-key') {
                writeKey('', '', false);
                wire.classifier.key.value = '';
                wire.classifier.key.placeholder = '需要授权时填写';
                wire.classifier.remember.checked = false;
                classifications.clear();
                wire.apiStatus.textContent = '已清除此浏览器保存的密钥。';
            } else if (action === 'add') {
                addRoleRow();
                attachVoicePicker(wire.roles.lastElementChild);
                wire.roles.lastElementChild.querySelector('input').focus();
            } else if (action === 'voices') {
                await loadVoices();
            } else if (action === 'save') {
                const roles = readRoleRows();
                const preferences = settings();
                const oldEndpoint = preferences.endpoint;
                preferences.endpoint = wire.endpoint.value.trim();
                try { endpoint(); } catch (error) { preferences.endpoint = oldEndpoint; throw error; }
                preferences.roleBooks[cardKey(context())] = roles;
                classifications.clear();
                overrides.clear();
                context().saveSettingsDebounced();
                wire.status.textContent = '已保存。';
                scheduleRender();
            }
        } catch (error) {
            if (['save-api', 'test-api'].includes(action)) wire.apiStatus.textContent = error.message;
            else notice(error.message);
        }
    });
}

function dialogChoices(line, roles, message) {
    return new Promise(resolve => {
        const dialog = element('dialog', { className: 'ndv-speaker' });
        const form = element('form', { method: 'dialog' });
        const label = element('strong', { textContent: message });
        const excerpt = element('p', { textContent: line.spoken });
        const dropdown = element('select', { className: 'text_pole', required: true });
        dropdown.setAttribute('aria-label', '说话人');
        dropdown.add(new Option('选择说话人', ''));
        for (const role of roles) dropdown.add(new Option(role.name, role.name));
        const confirm = element('button', { className: 'menu_button', value: 'choose', textContent: '用此音色播放' });
        const cancel = element('button', { className: 'menu_button', type: 'button', textContent: '取消' });
        cancel.addEventListener('click', () => dialog.close());
        form.append(label, excerpt, dropdown, confirm, cancel);
        dialog.append(form);
        dialog.addEventListener('close', () => {
            resolve(dialog.returnValue === 'choose' ? roles.find(role => role.name === dropdown.value) : null);
            dialog.remove();
        }, { once: true });
        document.body.append(dialog);
        dialog.showModal();
    });
}

function memo(map, key, value, size) {
    map.set(key, value);
    if (map.size > size) map.delete(map.keys().next().value);
    return value;
}

function availableSpeaker(line, roles, id, forceManual) {
    const manual = overrides.get(id + ':' + line.id);
    if (!forceManual && manual) return roles.find(role => role.name === manual);
    return !forceManual ? localSpeaker(line, roles) : null;
}

async function speakerFor(line, lines, roles, id, entry, forceManual, signal) {
    const known = availableSpeaker(line, roles, id, forceManual);
    if (known) return known;

    let message = '这句是谁说的？';
    const config = classifierSettings();
    if (!forceManual && config.enabled && config.apiUrl && config.model) {
        const confirmed = lines.flatMap(other => {
            const role = availableSpeaker(other, roles, id, false);
            return role ? [{ id: other.id, name: role.name }] : [];
        });
        const identified = new Set(confirmed.map(anchor => anchor.id));
        const unresolved = lines.filter(other => !identified.has(other.id));
        const offset = Math.floor(unresolved.findIndex(other => other.id === line.id) / 12) * 12;
        const nearby = unresolved.slice(offset, offset + 12);
        const scene = speakerScene(entry.raw, lines, nearby, line);
        const batch = nearby.filter(other => scene.includes('[#' + other.id + '] '));
        const chat = context();
        const isCurrentStory = chat.chatId === entry.chatId && chat.chat?.[entry.messageId]?.mes === entry.raw;
        const cues = {
            scene,
            previous: isCurrentStory ? previousStory(chat.chat, entry.messageId, config.contextTurns) : [],
            confirmed: confirmed.filter(anchor => scene.includes('[#' + anchor.id + '] ')).slice(0, 36),
        };
        const key = JSON.stringify([id, config, roles, batch.map(other => other.id), cues]);
        try {
            let result = classifications.get(key);
            if (!result) {
                const resultMap = await classifySpeakers(config, storedKey(config.apiUrl), batch, roles, signal, cues);
                result = memo(classifications, key, resultMap, 32);
            }
            const suggestion = roles.find(role => role.name === result.get(line.id));
            if (suggestion) return suggestion;
            message = '副模型没认出说话人，请手动选择。';
        } catch (error) {
            if (signal.aborted) return null;
            message = error.message + ' 请选择这句台词的角色。';
        }
    }
    if (signal.aborted) return null;
    const role = await dialogChoices(line, roles, message);
    if (role && !signal.aborted) memo(overrides, id + ':' + line.id, role.name, 80);
    return role;
}

function audioUrl(key, data) {
    if (audioCache.size >= 36) {
        const oldest = audioCache.keys().next().value;
        URL.revokeObjectURL(audioCache.get(oldest));
        audioCache.delete(oldest);
    }
    const url = URL.createObjectURL(data);
    audioCache.set(key, url);
    return url;
}

async function playLine(button, line, lines, identity, entry, forceManual = false) {
    const roles = roleBook(entry.card);
    if (!roles.length) {
        notice('先在「扩展 → 母语对白配音」为当前角色卡添加角色和音色。');
        document.getElementById(PANEL)?.setAttribute('open', '');
        return;
    }
    if (currentAudio === button && !audio.paused && !forceManual) {
        audio.pause();
        return;
    }
    currentJob++;
    const job = currentJob;
    currentController?.abort();
    currentController = new AbortController();
    const { signal } = currentController;
    audio.pause();
    document.querySelector('.ndv-speaker[open]')?.close();
    button.classList.add('ndv-busy');
    button.setAttribute('aria-busy', 'true');
    try {
        const role = await speakerFor(line, lines, roles, identity, entry, forceManual, signal);
        if (!role || signal.aborted || job !== currentJob) return;
        const url = endpoint();
        const request = buildSpeech(line, role);
        const key = JSON.stringify([url.href, request]);
        let sound = audioCache.get(key);
        if (!sound) {
            const reply = await fetch(url, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(request), signal: AbortSignal.any([signal, AbortSignal.timeout(125000)]),
            });
            if (!reply.ok) {
                const error = await reply.json().catch(() => ({}));
                throw new Error(typeof error.detail === 'string' ? error.detail : 'TTS 调用失败（HTTP ' + reply.status + '）。');
            }
            sound = audioUrl(key, await reply.blob());
        }
        if (signal.aborted || job !== currentJob) return;
        currentAudio = button;
        button.title = role.name + ' · ' + role.voice + ' · ' + line.tone + ' · 右键可重选';
        if (audio.src !== sound) audio.src = sound;
        else audio.currentTime = 0;
        try {
            await audio.play();
        } catch (error) {
            if (error.name === 'NotAllowedError') notice('语音已经合成，请再点一次播放。');
            else if (!signal.aborted) throw error;
        }
    } catch (error) {
        if (!signal.aborted) notice(error.message || '语音请求失败。');
    } finally {
        button.classList.remove('ndv-busy');
        button.removeAttribute('aria-busy');
    }
}

function setPlaying(on) {
    currentAudio?.classList.toggle('ndv-playing', on);
    currentAudio?.setAttribute('aria-pressed', String(on));
}
audio.addEventListener('playing', () => setPlaying(true));
audio.addEventListener('pause', () => setPlaying(false));
audio.addEventListener('ended', () => setPlaying(false));

function flatten(body) {
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT, {
        acceptNode: node => node.parentElement.closest('.ndv-play,.ndv-tag,.ndv-extra,pre,code,.mes_reasoning')
            ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
    const nodes = [];
    let text = '';
    while (walker.nextNode()) {
        const node = walker.currentNode;
        nodes.push({ node, start: text.length, end: text.length + node.length });
        text += node.data;
    }
    return { nodes, text };
}

function displayNormalize(text) {
    return text.replace(/[“”＂"]/gu, '"').replace(/[’‘]/gu, "'");
}

function createPlay(line, lines, identity, entry) {
    const button = element('button', { type: 'button', className: 'ndv-play', title: '播放原声 · ' + line.tone });
    button.setAttribute('aria-label', '播放原声 · ' + line.tone + ' · ' + line.spoken.slice(0, 25));
    button.setAttribute('aria-pressed', 'false');
    button.addEventListener('click', () => { void playLine(button, line, lines, identity, entry); });
    button.addEventListener('contextmenu', event => {
        event.preventDefault();
        void playLine(button, line, lines, identity, entry, true);
    });
    return button;
}

function inject(body, raw, entry) {
    const roles = roleBook(entry.card);
    const names = roles.flatMap(role => [role.name, ...role.aliases]);
    const identity = JSON.stringify([entry.card, entry.chatId, entry.messageId, raw, names]);
    const known = rendered.get(body);
    if (known?.identity === identity && (!known.count || body.querySelectorAll('.ndv-play').length === known.count)) return;
    for (const control of body.querySelectorAll('.ndv-play,.ndv-extra')) control.remove();
    for (const tag of body.querySelectorAll('.ndv-tag')) tag.replaceWith(...tag.childNodes);

    const lines = parseDialogue(raw, names);
    rendered.set(body, { identity, count: lines.length });
    if (!lines.length) return;
    const { nodes, text } = flatten(body);
    const visible = displayNormalize(text);
    let cursor = 0;
    const matches = lines.map(line => {
        const quoted = displayNormalize(line.quote);
        const quotedAt = visible.indexOf(quoted, cursor);
        const spokenAt = quotedAt < 0 ? visible.indexOf(displayNormalize(line.spoken), cursor) : quotedAt;
        if (spokenAt < 0) return { line };
        let end = spokenAt + (quotedAt < 0 ? line.spoken.length : line.quote.length);
        if (line.translation) {
            const rest = text.slice(end, end + line.translation.length + 32);
            const next = rest.indexOf(line.translation);
            if (next >= 0 && !rest.slice(0, next).trim()) end += next + line.translation.length;
        }
        const tagAt = line.tag ? text.lastIndexOf(line.tag, spokenAt) : -1;
        const tagNode = tagAt >= cursor && spokenAt - tagAt < 85
            ? nodes.find(item => item.start <= tagAt && item.end >= tagAt + line.tag.length) : null;
        cursor = end;
        return { line, end, tagAt, tagNode };
    });
    const extra = element('div', { className: 'ndv-extra' });
    for (const match of matches.toReversed()) {
        const { line, end, tagAt, tagNode } = match;
        const button = createPlay(line, lines, identity, entry);
        const boundary = nodes.find(item => item.start < end && item.end >= end);
        if (!boundary) {
            button.textContent = line.spoken.slice(0, 18);
            extra.prepend(button);
            continue;
        }
        const range = document.createRange();
        range.setStart(boundary.node, end - boundary.start);
        range.collapse(true);
        range.insertNode(button);
        if (tagNode && tagNode.node.length >= tagAt - tagNode.start + line.tag.length) {
            const marker = document.createRange();
            marker.setStart(tagNode.node, tagAt - tagNode.start);
            marker.setEnd(tagNode.node, tagAt - tagNode.start + line.tag.length);
            const span = element('span', { className: 'ndv-tag', hidden: true });
            marker.surroundContents(span);
        }
    }
    if (extra.children.length) body.append(extra);
}

function renderMessages() {
    const ctx = context();
    const card = cardKey(ctx);
    for (const message of document.querySelectorAll('#chat .mes[mesid]')) {
        const id = Number(message.getAttribute('mesid'));
        const entry = ctx.chat?.[id];
        const body = message.querySelector('.mes_text');
        if (body && typeof entry?.mes === 'string' && !entry.is_user && !entry.is_system) {
            inject(body, entry.mes, { card, chatId: ctx.chatId, messageId: id, raw: entry.mes });
        }
    }
}

function scheduleRender() {
    if (renderPending) return;
    renderPending = true;
    requestAnimationFrame(() => {
        renderPending = false;
        renderMessages();
    });
}

function start() {
    installPanel();
    const { eventSource, eventTypes } = context();
    for (const name of ['CHARACTER_MESSAGE_RENDERED', 'MESSAGE_UPDATED', 'MESSAGE_EDITED', 'MESSAGE_SWIPED']) {
        if (eventTypes[name]) eventSource.on(eventTypes[name], scheduleRender);
    }
    eventSource.on(eventTypes.CHAT_CHANGED, () => {
        currentJob++;
        currentController?.abort();
        audio.pause();
        document.querySelector('.ndv-speaker[open]')?.close();
        refreshRolePanel();
        scheduleRender();
    });
    // Some custom cards replace their chat nodes after the initial render.
    const chat = document.querySelector('#chat');
    if (chat) new MutationObserver(scheduleRender).observe(chat, { childList: true, subtree: true });
    scheduleRender();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
else start();
