/*!
 * Diamond Metrics site runtime (dm.js)
 * Renders each page's template from <template id="dm-tpl"> with the page logic in
 * <script type="text/x-dm-logic">, and keeps it in sync when state changes
 * (menus, tabs, FAQs, flip card, filters, forms). No dependencies.
 */
(function () {
  'use strict';

  var HOLE = /\{\{([^}]*)\}\}/g;
  var ONLY_HOLE = /^\s*\{\{([^}]*)\}\}\s*$/;
  var uid = 0;

  function lookup(scope, path) {
    path = path.trim();
    if (path === 'true') return true;
    if (path === 'false') return false;
    if (path === 'null') return null;
    if (/^-?\d+(\.\d+)?$/.test(path)) return Number(path);
    var parts = path.split('.'), v = scope;
    for (var i = 0; i < parts.length; i++) {
      if (v == null) return undefined;
      v = v[parts[i]];
    }
    return v;
  }

  function evalAttr(str, scope) {
    var m = str.match(ONLY_HOLE);
    if (m) return lookup(scope, m[1]);
    return str.replace(HOLE, function (_, p) {
      var v = lookup(scope, p);
      return v == null ? '' : String(v);
    });
  }

  function tplId(node) {
    if (!node.__dmId) node.__dmId = ++uid;
    return node.__dmId;
  }

  // Build fresh DOM nodes for the children of a template node.
  function build(tpl, scope, out) {
    var kids = tpl.childNodes;
    for (var i = 0; i < kids.length; i++) {
      var n = kids[i];
      if (n.nodeType === 3) {
        var t = n.nodeValue;
        out.push(document.createTextNode(t.indexOf('{{') > -1 ? evalAttr(t, scope) : t));
        continue;
      }
      if (n.nodeType !== 1) continue;
      var tag = n.localName;
      var start, j;

      if (tag === 'sc-if') {
        if (evalAttr(n.getAttribute('value') || '', scope)) {
          start = out.length;
          build(n, scope, out);
          for (j = start; j < out.length; j++)
            if (out[j].nodeType === 1) out[j].setAttribute('data-dmk', 'i' + tplId(n));
        }
        continue;
      }

      if (tag === 'sc-for') {
        var list = evalAttr(n.getAttribute('list') || '', scope) || [];
        var as = n.getAttribute('as') || 'item';
        for (var k = 0; k < list.length; k++) {
          var s = Object.create(scope);
          s[as] = list[k];
          s.$index = k;
          start = out.length;
          build(n, s, out);
          for (j = start; j < out.length; j++)
            if (out[j].nodeType === 1) out[j].setAttribute('data-dmk', 'f' + tplId(n) + '_' + k);
        }
        continue;
      }

      var el = n.namespaceURI === 'http://www.w3.org/1999/xhtml'
        ? document.createElement(tag)
        : document.createElementNS(n.namespaceURI, n.localName);
      el.__dmOn = {};
      var attrs = n.attributes;
      for (var a = 0; a < attrs.length; a++) {
        var name = attrs[a].name, raw = attrs[a].value;
        if (name.indexOf('hint-') === 0) continue;
        if (name.indexOf('on') === 0 && raw.indexOf('{{') > -1) {
          var fn = evalAttr(raw, scope);
          if (typeof fn === 'function') el.__dmOn[name.slice(2)] = fn;
          continue;
        }
        var v = raw.indexOf('{{') > -1 ? evalAttr(raw, scope) : raw;
        if (v === false || v == null) {
          if (name.indexOf('aria-') === 0) el.setAttribute(name, 'false');
          continue;
        }
        if (v === true && name.indexOf('aria-') !== 0) v = '';
        el.setAttribute(name, String(v));
      }
      var sub = [];
      build(n.content || n, scope, sub);
      for (j = 0; j < sub.length; j++) el.appendChild(sub[j]);
      out.push(el);
    }
  }

  function sameNode(a, b) {
    if (a.nodeType !== b.nodeType) return false;
    if (a.nodeType !== 1) return true;
    return a.localName === b.localName &&
      a.namespaceURI === b.namespaceURI &&
      a.getAttribute('data-dmk') === b.getAttribute('data-dmk');
  }

  function syncAttrs(oldEl, newEl) {
    var i, a, na = newEl.attributes, oa = oldEl.attributes;
    for (i = 0; i < na.length; i++) {
      a = na[i];
      if (oldEl.getAttribute(a.name) !== a.value) oldEl.setAttribute(a.name, a.value);
    }
    for (i = oa.length - 1; i >= 0; i--) {
      a = oa[i];
      if (!newEl.hasAttribute(a.name)) oldEl.removeAttribute(a.name);
    }
  }

  // Patch parent's children in place so unchanged elements keep running animations.
  function morph(parent, next) {
    var old = Array.prototype.slice.call(parent.childNodes);
    var i = 0;
    for (; i < next.length; i++) {
      var nn = next[i], on = old[i];
      if (on && sameNode(on, nn)) {
        if (on.nodeType === 3) {
          if (on.nodeValue !== nn.nodeValue) on.nodeValue = nn.nodeValue;
        } else if (on.nodeType === 1) {
          syncAttrs(on, nn);
          on.__dmOn = nn.__dmOn;
          morph(on, Array.prototype.slice.call(nn.childNodes));
        }
      } else if (on) {
        parent.replaceChild(nn, on);
      } else {
        parent.appendChild(nn);
      }
    }
    for (; i < old.length; i++) parent.removeChild(old[i]);
  }


  /* ---------- Forms ----------
   * Set window.DM_FORM_ENDPOINT (see /assets/config.js) to a form service URL
   * (Formspree, Basin, HubSpot, your own API...) to receive submissions as JSON.
   * Without it, submitting opens the visitor's email app addressed to info@diamondmetrics.ai.
   */
  function collect(form, extra) {
    var data = {};
    var labels = form.querySelectorAll('label');
    for (var i = 0; i < labels.length; i++) {
      var field = labels[i].querySelector('input,select,textarea');
      if (!field) continue;
      var key = (labels[i].firstChild && labels[i].firstChild.nodeValue || field.name || 'Field').trim();
      data[key] = field.value;
    }
    if (extra) for (var k in extra) data[k] = extra[k];
    data['Page'] = location.pathname;
    return data;
  }
  function openEmailFallback(data) {
    var body = Object.keys(data).map(function (k) { return k + ': ' + data[k]; }).join('\n');
    window.location.href = 'mailto:' + (window.DM_FORM_EMAIL || 'info@diamondmetrics.ai') +
      '?subject=' + encodeURIComponent('Website inquiry') + '&body=' + encodeURIComponent(body);
  }
  window.dmSubmitForm = function (form, extra) {
    if (!form) return Promise.resolve({ ok: false, via: 'validation' });
    var requiredName = form.querySelector('input[autocomplete="name"]');
    var email = form.querySelector('input[type=email]');
    if (requiredName) requiredName.required = true;
    if (email) email.required = true;
    if (form.reportValidity && !form.reportValidity()) return Promise.resolve({ ok: false, via: 'validation' });

    var data = collect(form, extra);
    var endpoint = window.DM_FORM_ENDPOINT;
    if (!endpoint) {
      openEmailFallback(data);
      return Promise.resolve({ ok: true, via: 'email' });
    }
    return fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify(data)
    }).then(function (response) {
      if (!response.ok) throw new Error('Contact submission failed');
      return { ok: true, via: 'endpoint' };
    }).catch(function () {
      openEmailFallback(data);
      return { ok: true, via: 'email' };
    });
  };
  // Homepage form: confirm only after the backend accepts the inquiry.
  document.addEventListener('click', function (e) {
    var btn = e.target.closest && e.target.closest('[data-dm-submit]');
    if (!btn) return;
    var form = btn.closest('form');
    if (!form || btn.disabled) return;
    btn.disabled = true;
    var originalText = btn.textContent;
    btn.textContent = 'Sending…';
    window.dmSubmitForm(form).then(function (result) {
      if (!result.ok) {
        btn.disabled = false;
        btn.textContent = originalText;
        return;
      }
      form.innerHTML = result.via === 'endpoint'
        ? '<div style="grid-column:1/-1;padding:24px;border:1px solid #34D399;border-radius:12px;color:#D1FAE5;font-size:18px">Thanks. We’ll be in touch soon.</div>'
        : '<div style="grid-column:1/-1;padding:24px;border:1px solid #3BAEF7;border-radius:12px;color:#D1FAE5;font-size:16px">Your email app should open with your message. Send the email to complete your request. You can also email <a href="mailto:info@diamondmetrics.ai" style="color:#7dd3fc">info@diamondmetrics.ai</a>.</div>';
    }).catch(function () {
      btn.disabled = false;
      btn.textContent = originalText;
    });
  });

  function DCLogic() { this.props = {}; this.state = this.state || {}; }
  DCLogic.prototype.setState = function (patch) {
    var p = typeof patch === 'function' ? patch(this.state || {}) : patch;
    this.state = Object.assign({}, this.state || {}, p);
    if (this.__render) this.__render();
  };
  DCLogic.prototype.forceUpdate = function () { if (this.__render) this.__render(); };
  window.DCLogic = DCLogic;

  function mount() {
    var root = document.getElementById('dm-root');
    var tpl = document.getElementById('dm-tpl');
    var logicEl = document.getElementById('dm-logic');
    if (!root || !tpl || !logicEl) return;

    var Component = new Function('DCLogic', logicEl.textContent + '\nreturn Component;')(DCLogic);
    var comp = new Component();
    comp.props = comp.props || {};
    comp.state = comp.state || {};

    comp.__render = function () {
      var vals = comp.renderVals() || {};
      var out = [];
      build(tpl.content, vals, out);
      morph(root, out);
    };

    // Event delegation: one listener per event type on the root.
    ['click', 'input', 'change', 'submit', 'keydown'].forEach(function (type) {
      root.addEventListener(type, function (e) {
        var el = e.target;
        while (el && el !== root) {
          if (el.__dmOn && el.__dmOn[type]) {
            if (type === 'submit') e.preventDefault();
            el.__dmOn[type].call(comp, e);
            return;
          }
          el = el.parentNode;
        }
      });
    });

    // First render: the page ships pre-rendered HTML for search engines; patch it in place.
    comp.__render();
    if (comp.componentDidMount) comp.componentDidMount();
    window.addEventListener('pagehide', function () {
      if (comp.componentWillUnmount) comp.componentWillUnmount();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
})();
