import assert from 'node:assert/strict';
import { buildSpeech, classificationInput, localSpeaker, parseDialogue, parseSpeakers,
    previousStory, speakerScene } from './protocol.mjs';
import { CLASSIFIER_DEFAULTS, classifySpeakers, completionEndpoint } from './classifier.mjs';

const roles = [
    { name: '艾米', aliases: ['Amy'], voice: 'demo.wav' },
    { name: '良子', aliases: ['Ryoko'], voice: 'demo-cn.wav' },
];
const raw = [
    '她听见一阵涛声。',
    '<think>「这个不该念。」</think>',
    '艾米说：',
    '[语气:高兴] "Hello, wanderer!"『你好，漫游者！』',
    '[语气:温柔|JA]「了解。」『明白了。』',
    '[语气:平静]「今天我们回家吧。」',
    '[语气:低落] 今天就到这里吧。',
    '『只有译文。』',
    '“It was only a ripple.”『那只是一阵涟漪。』',
    '看着引语“这一段只是叙述”。',
    'Amy: 「晚上好。」',
    '~~~text',
    '[语气:高兴] 「这段是示例。」',
    '~~~',
].join('\n');
const lines = parseDialogue(raw, ['艾米', 'Amy', '良子']);
assert.deepEqual(lines.map(line => [line.spoken, line.lang, line.tone]), [
    ['Hello, wanderer!', 'EN', '高兴'], ['了解。', 'JA', '温柔'], ['今天我们回家吧。', 'ZH', '平静'],
    ['今天就到这里吧。', 'ZH', '低落'], ['It was only a ripple.', 'EN', '平静'], ['晚上好。', 'ZH', '平静'],
]);
assert.equal(localSpeaker(lines[0], roles), roles[0]);
assert.equal(localSpeaker(lines[1], roles), null);
assert.equal(localSpeaker(lines[5], roles), roles[0]);
assert.equal(parseDialogue('[语气:平静]「すごいね。」\n『真厉害。』')[0].lang, 'JA');
assert.equal(parseDialogue('[语气:平静]「すごいね。」\n『真厉害。』')[0].translation, '『真厉害。』');
assert.equal(parseDialogue('[语气:平静]「真的好多星星。」')[0].translation, '');
const candidateInput = classificationInput(lines.slice(1, 3), roles);
const assignments = parseSpeakers('{"speakers":{"2":"r1","3":"unknown","44":"r0"}}',
    lines.slice(1, 3), candidateInput.candidates);
assert.equal(assignments.get(2), '良子');
assert.equal(assignments.get(3), null);
assert(!assignments.has(44));
assert.deepEqual([buildSpeech(lines[1], roles[1]).input, buildSpeech(lines[1], roles[1]).voice], ['了解。', 'demo-cn.wav']);
assert.equal(buildSpeech(lines[2], roles[0]).lang, 'ZH');
const [whisper] = parseDialogue('[语气:温柔|JA|whisper]「声を落として。」『小声点。』');
assert.equal(whisper.lang, 'JA');
assert.equal(whisper.translation, '『小声点。』');
assert.equal(buildSpeech(whisper, roles[0]).fish_style, 'whisper');
assert.equal(buildSpeech(whisper, roles[0]).input, '声を落として。');
assert.equal(parseDialogue('[语气:平静|ZH|unknown]「坐下吧。」')[0].fishStyle, null);
const [relieved, restrained, unknownDelivery] = parseDialogue([
    '[语气:温柔|ZH|松口气]「你平安回来就好。」',
    '[语气:愤怒|压着火] "Close the door."『把门关上。』',
    '[语气:平静|虚构指令]「坐下吧。」',
].join('\n'));
assert.equal(relieved.translation, '');
assert.equal(buildSpeech(relieved, roles[0]).fish_delivery, '松口气');
assert.equal(buildSpeech(relieved, roles[0]).fish_style, 'gentle tone');
assert.equal(buildSpeech(relieved, roles[0]).input, '你平安回来就好。');
assert.equal(restrained.lang, 'EN');
assert.equal(restrained.translation, '『把门关上。』');
assert.equal(buildSpeech(restrained, roles[0]).fish_delivery, '压着火');
assert(!Object.hasOwn(buildSpeech(whisper, roles[0]), 'fish_delivery'));
assert(!Object.hasOwn(buildSpeech(unknownDelivery, roles[0]), 'fish_delivery'));
const legacyDubs = [
    '[语气:平静|EN]"Welcome back."『欢迎回来。』',
    '@VOICE-JA：おかえり。',
    '[语气:平静]「今天去散步吧。」',
    '@VOICE-JA: 今日は散歩に行こう。',
].join('\n');
const originals = parseDialogue(legacyDubs);
assert.deepEqual(originals.map(({ spoken, translation, lang }) => [spoken, translation, lang]), [
    ['Welcome back.', '『欢迎回来。』', 'EN'],
    ['今天去散步吧。', '', 'ZH'],
]);
assert(!speakerScene(legacyDubs, originals, originals).includes('@VOICE-JA'));

const novel = [
    '艾米说：', '「钥匙还在吗？」',
    '<think>这段思考不能发出去。</think>',
    '良子向艾米摊开手，把钥匙放在她掌心。', '',
    '门外的雨还在下。', '', '「一直在我这里。」',
    '『这一行是译文。』', '~~~text', '这一行在代码块里。', '~~~',
].join('\n');
const novelLines = parseDialogue(novel, ['艾米', '良子']);
assert.equal(novelLines.length, 2);
assert.equal(localSpeaker(novelLines[1], roles), null);
assert.equal(novelLines[1].before, '门外的雨还在下。');
const scene = speakerScene(novel, novelLines, [novelLines[1]]);
assert(scene.includes('良子向艾米摊开手'));
assert(scene.includes('[#2] 一直在我这里。'));
assert(!/这段思考|这一行是译文|这一行在代码块里/u.test(scene));
const history = [
    { mes: '应该留在最早一条里。', is_user: true },
    { mes: '内置系统消息。', is_system: true },
    { mes: '艾米把钥匙交给了良子。<think>隐藏分析</think>', is_user: false },
];
assert.deepEqual(previousStory(history, 3, 0), []);
const previous = previousStory(history, 3, 2);
assert.deepEqual(previous, [{ role: 'assistant', excerpt: '艾米把钥匙交给了良子。' }]);
const novelInput = classificationInput([novelLines[1]], roles, {
    scene, previous, confirmed: [{ id: 1, name: '艾米' }, { id: 7, name: '未绑定' }],
});
assert.deepEqual(novelInput.confirmed, { 1: 'r0' });
assert.deepEqual(novelInput.previous_turns, previous);
assert(!Object.hasOwn(novelInput.candidates[0], 'voice'));

const action = '艾米差点打翻水桶，而站在楼梯口的良子已经笑得扶住了栏杆：';
const afterAction = [action, '', '\\', '"Careful, captain!"『当心，船长！』'].join('\n');
const [actionLine] = parseDialogue(afterAction);
const actionScene = speakerScene(afterAction, [actionLine], [actionLine]);
const actionInput = classificationInput([actionLine], roles, { scene: actionScene });
assert.equal(actionInput.targets[0].previous, action);
assert(!Object.hasOwn(actionInput, 'previous_turns'));

const longScene = ['「远处的第一句。」', '很长的铺垫'.repeat(1100), '这里是中心线索。', '「中间一句。」',
    '很长的叙述'.repeat(1100), '「最后一句。」'].join('\n');
const longLines = parseDialogue(longScene);
const center = speakerScene(longScene, longLines, longLines, longLines[1]);
assert(center.length <= 6000 && center.includes('这里是中心线索。') && center.includes('[#2] 中间一句。'));

const apiUrl = completionEndpoint('https://provider.example/v1/');
assert.equal(apiUrl, 'https://provider.example/v1/chat/completions');
assert.equal(completionEndpoint(apiUrl), apiUrl);
assert.throws(() => completionEndpoint('https://provider.example/v1?key=example'));
assert.throws(() => completionEndpoint('http://provider.example/v1', true));

const originalFetch = globalThis.fetch;
try {
    globalThis.fetch = async (url, options) => {
        assert.equal(url.href, apiUrl);
        assert.equal(options.headers.Authorization, 'Bearer unit-test');
        assert.equal(options.credentials, 'omit');
        assert.equal(options.redirect, 'error');
        const body = JSON.parse(options.body);
        assert.equal(body.model, 'test/model');
        assert.equal(body.max_completion_tokens, 180);
        assert(!Object.hasOwn(body, 'temperature'));
        return Response.json({ choices: [{ message: { content: '{"speakers":{"2":"r1"}}' } }] });
    };
    const config = { ...CLASSIFIER_DEFAULTS, apiUrl, model: 'test/model', temperature: null,
        tokenField: 'max_completion_tokens', maxTokens: 180 };
    assert.equal((await classifySpeakers(config, 'unit-test', [lines[1]], roles)).get(2), '良子');
    await assert.rejects(() => classifySpeakers({ ...config, apiUrl: 'http://provider.example/chat/completions' },
        'unit-test', [lines[1]], roles), /HTTPS/);

    const deepSeek = { ...config, apiUrl: completionEndpoint('https://api.deepseek.com'), model: 'deepseek-flash' };
    globalThis.fetch = async (url, options) => {
        assert.equal(url.href, 'https://api.deepseek.com/chat/completions');
        const request = JSON.parse(options.body);
        assert.deepEqual(request.thinking, { type: 'disabled' });
        assert.deepEqual(request.response_format, { type: 'json_object' });
        assert.equal(request.max_tokens, 180);
        assert(!Object.hasOwn(request, 'max_completion_tokens'));
        assert.deepEqual(JSON.parse(request.messages[1].content), actionInput);
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"speakers":{"1":"r1"}}' } }] });
    };
    assert.equal((await classifySpeakers(deepSeek, 'unit-test', [actionLine], roles, undefined,
        { scene: actionScene })).get(1), '良子');
    globalThis.fetch = async () => Response.json({ choices: [{ finish_reason: 'length', message: { content: '' } }] });
    await assert.rejects(() => classifySpeakers(deepSeek, 'unit-test', [actionLine], roles), /输出上限截断/);
} finally {
    globalThis.fetch = originalFetch;
}
console.log('Dialogue parsing, novel context, TTS routing, and direct classifier API tests passed.');
