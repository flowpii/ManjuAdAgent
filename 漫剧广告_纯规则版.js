/*
 * ManjuAdAgent.js
 * AutoX.js (Rhino engine), ES5 only, ASCII comments only.
 * Observe -> Decide -> Act -> Verify.
 * Fast path: accessibility text / optional local OCR.
 * Slow path: multimodal LLM visual verdict (strict JSON).
 * Countdown is hosted locally; no LLM calls while waiting.
 * Volume-up key stops the script.
 */

// ============================== CONFIG ==============================
var CONFIG = {
    // Fixed-rule mode: NO screenshot, NO OCR, NO LLM, NO network.
    // The phrase appears when ad ends and stays until you swipe.
    PURE_TEXT_MODE: true,
    READY_TEXT:     "\u4e0a\u6ed1\u7ee7\u7eed\u89c2\u770b\u77ed\u5267",

    // Only used when PURE_TEXT_MODE is false.
    LLM_URL:    "https://api.deepseek.com/chat/completions",
    LLM_KEY:    "sk-xxxxxxxxxxxxxxxxxxxxxxxx",
    LLM_MODEL:  "deepseek-flash",
    LLM_TIMEOUT_MS: 12000,

    // Empty = no restriction. Fill real package names to avoid swiping other apps.
    TARGET_PACKAGES: [],

    // Timing (ms)
    POLL_PLAYING:     2000,
    POLL_AD:          1200,
    EMPTY_TEXT_WARN:  10,
    COUNTDOWN_BUFFER: 1200,
    SWIPE_COOLDOWN:   2500,
    RETRY_LIMIT:      3,

    // Cost control
    MAX_LLM_PER_HOUR: 60,
    JPEG_QUALITY:     45,
    CLIP_TOP:         0,
    CLIP_BOTTOM:      0,

    // Behavior
    ENABLE_OCR:       false,
    ENABLE_LLM:       false,
    LOG_PATH:         "/sdcard/ManjuAdAgent/log.txt",
    MAX_LOG_KB:       512
};
// ==================================================================

var KW = {
    COUNTDOWN: [
        /(\d+)\s*[sS\u79d2]\s*\u540e\u53ef/, /(\d+)\s*[sS\u79d2]\s*\u540e\s*(\u53ef|\u7ee7\u7eed|\u89e3\u9501)/,
        /\u540e\u53ef\u7ee7\u7eed\u4e0a\u6ed1/, /\u770b\u5b8c.*(\u89e3\u9501|\u7ee7\u7eed|\u4e0b\u4e00\u96c6)/, /\u5269\u4f59\s*(\d+)\s*[sS\u79d2]/,
        /(\d+)\s*[sS\u79d2]\s*\u540e\u53ef\u83b7\u5f97/, /\u5e7f\u544a.*(\d+)\s*[sS\u79d2]/
    ],
    READY: [
        /\u4e0a\u6ed1\u7ee7\u7eed\u89c2\u770b\u77ed\u5267/,
        /\u4e0a\u6ed1(\u89c2\u770b|\u8fdb\u5165|\u7ee7\u7eed|\u770b)?(\u4e0b\u4e00\u96c6|\u77ed\u5267)/, /\u7ee7\u7eed\u4e0a\u6ed1/, /\u4e0a\u6ed1\u8fdb\u4e0b\u4e00\u96c6/,
        /\u5df2\u89e3\u9501/, /\u53ef\u7ee7\u7eed\u89c2\u770b/, /\u770b\u5b8c\u4e86/, /\u5e7f\u544a\u5df2\u7ed3\u675f/, /\u70b9\u51fb.*\u7ee7\u7eed\u89c2\u770b/
    ],
    AD: [
        /\u514d\u5e7f\u544a/, /\u4e86\u89e3\u8be6\u60c5/, /\u7acb\u5373\u4e0b\u8f7d/, /\u6253\u5f00\u5e94\u7528/, /\u67e5\u770b\u8be6\u60c5/, /\u5e7f\u544a/,
        /\u9886\u53d6\u5956\u52b1/, /\u53bb\u901b\u901b/, /\u8df3\u8f6c/, /\u62fc\u591a\u591a|\u6dd8\u5b9d|\u4eac\u4e1c|\u6296\u97f3\u5546\u57ce/
    ],
    CLOSE: [/\u8df3\u8fc7\u5e7f\u544a/, /\u5173\u95ed\u5e7f\u544a/, /\u8df3\u8fc7/, /\u5173\u95ed/, /\u00d7/, /\u2715/]
};

var S = {
    running: true,
    scene: "unknown",
    lastSwipeAt: 0,
    retryCount: 0,
    llmCalls: [],
    adDurations: [],
    lastScreenSignature: "",
    emptyTextRounds: 0,
    lastCountdownSec: -1,
    staleCountdown: 0,
    screenshotReady: false
};

var W = device.width || 1080;
var H = device.height || 1920;

// ============================== UTIL ==============================
function log(tag, msg) {
    var line = "[" + new Date().toLocaleTimeString() + "][" + tag + "] " + msg;
    console.log(line);
    try {
        var p = CONFIG.LOG_PATH;
        files.ensureDir(p.substring(0, p.lastIndexOf("/")));
        try {
            if (files.exists(p) && files.getSize(p) > CONFIG.MAX_LOG_KB * 1024) {
                files.write(p, "--- log rotated ---\n");
            }
        } catch (e2) {
        }
        files.append(p, line + "\n");
    } catch (e) {
    }
}

function now() {
    return new Date().getTime();
}

function safePkg() {
    try {
        return currentPackage() || "";
    } catch (e) {
        return "";
    }
}

function inTarget() {
    if (!CONFIG.TARGET_PACKAGES || CONFIG.TARGET_PACKAGES.length === 0) {
        return true;
    }
    var p = safePkg(), i;
    for (i = 0; i < CONFIG.TARGET_PACKAGES.length; i++) {
        if (p.indexOf(CONFIG.TARGET_PACKAGES[i]) >= 0) {
            return true;
        }
    }
    return false;
}

function jsStr(v) {
    if (v === null || v === undefined) {
        return "";
    }
    try {
        return String(v);
    } catch (e) {
        return "";
    }
}

// Walk the accessibility tree. Java List and JS Array are both handled
// by calling get(i) and stopping on null / exception.
function collectTexts() {
    var out = [];
    function walk(node, depth) {
        if (!node || depth > 25 || out.length > 220) {
            return;
        }
        try {
            var t = jsStr(node.text());
            if (t.length > 0 && t.length < 120) {
                out.push(t);
            }
            var d = jsStr(node.desc());
            if (d.length > 0 && d.length < 120) {
                out.push(d);
            }
            var ch = node.children();
            if (!ch) {
                return;
            }
            var i;
            for (i = 0; ; i++) {
                var c;
                try {
                    c = (typeof ch.get === "function") ? ch.get(i) : ch[i];
                } catch (ee) {
                    break;
                }
                if (c === null || c === undefined) {
                    break;
                }
                walk(c, depth + 1);
            }
        } catch (e) {
        }
    }
    try {
        var root = auto.rootInActiveWindow || auto.root;
        walk(root, 0);
    } catch (e) {
    }
    return out;
}

function matchAny(texts, patterns) {
    var i, j;
    for (i = 0; i < texts.length; i++) {
        for (j = 0; j < patterns.length; j++) {
            var m = patterns[j].exec(texts[i]);
            if (m) {
                return { text: texts[i], match: m };
            }
        }
    }
    return null;
}

// Exact fixed-phrase match. Returns the matched text or null.
function matchExact(texts, phrase) {
    var i;
    for (i = 0; i < texts.length; i++) {
        if (texts[i].indexOf(phrase) >= 0) {
            return texts[i];
        }
    }
    return null;
}

function extractSeconds(texts) {
    var i, j;
    for (i = 0; i < texts.length; i++) {
        for (j = 0; j < KW.COUNTDOWN.length; j++) {
            var m = KW.COUNTDOWN[j].exec(texts[i]);
            if (m && m[1]) {
                var sec = parseInt(m[1], 10);
                if (sec > 0 && sec <= 180) {
                    return { sec: sec, text: texts[i] };
                }
            }
        }
    }
    return null;
}
// ==================================================================

// ============================== SCREENSHOT ==============================
function ensureScreenshot() {
    if (S.screenshotReady) {
        return true;
    }
    try {
        if (typeof auto.takeScreenshot === "function") {
            return true;
        }
    } catch (e) {
    }
    try {
        if (!requestScreenCapture(false)) {
            log("ERR", "screenshot permission denied");
            return false;
        }
        S.screenshotReady = true;
        return true;
    } catch (e) {
        log("ERR", "screenshot init failed: " + e);
        return false;
    }
}

function grabImage() {
    var img = null;
    try {
        if (typeof auto.takeScreenshot === "function") {
            img = auto.takeScreenshot();
        }
    } catch (e) {
    }
    if (!img) {
        try {
            img = images.captureScreen();
        } catch (e) {
        }
    }
    if (!img) {
        return null;
    }
    try {
        var t = CONFIG.CLIP_TOP, b = CONFIG.CLIP_BOTTOM;
        if (t + b > 0 && H - t - b > 200) {
            var c = images.clip(img, 0, t, W, H - t - b);
            if (c) {
                img = c;
            }
        }
    } catch (e) {
    }
    return img;
}

function imageToDataUrl(img) {
    try {
        return "data:image/jpeg;base64," + images.toBase64(img, "jpg", CONFIG.JPEG_QUALITY);
    } catch (e) {
        return null;
    }
}

// Lightweight frame fingerprint from OCR text (optional).
function screenSignature(img) {
    try {
        if (!CONFIG.ENABLE_OCR || typeof paddle === "undefined") {
            return "";
        }
        var rs = paddle.ocr(img);
        var s = "", i;
        for (i = 0; i < rs.length; i++) {
            if (i >= 12) {
                break;
            }
            var one = rs[i];
            var t = (typeof one.text === "function") ? one.text() : one.text;
            s += jsStr(t) + "|";
        }
        return s;
    } catch (e) {
        return "";
    }
}

function ocrTexts(img) {
    try {
        if (!CONFIG.ENABLE_OCR || typeof paddle === "undefined") {
            return [];
        }
        var rs = paddle.ocr(img), a = [], i;
        for (i = 0; i < rs.length; i++) {
            var one = rs[i];
            var t = (typeof one.text === "function") ? one.text() : one.text;
            var str = jsStr(t);
            if (str) {
                a.push(str);
            }
        }
        return a;
    } catch (e) {
        return [];
    }
}
// ==================================================================

// ============================== LLM ==============================
var PROMPT = [
    "\u4f60\u662f\u5b89\u5353\u624b\u673a\u6f2b\u5267\u64ad\u653e\u9875\u7684\u89c6\u89c9\u72b6\u6001\u5224\u522b\u5668\u3002\u53ea\u8f93\u51fa\u4e00\u4e2a JSON \u5bf9\u8c61\uff0c\u4e0d\u8981\u4efb\u4f55\u89e3\u91ca\u6587\u5b57\u6216\u4ee3\u7801\u5757\u56f4\u680f\u3002",
    "",
    "\u753b\u9762\u53ef\u80fd\u662f\uff1aA \u6b63\u7247\u64ad\u653e\uff1bB \u5168\u5c4f\u5e7f\u544a\u4e14\u5e26\u5012\u8ba1\u65f6\uff1bC \u5e7f\u544a\u5df2\u64ad\u5b8c\u3001\u505c\u5728\u7ed3\u5c3e\u5e27\u5e76\u63d0\u793a\u4e0a\u6ed1/\u7ee7\u7eed\u89c2\u770b\uff1bD \u5e7f\u544a\u7ed3\u675f\u4f46\u76d6\u7740\u4e00\u5c42\u300c\u5173\u95ed/\u8df3\u8fc7\u300d\u5c0f\u53c9\u6216\u8499\u5c42\uff1bE \u5176\u4ed6\u3002",
    "",
    "\u4e25\u683c\u8fd4\u56de\u4ee5\u4e0b\u5b57\u6bb5\uff1a",
    "{\"scene\":\"playing|ad_countdown|ad_ready|ad_overlay|unknown\",",
    "\"remaining_sec\":\u6570\u5b57\u6216null,",
    "\"action\":\"wait|swipe_up|tap_close|none\",",
    "\"tap_xy\":[x,y]\u6216null,",
    "\"confidence\":0\u52301,\"reason\":\"20\u5b57\u5185\u4e2d\u6587\u8bf4\u660e\"}",
    "",
    "\u89c4\u5219\uff1a",
    "1. tap_xy \u662f\u5f52\u4e00\u5316\u5230 0-1000 \u7684\u6574\u6570\u5750\u6807\uff0c\u4ec5\u5728 action=tap_close \u65f6\u7ed9\u51fa\u5173\u95ed\u6309\u94ae\u4e2d\u5fc3\u3002",
    "2. \u770b\u5230\u660e\u786e\u5012\u8ba1\u65f6\u6570\u5b57\u65f6 remaining_sec \u5fc5\u987b\u586b\u8be5\u6570\u5b57\uff0cscene=ad_countdown\uff0caction=wait\u3002",
    "3. \u770b\u5230\u300c\u4e0a\u6ed1\u89c2\u770b\u4e0b\u4e00\u96c6\u300d\u300c\u7ee7\u7eed\u4e0a\u6ed1\u300d\u300c\u5df2\u89e3\u9501\u300d\u7b49\u63d0\u793a\u65f6 scene=ad_ready\uff0caction=swipe_up\u3002",
    "4. \u6709\u906e\u7f69\u5c0f\u53c9\u6321\u4f4f\u6ed1\u52a8\u65f6 scene=ad_overlay\uff0caction=tap_close\u3002",
    "5. \u62ff\u4e0d\u51c6\u5c31 scene=unknown\u3001action=none\u3001confidence \u4f4e\u4e8e 0.5\uff0c\u7edd\u4e0d\u731c\u5e7f\u544a\u3002",
    "6. \u4e0d\u8981\u628a\u6f2b\u5267\u6b63\u7247\u91cc\u7684\u5b57\u5e55\u3001\u5f39\u5e55\u3001\u5267\u540d\u5f53\u6210\u5e7f\u544a\u6587\u6848\u3002"
].join("\n");

function llmAllowed() {
    if (!CONFIG.ENABLE_LLM) {
        return false;
    }
    var cutoff = now() - 3600000, kept = [], i;
    for (i = 0; i < S.llmCalls.length; i++) {
        if (S.llmCalls[i] > cutoff) {
            kept.push(S.llmCalls[i]);
        }
    }
    S.llmCalls = kept;
    return kept.length < CONFIG.MAX_LLM_PER_HOUR;
}

function stripJson(s) {
    if (!s) {
        return null;
    }
    var a = s.indexOf("{"), b = s.lastIndexOf("}");
    if (a < 0 || b <= a) {
        return null;
    }
    try {
        return JSON.parse(s.substring(a, b + 1));
    } catch (e) {
        return null;
    }
}

function llmDecide(img) {
    if (!llmAllowed()) {
        return null;
    }
    var dataUrl = imageToDataUrl(img);
    if (!dataUrl) {
        return null;
    }
    var body = {
        model: CONFIG.LLM_MODEL,
        temperature: 0,
        max_tokens: 220,
        messages: [{
            role: "user",
            content: [
                { type: "text", text: PROMPT },
                { type: "image_url", image_url: { url: dataUrl } }
            ]
        }]
    };
    try {
        S.llmCalls.push(now());
        var res = null;
        var opt = { headers: { "Authorization": "Bearer " + CONFIG.LLM_KEY } };
        try {
            res = http.postJson(CONFIG.LLM_URL, body, opt);
        } catch (e1) {
            res = http.post(CONFIG.LLM_URL, JSON.stringify(body), {
                headers: {
                    "Content-Type": "application/json",
                    "Authorization": "Bearer " + CONFIG.LLM_KEY
                }
            });
        }
        if (!res || res.statusCode < 200 || res.statusCode >= 300) {
            log("LLM", "HTTP " + (res ? res.statusCode : "null"));
            return null;
        }
        var raw = res.body.string();
        var j = stripJson(JSON.parse(raw).choices[0].message.content);
        if (!j || !j.scene) {
            return null;
        }
        var allowed = ["playing", "ad_countdown", "ad_ready", "ad_overlay", "unknown"];
        if (allowed.indexOf(j.scene) < 0) {
            j.scene = "unknown";
        }
        j.remaining_sec = (typeof j.remaining_sec === "number" && j.remaining_sec >= 0) ? Math.min(j.remaining_sec, 180) : null;
        j.confidence = typeof j.confidence === "number" ? j.confidence : 0.5;
        log("LLM", j.scene + " remain=" + j.remaining_sec + " act=" + j.action + " conf=" + j.confidence);
        return j;
    } catch (e) {
        log("LLM", "call failed: " + e);
        return null;
    }
}
// ==================================================================

// ============================== OBSERVE ==============================
function observeFast(img) {
    var texts = collectTexts();
    if (texts.length === 0) {
        texts = ocrTexts(img);
    }

    var fixed = matchExact(texts, CONFIG.READY_TEXT);
    if (fixed) {
        return { scene: "ad_ready", remaining_sec: null, confidence: 1, source: "rule", evidence: fixed, exact: true };
    }

    var secInfo = extractSeconds(texts);
    if (secInfo) {
        return { scene: "ad_countdown", remaining_sec: secInfo.sec, confidence: 0.92, source: "text", evidence: secInfo.text };
    }
    var close = matchAny(texts, KW.CLOSE);
    var ready = matchAny(texts, KW.READY);
    if (ready && close) {
        return { scene: "ad_overlay", remaining_sec: null, confidence: 0.75, source: "text", evidence: ready.text };
    }
    if (ready) {
        return { scene: "ad_ready", remaining_sec: null, confidence: 0.9, source: "text", evidence: ready.text };
    }
    var cdWord = matchAny(texts, KW.COUNTDOWN);
    if (cdWord) {
        return { scene: "ad_countdown", remaining_sec: null, confidence: 0.7, source: "text", evidence: cdWord.text };
    }
    var ad = matchAny(texts, KW.AD);
    if (ad) {
        return { scene: "unknown", remaining_sec: null, confidence: 0.45, source: "text", evidence: ad.text };
    }
    return { scene: "playing", remaining_sec: null, confidence: 0.7, source: "text", evidence: "" };
}

function observe(img) {
    var f = observeFast(img);
    if (f.confidence >= 0.7 && f.scene !== "unknown") {
        return f;
    }
    var j = llmDecide(img);
    if (j && j.confidence >= 0.55) {
        return {
            scene: j.scene,
            remaining_sec: j.remaining_sec,
            confidence: j.confidence,
            source: "llm",
            action: j.action,
            tap_xy: j.tap_xy,
            reason: j.reason
        };
    }
    return f;
}
// ==================================================================

// ============================== ACTION ==============================
function doSwipeUp() {
    if (now() - S.lastSwipeAt < CONFIG.SWIPE_COOLDOWN) {
        return false;
    }
    if (!inTarget()) {
        log("GUARD", "foreground app is not target, skip swipe");
        return false;
    }
    var x = Math.round(W * 0.62);
    var y1 = Math.round(H * 0.72);
    var y2 = Math.round(H * 0.28);
    var ok = false;
    try {
        ok = swipe(x, y1, x, y2, 320);
    } catch (e) {
    }
    if (!ok) {
        try {
            scrollUp();
            ok = true;
        } catch (e) {
        }
    }
    S.lastSwipeAt = now();
    log("ACT", "swipe up (" + x + "," + y1 + ")->(" + x + "," + y2 + ") ok=" + ok);
    return ok;
}

function doTapClose(xy) {
    if (!xy || xy.length < 2) {
        xy = [920, 130];
    }
    var px = Math.round(W * xy[0] / 1000), py = Math.round(H * xy[1] / 1000);
    try {
        click(px, py);
        log("ACT", "tap overlay close (" + px + "," + py + ")");
    } catch (e) {
    }
}

function verifyAfterSwipe(img) {
    sleep(900);
    var img2 = grabImage();
    if (img2) {
        var sig = screenSignature(img2);
        if (sig && S.lastScreenSignature && sig !== S.lastScreenSignature) {
            S.lastScreenSignature = sig;
            return true;
        }
        S.lastScreenSignature = sig || S.lastScreenSignature;
    }
    var t = collectTexts();
    if (t.length === 0 && img2) {
        t = ocrTexts(img2);
    }
    var ready = matchAny(t, KW.READY);
    var cd = matchAny(t, KW.COUNTDOWN);
    if (!ready && !cd) {
        return true;
    }
    return false;
}
// ==================================================================

// ============================== STATE MACHINE ==============================
function handle(o, img) {
    var scene = o.scene;
    S.scene = scene;

    if (scene === "playing" || scene === "unknown") {
        S.retryCount = 0;
        S.staleCountdown = 0;
        return CONFIG.POLL_PLAYING;
    }

    if (scene === "ad_countdown") {
        S.retryCount = 0;
        if (o.remaining_sec !== null && o.remaining_sec !== undefined) {
            S.staleCountdown = (o.remaining_sec === S.lastCountdownSec) ? S.staleCountdown + 1 : 0;
            S.lastCountdownSec = o.remaining_sec;
            if (S.staleCountdown >= 2) {
                log("WARN", "countdown digits not refreshing, short poll + LLM review");
                var jc = llmDecide(grabImage() || img);
                if (jc && jc.scene === "ad_ready") {
                    return 0;
                }
                S.staleCountdown = 0;
                S.lastCountdownSec = -1;
                return CONFIG.POLL_AD;
            }
            S.adDurations.push(o.remaining_sec);
            if (S.adDurations.length > 20) {
                S.adDurations.shift();
            }
            var waitMs = o.remaining_sec * 1000 + CONFIG.COUNTDOWN_BUFFER;
            log("WAIT", "local countdown " + o.remaining_sec + "s (" + o.source + "), no LLM during wait");
            sleep(Math.min(waitMs, 185000));
            return 0;
        }
        return CONFIG.POLL_AD;
    }
    S.staleCountdown = 0;
    S.lastCountdownSec = -1;

    if (scene === "ad_overlay") {
        doTapClose(o.tap_xy);
        return 600;
    }

    if (scene === "ad_ready" || (o.action === "swipe_up" && o.confidence >= 0.7)) {
        if (S.retryCount >= CONFIG.RETRY_LIMIT) {
            log("WARN", "swipe has no effect, force LLM review");
            var j = llmDecide(grabImage() || img);
            S.retryCount = 0;
            if (j && j.action === "tap_close") {
                doTapClose(j.tap_xy);
                return 600;
            }
            if (j && j.scene === "playing") {
                return CONFIG.POLL_PLAYING;
            }
            return CONFIG.POLL_AD;
        }
        S.lastScreenSignature = screenSignature(img);
        doSwipeUp();
        var ok = verifyAfterSwipe(img);
        if (ok) {
            S.retryCount = 0;
            log("OK", "next episode entered");
            return CONFIG.POLL_PLAYING;
        }
        S.retryCount++;
        log("WARN", "frame unchanged after swipe, retry " + S.retryCount);
        return CONFIG.POLL_AD;
    }

    return CONFIG.POLL_AD;
}
// ==================================================================

// ============================== MAIN ==============================
function pureTextLoop() {
    while (S.running) {
        try {
            if (!inTarget()) {
                sleep(CONFIG.POLL_PLAYING);
                continue;
            }
            var texts = collectTexts();
            if (texts.length === 0) {
                S.emptyTextRounds++;
                if (S.emptyTextRounds === CONFIG.EMPTY_TEXT_WARN) {
                    log("WARN", "accessibility text is empty (self-drawn UI?). Check accessibility service");
                }
                sleep(CONFIG.POLL_PLAYING);
                continue;
            }
            S.emptyTextRounds = 0;

            var hit = matchExact(texts, CONFIG.READY_TEXT);
            if (!hit) {
                sleep(CONFIG.POLL_PLAYING);
                continue;
            }
            log("OBS", "rule hit | " + hit);
            if (now() - S.lastSwipeAt < CONFIG.SWIPE_COOLDOWN) {
                sleep(600);
                continue;
            }
            doSwipeUp();
            sleep(900);
            var t2 = collectTexts();
            if (!matchExact(t2, CONFIG.READY_TEXT)) {
                S.retryCount = 0;
                log("OK", "phrase gone, next episode entered");
            } else {
                S.retryCount++;
                log("WARN", "phrase still present, retry " + S.retryCount);
                if (S.retryCount >= CONFIG.RETRY_LIMIT) {
                    log("WARN", "overlay suspected, tap close once");
                    doTapClose(null);
                    S.retryCount = 0;
                }
            }
            sleep(CONFIG.POLL_AD);
        } catch (e) {
            log("ERR", "pure text loop: " + e);
            sleep(2000);
        }
    }
}

function main() {
    log("INIT", "ManjuAdAgent start | " + W + "x" + H + " | pkg=" + safePkg());
    auto.waitFor();

    try {
        events.observeKey();
        events.onKeyDown("volume_up", function () {
            S.running = false;
            toastLog("ManjuAdAgent stopped");
        });
    } catch (e) {
    }

    if (CONFIG.PURE_TEXT_MODE) {
        log("INIT", "PURE TEXT MODE | poll " + CONFIG.POLL_PLAYING + "ms | no screenshot / no LLM");
        pureTextLoop();
        log("INIT", "exited");
        return;
    }

    if (!ensureScreenshot()) {
        toast("screenshot permission failed");
        return;
    }
    if (CONFIG.ENABLE_LLM && CONFIG.LLM_KEY.indexOf("xxxx") >= 0) {
        toastLog("Set LLM_KEY / LLM_MODEL in CONFIG first");
    }

    var loop = 0;
    while (S.running) {
        try {
            if (!inTarget()) {
                sleep(CONFIG.POLL_PLAYING);
                continue;
            }
            var img = grabImage();
            if (!img) {
                log("WARN", "empty screenshot, retry");
                sleep(1000);
                continue;
            }
            var o = observe(img);
            log("OBS", o.scene + " remain=" + o.remaining_sec + " conf=" + o.confidence +
                " src=" + o.source + (o.evidence ? " | " + o.evidence : ""));
            var delay = handle(o, img);
            if (delay > 0) {
                sleep(delay);
            }
            loop++;
            if (loop % 50 === 0) {
                var avg = 0, k;
                for (k = 0; k < S.adDurations.length; k++) {
                    avg += S.adDurations[k];
                }
                avg = S.adDurations.length ? Math.round(avg / S.adDurations.length) : 0;
                log("STAT", "loop " + loop + " | avg ad " + avg + "s | LLM this hour " + S.llmCalls.length);
            }
        } catch (e) {
            log("ERR", "main loop: " + e);
            sleep(2000);
        }
    }
    log("INIT", "exited");
}

main();
