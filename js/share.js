/* Share buttons for /waqf and /stats.
 *
 * Fills every element that has data-share-url with:
 *   - "Dela": the phone's own share sheet (Web Share API), only where the
 *     browser has one
 *   - WhatsApp, Facebook and X links, which work everywhere
 *   - copy link
 * The share text follows the site language: data-share-text-key names the
 * translation, data-share-text is the Swedish fallback.
 *
 *   <div class="share-row" data-share-url="https://alsalamcenter.se/waqf/"
 *        data-share-text-key="share.waqf-text" data-share-text="..."></div>
 */
(function () {
    "use strict";

    // Font Awesome 5 has no X logo, so it is drawn inline.
    var X_LOGO = '<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true" focusable="false">' +
        '<path fill="currentColor" d="M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.638 7.584H.474l8.6-9.83L0 1.154h7.594l5.243 6.932ZM17.61 20.644h2.039L6.486 3.24H4.298Z"/></svg>';

    var NETWORKS = [
        { cls: "share-wa", label: "WhatsApp", icon: '<i class="fab fa-whatsapp" aria-hidden="true"></i>',
            href: function (url, text) { return "https://wa.me/?text=" + encodeURIComponent(text + " " + url); } },
        { cls: "share-fb", label: "Facebook", icon: '<i class="fab fa-facebook-f" aria-hidden="true"></i>',
            href: function (url) { return "https://www.facebook.com/sharer/sharer.php?u=" + encodeURIComponent(url); } },
        { cls: "share-x", label: "X", icon: X_LOGO,
            href: function (url, text) { return "https://x.com/intent/post?text=" + encodeURIComponent(text) + "&url=" + encodeURIComponent(url); } }
    ];

    function t(key, fallback) {
        if (key && typeof window.getTranslation === "function") {
            var value = window.getTranslation(key, "");
            if (value) return value;
        }
        return fallback;
    }

    function el(tag, attrs, html) {
        var node = document.createElement(tag);
        Object.keys(attrs).forEach(function (k) { node.setAttribute(k, attrs[k]); });
        if (html) node.innerHTML = html;
        return node;
    }

    function copyText(text) {
        if (navigator.clipboard && window.isSecureContext) {
            return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return legacyCopy(text); });
        }
        return Promise.resolve(legacyCopy(text));
    }

    function legacyCopy(text) {
        var ta = el("textarea", { readonly: "", style: "position:fixed;top:0;opacity:0" });
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        var ok = false;
        try { ok = document.execCommand("copy"); } catch (e) { /* not supported */ }
        document.body.removeChild(ta);
        return ok;
    }

    function render(box) {
        var url = box.getAttribute("data-share-url");
        var text = t(box.getAttribute("data-share-text-key"), box.getAttribute("data-share-text") || "");
        box.innerHTML = "";

        if (navigator.share) {
            var nativeLabel = t("share.native", "Dela");
            var nativeBtn = el("button", { type: "button", "class": "share-btn share-native" },
                '<i class="fas fa-share-alt" aria-hidden="true"></i><span></span>');
            nativeBtn.querySelector("span").textContent = nativeLabel;
            nativeBtn.addEventListener("click", function () {
                navigator.share({ title: document.title, text: text, url: url }).catch(function () { /* closed */ });
            });
            box.appendChild(nativeBtn);
        }

        NETWORKS.forEach(function (n) {
            box.appendChild(el("a", {
                "class": "share-btn " + n.cls,
                href: n.href(url, text),
                target: "_blank",
                rel: "noopener",
                "aria-label": n.label,
                title: n.label
            }, n.icon));
        });

        var copyLabel = t("share.copy", "Kopiera länk");
        var copiedLabel = t("share.copied", "Länken är kopierad");
        var copyBtn = el("button", { type: "button", "class": "share-btn share-copy", "aria-label": copyLabel, title: copyLabel },
            '<i class="fas fa-link" aria-hidden="true"></i>');
        var status = el("span", { "class": "share-status", role: "status", "aria-live": "polite" });
        var timer = null;
        copyBtn.addEventListener("click", function () {
            copyText(url).then(function (ok) {
                if (!ok) return;
                copyBtn.classList.add("copied");
                copyBtn.innerHTML = '<i class="fas fa-check" aria-hidden="true"></i>';
                status.textContent = copiedLabel;
                clearTimeout(timer);
                timer = setTimeout(function () {
                    copyBtn.classList.remove("copied");
                    copyBtn.innerHTML = '<i class="fas fa-link" aria-hidden="true"></i>';
                    status.textContent = "";
                }, 2500);
            });
        });
        box.appendChild(copyBtn);
        box.appendChild(status);
    }

    function renderAll() {
        document.querySelectorAll("[data-share-url]").forEach(render);
    }

    window.addEventListener("languageChanged", renderAll);
    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", renderAll);
    } else {
        renderAll();
    }
})();
