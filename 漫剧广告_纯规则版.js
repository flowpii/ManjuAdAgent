/*
 * 漫剧广告智能体（纯规则版）
 *
 * 运行环境：AutoX.js v6 6.5.5，Rhino 引擎，ES5 语法
 * 适用场景：红果漫剧 / 悟空浏览器竖屏漫剧，广告结束后固定出现
 *           「上滑继续观看短剧」，必须手动上滑才进下一集
 *
 * 工作原理：只读无障碍控件树文字 -> 命中固定文案 -> 上滑 -> 复查文案消失
 * 不截图、不 OCR、不联网、不调用任何模型接口，零费用
 *
 * 编码要求：本文件注释为中文，请务必以 UTF-8 保存。
 *           业务匹配串仍使用 \uXXXX 转义，避免手机编辑器存成 GBK 时
 *           中文双字节里的 0x5C（反斜杠）吃掉字符串引号导致解析失败。
 *
 * 停止方式：按音量上键
 */

// ============================== 配置区 ==============================
var CONFIG = {
    // 广告结束时固定出现的提示文案，等于「上滑继续观看短剧」
    // 用转义写法是为了不受文件编码影响；运行时引擎会自动解回中文
    READY_TEXT: "\u4e0a\u6ed1\u7ee7\u7eed\u89c2\u770b\u77ed\u5267",

    // 前台包名白名单，留空数组表示不限制
    // 建议在 AutoX.js 里执行 log(currentPackage()) 查到真实包名后填入，
    // 这样切到微信、桌面等应用时不会误触发滑动
    TARGET_PACKAGES: [],

    // 巡检间隔（毫秒）。无障碍树遍历是本地毫秒级操作，2 秒足够跟手
    POLL_PLAYING: 2000,

    // 命中并上滑之后的间隔
    POLL_AD: 1200,

    // 两次上滑的最小间隔，防止连续滑动跳集
    SWIPE_COOLDOWN: 1000*60*2,

    // 上滑后等待多久再复查文案是否消失
    VERIFY_DELAY: 900,

    // 文案连续不消失达到该次数时，尝试点一次右上角关闭叉（遮罩兜底）
    RETRY_LIMIT: 3,

    // 无障碍文字连续为空达到该次数时打一条警告日志
    EMPTY_TEXT_WARN: 10,

    // 日志文件路径与滚动大小上限
    LOG_PATH: "/sdcard/ManjuAdAgent/log.txt",
    MAX_LOG_KB: 512
};
// ==================================================================

// ============================== 全局状态 ==============================
var S = {
    running: true,
    lastSwipeAt: 0,
    retryCount: 0,
    emptyTextRounds: 0
};

var W = device.width || 1080;
var H = device.height || 1920;

// ============================== 工具函数 ==============================
// 同时输出到控制台和日志文件，日志超过上限自动滚动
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

// 包名白名单为空时放行；否则只在前台是目标应用时才动作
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

// Java CharSequence 与 JS 字符串统一转换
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

// 递归收集无障碍树里的可读文字
// children() 可能是 Java List 也可能是 JS 数组，用 get(i) 取到空值即停止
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

// 固定文案精确匹配，命中返回原文字，未命中返回 null
function matchExact(texts, phrase) {
    var i;
    for (i = 0; i < texts.length; i++) {
        if (texts[i].indexOf(phrase) >= 0) {
            return texts[i];
        }
    }
    return null;
}
// ==================================================================

// ============================== 动作 ==============================
// 从下方 72% 上滑到 28%，x 略偏右避开左下推广热区，不点屏幕中心以免唤起控制条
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

// 遮罩兜底：点一次右上角常见的关闭叉位置
function doTapClose() {
    var px = Math.round(W * 920 / 1000), py = Math.round(H * 130 / 1000);
    try {
        click(px, py);
        log("ACT", "tap overlay close (" + px + "," + py + ")");
    } catch (e) {
    }
}
// ==================================================================

// ============================== 主循环 ==============================
// 观察 -> 命中 -> 上滑 -> 复查，全程只依赖无障碍文字
function pureTextLoop() {
    while (S.running) {
        try {
            // 前台不是目标应用时直接休眠，不做任何动作
            if (!inTarget()) {
                sleep(CONFIG.POLL_PLAYING);
                continue;
            }

            var texts = collectTexts();
            if (texts.length === 0) {
                S.emptyTextRounds++;
                if (S.emptyTextRounds === CONFIG.EMPTY_TEXT_WARN) {
                    log("WARN", "accessibility text is empty, check accessibility service");
                }
                sleep(CONFIG.POLL_PLAYING);
                continue;
            }
            S.emptyTextRounds = 0;

            // 没出现固定文案，说明还在正片或广告倒计时中，继续等
            var hit = matchExact(texts, CONFIG.READY_TEXT);
            if (!hit) {
                sleep(CONFIG.POLL_PLAYING);
                continue;
            }
            log("OBS", "rule hit | " + hit);

            // 冷却期内不重复滑，稍等后再看
            if (now() - S.lastSwipeAt < CONFIG.SWIPE_COOLDOWN) {
                sleep(600);
                continue;
            }

            doSwipeUp();
            sleep(CONFIG.VERIFY_DELAY);

            // 文案消失即认为已进下一集；仍在则累计重试，必要时点掉遮罩
            var t2 = collectTexts();
            if (!matchExact(t2, CONFIG.READY_TEXT)) {
                S.retryCount = 0;
                log("OK", "phrase gone, next episode entered");
            } else {
                S.retryCount++;
                log("WARN", "phrase still present, retry " + S.retryCount);
                if (S.retryCount >= CONFIG.RETRY_LIMIT) {
                    log("WARN", "overlay suspected, tap close once");
                    doTapClose();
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
    log("INIT", "start | " + W + "x" + H + " | pkg=" + safePkg());
    auto.waitFor();

    // 音量上键停止脚本
    try {
        events.observeKey();
        events.onKeyDown("volume_up", function () {
            S.running = false;
            toastLog("stopped");
        });
    } catch (e) {
    }

    log("INIT", "pure text mode | poll " + CONFIG.POLL_PLAYING + "ms | text only");
    pureTextLoop();
    log("INIT", "exited");
}

main();
