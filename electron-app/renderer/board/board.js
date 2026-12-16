// The local whiteboard (#976). Polls the app's own server for the board and
// draws it the way the website's board does: markdown through marked, cleaned
// by DOMPurify with the website's settings, ```mermaid blocks as diagrams, and
// the bot's custom CSS (set_whiteboard_style) scoped to .whiteboard-content.
//
// Deliberately much smaller than the website's renderer: no history scrubber,
// no gaze, no animations. It is what the call sees through the share, and the
// share is the whole of v1.
/* global marked, DOMPurify */
(function () {
  'use strict';

  // Loaded only when a board has a diagram. Pinned by hash: jsDelivr serves the
  // npm file unmodified, so this is the hash of mermaid@11.12.3's own
  // dist/mermaid.min.js (vendor/README.md says how to bump it).
  var MERMAID_URL = 'https://cdn.jsdelivr.net/npm/mermaid@11.12.3/dist/mermaid.min.js';
  var MERMAID_SRI = 'sha384-jFhLSLFn4m565eRAS0CDMWubMqOtfZWWbE8kqgGdU+VHbJ3B2G/4X8u+0BM8MtdU';
  var POLL_MS = 700;

  var contentEl = document.getElementById('content');
  var scroller = document.getElementById('board');
  var shownVersion = -1;
  var shownCss = null;
  var mermaidLoad = null;
  var renderSeq = 0;

  function loadMermaid() {
    if (mermaidLoad) return mermaidLoad;
    mermaidLoad = new Promise(function (resolve) {
      var s = document.createElement('script');
      s.src = MERMAID_URL;
      s.integrity = MERMAID_SRI;
      s.crossOrigin = 'anonymous';
      s.onload = function () { resolve(window.mermaid || null); };
      s.onerror = function () { resolve(null); };
      document.head.appendChild(s);
    });
    return mermaidLoad;
  }

  // Light or dark diagrams to match the board's background, as the website does
  // (#321): Mermaid bakes its colours into the SVG, so custom CSS cannot reach them.
  function boardIsLight() {
    var c = getComputedStyle(contentEl).backgroundColor;
    if (!c || c === 'transparent' || /rgba?\(\s*0,\s*0,\s*0,\s*0\s*\)/.test(c)) c = getComputedStyle(document.body).backgroundColor;
    var n = (c || '').match(/[\d.]+/g);
    if (!n || n.length < 3) return false;
    return (0.2126 * n[0] + 0.7152 * n[1] + 0.0722 * n[2]) / 255 > 0.5;
  }

  function applyCss(css) {
    if (css === shownCss) return;
    shownCss = css;
    var el = document.getElementById('wb-custom-style');
    if (!css) { if (el) el.remove(); return; }
    if (!el) { el = document.createElement('style'); el.id = 'wb-custom-style'; document.head.appendChild(el); }
    el.textContent = '.whiteboard-content { ' + css + ' }';
  }

  function render(content) {
    var seq = ++renderSeq;
    var nearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 96;
    if (!content || !content.trim()) {
      contentEl.innerHTML = '<p class="empty">The whiteboard is empty.</p>';
      return;
    }
    var diagrams = [];
    var withPlaceholders = content.replace(/```mermaid\n([\s\S]*?)```/g, function (_m, code) {
      diagrams.push(code);
      return '<div class="mermaid-block" data-idx="' + (diagrams.length - 1) + '"></div>';
    });
    var html = DOMPurify.sanitize(marked.parse(withPlaceholders), {
      ADD_TAGS: ['div', 'iframe', 'video', 'source', 'style'],
      ADD_ATTR: ['data-idx', 'allowfullscreen', 'frameborder', 'controls', 'width', 'height'],
      ADD_DATA_URI_TAGS: ['img'],
    });
    contentEl.innerHTML = html;
    if (nearBottom) scroller.scrollTop = scroller.scrollHeight;
    if (!diagrams.length) return;

    // Until mermaid is here, and for good if it can't load (offline), show the
    // diagram's source rather than a hole.
    var blocks = contentEl.querySelectorAll('.mermaid-block');
    Array.prototype.forEach.call(blocks, function (b) {
      var pre = document.createElement('pre');
      pre.textContent = diagrams[Number(b.getAttribute('data-idx'))] || '';
      b.appendChild(pre);
    });
    loadMermaid().then(function (mermaid) {
      if (!mermaid || seq !== renderSeq) return;
      mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: boardIsLight() ? 'default' : 'dark', suppressErrorRendering: true });
      Array.prototype.forEach.call(blocks, function (b, i) {
        var code = diagrams[Number(b.getAttribute('data-idx'))] || '';
        mermaid.render('wb-mermaid-' + seq + '-' + i, code).then(function (out) {
          if (seq !== renderSeq) return;
          // As the website does: mermaid's default securityLevel ('strict')
          // already sanitizes labels, and a second DOMPurify pass strips the
          // foreignObject HTML its labels are drawn in.
          b.innerHTML = out.svg;
        }).catch(function () { /* keep the source showing */ });
      });
    });
  }

  function poll() {
    fetch('state?since=' + shownVersion, { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (s) {
        if (!s) return;
        applyCss(s.css || '');
        if (s.version !== shownVersion) {
          shownVersion = s.version;
          render(s.content || '');
        }
      })
      .catch(function () { /* the app is restarting; try again */ })
      .then(function () { setTimeout(poll, POLL_MS); });
  }
  poll();
})();
